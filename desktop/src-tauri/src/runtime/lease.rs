pub use crate::runtime::state::LeaseKind;
use std::collections::HashSet;

#[derive(Debug, Default, Clone)]
pub struct LeaseSet {
    leases: HashSet<LeaseKind>,
}

impl LeaseSet {
    pub fn acquire(&mut self, lease: LeaseKind) -> bool {
        self.leases.insert(lease)
    }

    pub fn release(&mut self, lease: &LeaseKind) -> bool {
        self.leases.remove(lease)
    }

    pub fn has_hard_lease(&self) -> bool {
        self.leases.iter().any(LeaseKind::is_hard)
    }

    pub fn has_any_lease(&self) -> bool {
        !self.leases.is_empty()
    }

    pub fn requires_live_stream(&self) -> bool {
        self.leases.iter().any(LeaseKind::requires_live_stream)
    }

    pub fn has_terminal_lease(&self) -> bool {
        self.leases
            .iter()
            .any(|l| matches!(l, LeaseKind::ActiveTerminal(_)))
    }

    pub fn has_transfer_lease(&self) -> bool {
        self.leases
            .iter()
            .any(|l| matches!(l, LeaseKind::ActiveTransfer(_)))
    }

    pub fn has_port_forward_lease(&self) -> bool {
        self.leases
            .iter()
            .any(|l| matches!(l, LeaseKind::PortForward(_)))
    }

    pub fn is_foreground(&self) -> bool {
        self.leases.contains(&LeaseKind::Foreground)
    }

    pub fn snapshot(&self) -> Vec<LeaseKind> {
        let mut out: Vec<_> = self.leases.iter().cloned().collect();
        out.sort_by_key(|l| l.label());
        out
    }

    pub fn clear_all(&mut self) {
        self.leases.clear();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn port_forward_lease_is_hard_without_requiring_live_log_stream() {
        let mut set = LeaseSet::default();
        let mqtt_lease = LeaseKind::PortForward("mqtt-dev1-127.0.0.1-1883".into());
        let web_lease = LeaseKind::PortForward("br-dev1-127.0.0.1-8080".into());

        assert!(set.acquire(mqtt_lease.clone()));
        assert!(set.acquire(web_lease.clone()));
        assert!(set.has_hard_lease());
        assert!(set.has_port_forward_lease());
        assert!(!set.requires_live_stream());
        assert_eq!(mqtt_lease.label(), "MQTT 隧道");
        assert_eq!(web_lease.label(), "网页");

        assert!(set.release(&mqtt_lease));
        assert!(set.has_port_forward_lease());
        assert!(set.release(&web_lease));
        assert!(!set.has_port_forward_lease());
        assert!(!set.has_hard_lease());
    }
}
