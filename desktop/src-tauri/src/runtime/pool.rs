use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy)]
pub struct WarmPoolPolicy {
    /// Maximum number of unleased background devices kept in WarmIdle (multiplexed SSH without polling).
    pub max_warm_devices: usize,
    /// Idle duration before an unleased WarmIdle device cools down and frees its SSH socket.
    pub warm_idle_timeout: Duration,
    /// Independent grace period for background devices holding an active terminal (`None` = never auto-sleep).
    pub terminal_idle_timeout: Option<Duration>,
}

impl Default for WarmPoolPolicy {
    fn default() -> Self {
        Self {
            max_warm_devices: 3,
            warm_idle_timeout: Duration::from_secs(300),
            terminal_idle_timeout: Some(Duration::from_secs(3600)),
        }
    }
}

#[derive(Debug, Clone)]
pub struct WarmCandidate {
    pub device_id: String,
    pub warm_since: Instant,
    pub last_used: Instant,
    pub has_hard_lease: bool,
    pub has_terminal_lease: bool,
}

/// Pure, deterministic LRU + idle-timeout eviction selector.
/// Returns the ordered list of device IDs that should transition `WarmIdle -> Cool`.
pub fn select_evictions(
    candidates: &[WarmCandidate],
    policy: &WarmPoolPolicy,
    now: Instant,
) -> Vec<String> {
    let mut to_evict = Vec::new();
    let mut remaining: Vec<&WarmCandidate> = Vec::new();

    // Pass 1: Evict devices that exceeded their idle timeout (respecting hard leases & terminal policy!)
    for cand in candidates {
        if cand.has_hard_lease {
            remaining.push(cand);
            continue;
        }
        let idle = now.saturating_duration_since(cand.warm_since);
        let expired = if cand.has_terminal_lease {
            policy
                .terminal_idle_timeout
                .map(|limit| idle >= limit)
                .unwrap_or(false)
        } else {
            idle >= policy.warm_idle_timeout
        };
        if expired {
            to_evict.push(cand.device_id.clone());
        } else {
            remaining.push(cand);
        }
    }

    // Pass 2: Enforce max_warm_devices LRU cap across remaining WarmIdle devices.
    // Never evict hard-leased or active-terminal devices via LRU count cap — open terminals
    // stay alive until their own `terminal_idle_timeout` expires (or the user closes them).
    if remaining.len() > policy.max_warm_devices {
        let mut evictable: Vec<&WarmCandidate> = remaining
            .iter()
            .copied()
            .filter(|c| !c.has_hard_lease && !c.has_terminal_lease)
            .collect();
        evictable.sort_by_key(|c| c.last_used);

        let excess = remaining.len() - policy.max_warm_devices;
        for cand in evictable.into_iter().take(excess) {
            to_evict.push(cand.device_id.clone());
        }
    }

    to_evict
}

/// Exponential reconnect backoff schedule: 1s -> 2s -> 4s -> 8s -> 15s (capped).
pub fn reconnect_backoff_ms(attempt: u32) -> u64 {
    match attempt {
        0 | 1 => 1_000,
        2 => 2_000,
        3 => 4_000,
        4 => 8_000,
        _ => 15_000,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn evicts_oldest_unleased_when_over_lru_cap_and_protects_hard_leases() {
        let now = Instant::now();
        let policy = WarmPoolPolicy {
            max_warm_devices: 2,
            warm_idle_timeout: Duration::from_secs(300),
            terminal_idle_timeout: Some(Duration::from_secs(900)),
        };

        let candidates = vec![
            WarmCandidate {
                device_id: "d-transfer".into(),
                warm_since: now - Duration::from_secs(100),
                last_used: now - Duration::from_secs(100),
                has_hard_lease: true, // active transfer!
                has_terminal_lease: false,
            },
            WarmCandidate {
                device_id: "d-oldest".into(),
                warm_since: now - Duration::from_secs(90),
                last_used: now - Duration::from_secs(90),
                has_hard_lease: false,
                has_terminal_lease: false,
            },
            WarmCandidate {
                device_id: "d-term".into(),
                warm_since: now - Duration::from_secs(80),
                last_used: now - Duration::from_secs(80),
                has_hard_lease: false,
                has_terminal_lease: true,
            },
            WarmCandidate {
                device_id: "d-newest".into(),
                warm_since: now - Duration::from_secs(10),
                last_used: now - Duration::from_secs(10),
                has_hard_lease: false,
                has_terminal_lease: false,
            },
        ];

        let evicted = select_evictions(&candidates, &policy, now);
        // 4 warm devices, cap=2 -> need to evict 2: d-oldest + d-newest (unleased before d-term, and never d-transfer)
        assert_eq!(evicted.len(), 2);
        assert!(evicted.contains(&"d-oldest".to_string()));
        assert!(!evicted.contains(&"d-transfer".to_string()));
    }

    #[test]
    fn evicts_expired_unleased_but_keeps_hard_leased() {
        let now = Instant::now();
        let policy = WarmPoolPolicy {
            max_warm_devices: 5,
            warm_idle_timeout: Duration::from_secs(60),
            terminal_idle_timeout: Some(Duration::from_secs(300)),
        };

        let candidates = vec![
            WarmCandidate {
                device_id: "expired-plain".into(),
                warm_since: now - Duration::from_secs(120),
                last_used: now - Duration::from_secs(120),
                has_hard_lease: false,
                has_terminal_lease: false,
            },
            WarmCandidate {
                device_id: "expired-hard".into(),
                warm_since: now - Duration::from_secs(120),
                last_used: now - Duration::from_secs(120),
                has_hard_lease: true,
                has_terminal_lease: false,
            },
            WarmCandidate {
                device_id: "soft-term-still-valid".into(),
                warm_since: now - Duration::from_secs(120),
                last_used: now - Duration::from_secs(120),
                has_hard_lease: false,
                has_terminal_lease: true,
            },
        ];

        let evicted = select_evictions(&candidates, &policy, now);
        assert_eq!(evicted, vec!["expired-plain".to_string()]);
    }

    #[test]
    fn terminal_lease_is_exempt_from_lru_and_respects_independent_or_infinite_timeout() {
        let now = Instant::now();
        // 3 active-terminal devices with max_warm_devices = 1 and infinite terminal timeout (None)
        let infinite_policy = WarmPoolPolicy {
            max_warm_devices: 1,
            warm_idle_timeout: Duration::from_secs(60),
            terminal_idle_timeout: None,
        };
        let candidates = vec![
            WarmCandidate {
                device_id: "term-a".into(),
                warm_since: now - Duration::from_secs(7200),
                last_used: now - Duration::from_secs(7200),
                has_hard_lease: false,
                has_terminal_lease: true,
            },
            WarmCandidate {
                device_id: "term-b".into(),
                warm_since: now - Duration::from_secs(3600),
                last_used: now - Duration::from_secs(3600),
                has_hard_lease: false,
                has_terminal_lease: true,
            },
            WarmCandidate {
                device_id: "plain-c".into(),
                warm_since: now - Duration::from_secs(10),
                last_used: now - Duration::from_secs(10),
                has_hard_lease: false,
                has_terminal_lease: false,
            },
        ];

        // Over LRU cap (3 > 1), only the unleased device is evicted; terminals stay alive forever
        let evicted = select_evictions(&candidates, &infinite_policy, now);
        assert_eq!(evicted, vec!["plain-c".to_string()]);

        // With finite 1h timeout, only term-a (2h idle) expires while term-b (59m idle) survives LRU
        let finite_policy = WarmPoolPolicy {
            max_warm_devices: 1,
            warm_idle_timeout: Duration::from_secs(60),
            terminal_idle_timeout: Some(Duration::from_secs(3600)),
        };
        let candidates2 = vec![
            WarmCandidate {
                device_id: "term-a".into(),
                warm_since: now - Duration::from_secs(7200),
                last_used: now - Duration::from_secs(7200),
                has_hard_lease: false,
                has_terminal_lease: true,
            },
            WarmCandidate {
                device_id: "term-b".into(),
                warm_since: now - Duration::from_secs(3540),
                last_used: now - Duration::from_secs(3540),
                has_hard_lease: false,
                has_terminal_lease: true,
            },
        ];
        let evicted2 = select_evictions(&candidates2, &finite_policy, now);
        assert_eq!(evicted2, vec!["term-a".to_string()]);
    }
}
