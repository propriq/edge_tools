use std::collections::VecDeque;

pub const MAX_SCROLLBACK_BYTES: usize = 256 * 1024;
pub const MAX_ALT_SCREEN_BYTES: usize = 256 * 1024;
const HEAD_LINE_TRIM_LIMIT: usize = 512;
const MAX_CSI_LEN: usize = 64;
const MAX_ESC_INTERMEDIATE_LEN: usize = 16;

/// Safe terminal mode sanitizer emitted at session disconnect/reconnect boundaries.
/// Deliberately omits `?1049l` so it never triggers a bogus `DECRC` cursor jump to (1,1)
/// on the normal screen buffer; alternate-screen exit is handled structurally by `ScrollbackState`.
/// CRITICAL: `DECOM` (`?6l`) and `DECSTBM` (`\x1b[r`) BOTH unconditionally home the cursor to
/// (1,1) per VT100/xterm.js spec without clearing the screen — wrapping them in `DECSC` (`\x1b7`)
/// / `DECRC` (`\x1b8`) resets any stuck margins/origin mode while preserving the exact cursor
/// row/col so reconnect banners and new login MOTD never overwrite prior output from row 1.
/// SGR reset (`\x1b[0m`) runs AFTER `\x1b8` because `DECRC` restores saved SGR attributes.
pub const SAFE_MODE_RESET_SEQ: &[u8] =
    b"\x1b[?25h\x1b[?7h\x1b[?1l\x1b>\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l\x1b[?2004l\x1b[?2026l\x1b7\x1b[?6l\x1b[r\x1b8\x1b[0m";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ScrollbackSnapshot {
    pub bytes: Vec<u8>,
    pub seq: u64,
    pub in_alt_screen: bool,
    pub alt_truncated: bool,
}

#[derive(Debug, Clone)]
enum ParseState {
    Ground,
    Esc,
    EscIntermediate(Vec<u8>),
    Csi(Vec<u8>),
    Osc,
    OscEsc,
    DcsString,
    DcsStringEsc,
}

/// Alternate-screen-aware terminal scrollback buffer.
///
/// Separates primary (normal) screen output from ephemeral full-screen TUI output (`htop`, `vim`,
/// `top`, `less`, `tmux`, etc. via DECSET/DECRST `?1049` / `?1047` / `?47`):
/// - High-frequency TUI redraws can NEVER overflow and evict normal shell scrollback or evict
///   their own `?1049h` entry sequence (which previously caused `htop` frames to replay onto the
///   normal screen buffer and `?1049l` to jump the bash prompt to row 1 on top of stale `htop`!).
/// - Exiting alternate screen immediately discards ephemeral TUI bytes, keeping normal history
///   clean and cursor position intact across tab/device switches and reconnects.
/// - Re-attaching while a TUI is still live deterministically re-emits `\x1b[?{mode}h` before
///   the active alternate-screen buffer so xterm stays in alternate screen.
pub struct ScrollbackState {
    normal_bytes: VecDeque<u8>,
    normal_truncated: bool,
    in_alt_screen: bool,
    alt_enter_mode: u16,
    alt_bytes: VecDeque<u8>,
    alt_truncated: bool,
    parse_state: ParseState,
    seq: u64,
}

impl ScrollbackState {
    pub fn new() -> Self {
        Self {
            normal_bytes: VecDeque::with_capacity(8192),
            normal_truncated: false,
            in_alt_screen: false,
            alt_enter_mode: 1049,
            alt_bytes: VecDeque::new(),
            alt_truncated: false,
            parse_state: ParseState::Ground,
            seq: 0,
        }
    }

    pub fn has_history(&self) -> bool {
        !self.normal_bytes.is_empty()
    }

    pub fn clear(&mut self) {
        self.normal_bytes.clear();
        self.normal_truncated = false;
        self.alt_bytes.clear();
        self.alt_truncated = false;
        // Preserve `self.parse_state` so clearing history mid-escape never breaks a split
        // `\x1b[?1049l` or CSI sequence straddling two SSH packets.
    }

    /// Exits any active alternate screen (e.g. `htop`/`vim` killed when SSH dropped without
    /// emitting `rmcup`) and appends a safe mode reset to normal scrollback so disconnect/reconnect
    /// banners and the next shell prompt never render inside a stuck TUI screen or hidden cursor.
    pub fn reset_for_session_boundary(&mut self) {
        let was_alt = self.in_alt_screen;
        self.in_alt_screen = false;
        self.alt_bytes = VecDeque::new();
        self.alt_truncated = false;
        self.parse_state = ParseState::Ground;
        if was_alt || !self.normal_bytes.is_empty() {
            push_ring_slice(
                &mut self.normal_bytes,
                &mut self.normal_truncated,
                MAX_SCROLLBACK_BYTES,
                SAFE_MODE_RESET_SEQ,
            );
        }
    }

    pub fn append(&mut self, data: &[u8]) -> u64 {
        self.seq = self.seq.saturating_add(1);
        let mut i = 0usize;
        while i < data.len() {
            if matches!(self.parse_state, ParseState::Ground) {
                match data[i..].iter().position(|&b| b == 0x1b) {
                    Some(0) => {
                        self.parse_state = ParseState::Esc;
                        i += 1;
                    }
                    Some(rel) => {
                        self.push_active(&data[i..i + rel]);
                        self.parse_state = ParseState::Esc;
                        i += rel + 1;
                    }
                    None => {
                        self.push_active(&data[i..]);
                        break;
                    }
                }
                continue;
            }

            let b = data[i];
            i += 1;
            self.step_escape(b);
        }
        self.seq
    }

    pub fn snapshot(&self) -> ScrollbackSnapshot {
        let normal_raw: Vec<u8> = self.normal_bytes.iter().copied().collect();
        let normal_clean = sanitize_scrollback_head(&normal_raw, self.normal_truncated);
        let pending_esc = self.pending_escape_bytes();

        if !self.in_alt_screen {
            let mut bytes = Vec::with_capacity(normal_clean.len() + pending_esc.len());
            bytes.extend_from_slice(normal_clean);
            bytes.extend_from_slice(&pending_esc);
            return ScrollbackSnapshot {
                bytes,
                seq: self.seq,
                in_alt_screen: false,
                alt_truncated: false,
            };
        }

        let alt_raw: Vec<u8> = self.alt_bytes.iter().copied().collect();
        let alt_clean = sanitize_alt_scrollback_head(&alt_raw, self.alt_truncated);
        let enter_seq = format!("\x1b[?{}h", self.alt_enter_mode);

        let mut bytes = Vec::with_capacity(
            normal_clean.len() + enter_seq.len() + alt_clean.len() + pending_esc.len(),
        );
        bytes.extend_from_slice(normal_clean);
        bytes.extend_from_slice(enter_seq.as_bytes());
        bytes.extend_from_slice(alt_clean);
        bytes.extend_from_slice(&pending_esc);

        ScrollbackSnapshot {
            bytes,
            seq: self.seq,
            in_alt_screen: true,
            alt_truncated: self.alt_truncated,
        }
    }

    /// Returns any buffered incomplete escape prefix held in `self.parse_state` that has not
    /// been flushed into `normal_bytes`/`alt_bytes` yet. Appending it to `snapshot()` guarantees
    /// that a subsequent live chunk (`seq > snap.seq`) completing a split CSI/ESC sequence never
    /// renders raw tail fragments (like `34H`) as literal text.
    fn pending_escape_bytes(&self) -> Vec<u8> {
        match &self.parse_state {
            ParseState::Ground | ParseState::Osc | ParseState::DcsString => Vec::new(),
            ParseState::Esc | ParseState::OscEsc | ParseState::DcsStringEsc => vec![0x1b],
            ParseState::EscIntermediate(buf) => {
                let mut out = Vec::with_capacity(1 + buf.len());
                out.push(0x1b);
                out.extend_from_slice(buf);
                out
            }
            ParseState::Csi(buf) => {
                let mut out = Vec::with_capacity(2 + buf.len());
                out.extend_from_slice(b"\x1b[");
                out.extend_from_slice(buf);
                out
            }
        }
    }

    fn push_active(&mut self, slice: &[u8]) {
        if slice.is_empty() {
            return;
        }
        if self.in_alt_screen {
            push_ring_slice(
                &mut self.alt_bytes,
                &mut self.alt_truncated,
                MAX_ALT_SCREEN_BYTES,
                slice,
            );
        } else {
            push_ring_slice(
                &mut self.normal_bytes,
                &mut self.normal_truncated,
                MAX_SCROLLBACK_BYTES,
                slice,
            );
        }
    }

    fn step_escape(&mut self, b: u8) {
        let state = std::mem::replace(&mut self.parse_state, ParseState::Ground);
        match state {
            ParseState::Ground => {
                if b == 0x1b {
                    self.parse_state = ParseState::Esc;
                } else {
                    self.push_active(&[b]);
                }
            }
            ParseState::Esc => match b {
                b'[' => {
                    self.parse_state = ParseState::Csi(Vec::with_capacity(16));
                }
                b']' => {
                    self.push_active(b"\x1b]");
                    self.parse_state = ParseState::Osc;
                }
                b'P' | b'^' | b'_' | b'X' => {
                    self.push_active(&[0x1b, b]);
                    self.parse_state = ParseState::DcsString;
                }
                b'c' => {
                    // RIS (Full Reset): exits alternate screen and wipes buffer cleanly.
                    self.in_alt_screen = false;
                    self.alt_bytes = VecDeque::new();
                    self.alt_truncated = false;
                    self.normal_bytes.clear();
                    self.normal_truncated = false;
                }
                0x20..=0x2f => {
                    self.parse_state = ParseState::EscIntermediate(vec![b]);
                }
                0x1b => {
                    self.push_active(&[0x1b]);
                    self.parse_state = ParseState::Esc;
                }
                _ => {
                    self.push_active(&[0x1b, b]);
                }
            },
            ParseState::EscIntermediate(mut buf) => match b {
                0x20..=0x2f => {
                    if buf.len() < MAX_ESC_INTERMEDIATE_LEN {
                        buf.push(b);
                        self.parse_state = ParseState::EscIntermediate(buf);
                    } else {
                        self.flush_esc_intermediate(&buf, Some(b));
                    }
                }
                0x1b => {
                    self.flush_esc_intermediate(&buf, None);
                    self.parse_state = ParseState::Esc;
                }
                _ => {
                    self.flush_esc_intermediate(&buf, Some(b));
                }
            },
            ParseState::Csi(mut buf) => match b {
                0x20..=0x3f => {
                    if buf.len() < MAX_CSI_LEN {
                        buf.push(b);
                        self.parse_state = ParseState::Csi(buf);
                    } else {
                        self.flush_csi_raw(&buf, Some(b));
                    }
                }
                0x40..=0x7e => {
                    self.handle_complete_csi(&buf, b);
                }
                0x1b => {
                    self.flush_csi_raw(&buf, None);
                    self.parse_state = ParseState::Esc;
                }
                0x18 | 0x1a => {
                    self.flush_csi_raw(&buf, Some(b));
                }
                0x00..=0x1f => {
                    // VT500 executes C0 controls immediately without aborting CSI.
                    self.push_active(&[b]);
                    self.parse_state = ParseState::Csi(buf);
                }
                _ => {
                    self.flush_csi_raw(&buf, Some(b));
                }
            },
            ParseState::Osc => match b {
                0x07 => {
                    self.push_active(&[0x07]);
                }
                0x18 | 0x1a => {
                    self.push_active(&[b]);
                }
                0x1b => {
                    self.parse_state = ParseState::OscEsc;
                }
                _ => {
                    self.push_active(&[b]);
                    self.parse_state = ParseState::Osc;
                }
            },
            ParseState::OscEsc => match b {
                b'\\' => {
                    self.push_active(b"\x1b\\");
                }
                b'[' => {
                    // Unterminated OSC aborted by a new CSI sequence.
                    self.parse_state = ParseState::Csi(Vec::with_capacity(16));
                }
                0x1b => {
                    self.push_active(&[0x1b]);
                    self.parse_state = ParseState::OscEsc;
                }
                _ => {
                    self.push_active(&[0x1b, b]);
                }
            },
            ParseState::DcsString => match b {
                0x18 | 0x1a => {
                    self.push_active(&[b]);
                }
                0x1b => {
                    self.parse_state = ParseState::DcsStringEsc;
                }
                _ => {
                    self.push_active(&[b]);
                    self.parse_state = ParseState::DcsString;
                }
            },
            ParseState::DcsStringEsc => match b {
                b'\\' => {
                    self.push_active(b"\x1b\\");
                }
                b'[' => {
                    self.parse_state = ParseState::Csi(Vec::with_capacity(16));
                }
                0x1b => {
                    self.push_active(&[0x1b]);
                    self.parse_state = ParseState::DcsStringEsc;
                }
                _ => {
                    self.push_active(&[0x1b, b]);
                }
            },
        }
    }

    fn flush_esc_intermediate(&mut self, buf: &[u8], trailing: Option<u8>) {
        let mut out = Vec::with_capacity(1 + buf.len() + usize::from(trailing.is_some()));
        out.push(0x1b);
        out.extend_from_slice(buf);
        if let Some(t) = trailing {
            out.push(t);
        }
        self.push_active(&out);
    }

    fn flush_csi_raw(&mut self, buf: &[u8], trailing: Option<u8>) {
        let mut out = Vec::with_capacity(2 + buf.len() + usize::from(trailing.is_some()));
        out.extend_from_slice(b"\x1b[");
        out.extend_from_slice(buf);
        if let Some(t) = trailing {
            out.push(t);
        }
        self.push_active(&out);
    }

    fn handle_complete_csi(&mut self, params_raw: &[u8], final_byte: u8) {
        if (final_byte == b'h' || final_byte == b'l')
            && params_raw.first() == Some(&b'?')
            && params_raw[1..]
                .iter()
                .all(|&b| b.is_ascii_digit() || b == b';')
        {
            let mut alt_mode: Option<u16> = None;
            let mut other_params: Vec<&[u8]> = Vec::new();
            for part in params_raw[1..].split(|&b| b == b';') {
                if let Some(mode) = parse_alt_screen_mode(part) {
                    alt_mode = Some(match alt_mode {
                        Some(prev) => pick_preferred_alt_mode(prev, mode),
                        None => mode,
                    });
                } else if !part.is_empty() {
                    other_params.push(part);
                }
            }

            if let Some(mode) = alt_mode {
                if final_byte == b'h' {
                    if !self.in_alt_screen {
                        self.in_alt_screen = true;
                        self.alt_enter_mode = mode;
                        self.alt_bytes.clear();
                        self.alt_truncated = false;
                    }
                    if !other_params.is_empty() {
                        let seq = build_dec_private_csi(&other_params, b'h');
                        self.push_active(&seq);
                    }
                } else {
                    if self.in_alt_screen {
                        self.in_alt_screen = false;
                        self.alt_bytes = VecDeque::new();
                        self.alt_truncated = false;
                    }
                    if !other_params.is_empty() {
                        let seq = build_dec_private_csi(&other_params, b'l');
                        self.push_active(&seq);
                    }
                }
                return;
            }
        }

        self.flush_csi_raw(params_raw, Some(final_byte));
    }
}

fn parse_alt_screen_mode(part: &[u8]) -> Option<u16> {
    match part {
        b"1049" => Some(1049),
        b"1047" => Some(1047),
        b"47" => Some(47),
        _ => None,
    }
}

fn pick_preferred_alt_mode(a: u16, b: u16) -> u16 {
    if a == 1049 || b == 1049 {
        1049
    } else if a == 1047 || b == 1047 {
        1047
    } else {
        47
    }
}

fn build_dec_private_csi(params: &[&[u8]], final_byte: u8) -> Vec<u8> {
    let mut out = Vec::with_capacity(16);
    out.extend_from_slice(b"\x1b[?");
    for (idx, p) in params.iter().enumerate() {
        if idx > 0 {
            out.push(b';');
        }
        out.extend_from_slice(p);
    }
    out.push(final_byte);
    out
}

fn push_ring_slice(buf: &mut VecDeque<u8>, truncated: &mut bool, max_bytes: usize, data: &[u8]) {
    if data.is_empty() {
        return;
    }
    if data.len() >= max_bytes {
        buf.clear();
        buf.extend(&data[data.len() - max_bytes..]);
        *truncated = true;
        return;
    }
    let overflow = (buf.len() + data.len()).saturating_sub(max_bytes);
    if overflow > 0 {
        *truncated = true;
        buf.drain(..overflow);
    }
    buf.extend(data);
}

/// When the normal ring buffer has wrapped, trimming up to the first newline (within a short cap)
/// or UTF-8 codepoint start prevents replaying a chopped multi-byte char or mid-ANSI escape tail.
pub fn sanitize_scrollback_head(raw: &[u8], truncated: bool) -> &[u8] {
    if !truncated || raw.is_empty() {
        return raw;
    }
    let search_cap = raw.len().min(HEAD_LINE_TRIM_LIMIT);
    if let Some(nl_pos) = raw[..search_cap].iter().position(|&b| b == b'\n') {
        if nl_pos + 1 < raw.len() {
            return &raw[nl_pos + 1..];
        }
    }
    skip_utf8_continuations(raw)
}

/// Full-screen TUIs (`htop`, `vim`) rarely emit `\n`, relying on cursor positioning (`\x1b[r;cH`).
/// When the alternate-screen ring buffer wraps, advancing to the first `ESC` (0x1b) avoids printing
/// chopped CSI parameter fragments like `38;5;196m` as literal text.
pub fn sanitize_alt_scrollback_head(raw: &[u8], truncated: bool) -> &[u8] {
    if !truncated || raw.is_empty() {
        return raw;
    }
    let search_cap = raw.len().min(HEAD_LINE_TRIM_LIMIT);
    if let Some(esc_pos) = raw[..search_cap].iter().position(|&b| b == 0x1b) {
        return &raw[esc_pos..];
    }
    skip_utf8_continuations(raw)
}

fn skip_utf8_continuations(raw: &[u8]) -> &[u8] {
    let mut start = 0usize;
    while start < raw.len() && (raw[start] & 0b1100_0000) == 0b1000_0000 {
        start += 1;
    }
    &raw[start..]
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrollback_tracks_seq_and_truncation() {
        let mut sb = ScrollbackState::new();
        let s1 = sb.append(b"hello\n");
        let s2 = sb.append(b"world\n");
        assert_eq!(s1, 1);
        assert_eq!(s2, 2);
        assert!(!sb.normal_truncated);
        assert_eq!(sb.snapshot().bytes, b"hello\nworld\n");

        let big = vec![b'a'; MAX_SCROLLBACK_BYTES + 100];
        let s3 = sb.append(&big);
        assert_eq!(s3, 3);
        assert!(sb.normal_truncated);
        assert_eq!(sb.normal_bytes.len(), MAX_SCROLLBACK_BYTES);
    }

    #[test]
    fn sanitize_scrollback_drops_chopped_ansi_and_utf8_prefix() {
        let untrimmed = b"38;5;196mhello\nsecond line\n";
        assert_eq!(sanitize_scrollback_head(untrimmed, false), untrimmed);
        assert_eq!(
            sanitize_scrollback_head(untrimmed, true),
            b"second line\n"
        );

        // Split UTF-8 '中' (E4 B8 AD) with no newline
        let split_utf8 = &[0xB8, 0xAD, b'o', b'k'];
        assert_eq!(sanitize_scrollback_head(split_utf8, true), b"ok");

        // Alternate-screen wrap without newline advances to first ESC
        let chopped_alt = b"38;5;196m\x1b[2;1HCPU 1";
        assert_eq!(sanitize_alt_scrollback_head(chopped_alt, false), chopped_alt);
        assert_eq!(sanitize_alt_scrollback_head(chopped_alt, true), b"\x1b[2;1HCPU 1");
    }

    #[test]
    fn long_running_htop_never_evicts_normal_scrollback_or_leaks_onto_primary_screen() {
        let mut sb = ScrollbackState::new();
        sb.append(b"erc2500@erc2500:~$ ls\r\nlogs\r\nerc2500@erc2500:~$ htop\r\n");

        // Enter alternate screen (split across TCP/SSH chunk boundary!)
        sb.append(b"\x1b[?10");
        sb.append(b"49h");

        // Flood > 2x MAX_ALT_SCREEN_BYTES of htop redraws without any newlines
        let htop_frame = b"\x1b[2;1H  1 [|||||||| 25.7%]\x1b[10;1H  PID USER Command";
        for _ in 0..(MAX_ALT_SCREEN_BYTES * 2 / htop_frame.len() + 10) {
            sb.append(htop_frame);
        }

        // While htop is STILL running, snapshot MUST preserve normal history AND re-emit ?1049h!
        let live_snap = sb.snapshot();
        assert!(live_snap.in_alt_screen);
        assert!(live_snap.alt_truncated);
        let live_str = String::from_utf8_lossy(&live_snap.bytes);
        assert!(live_str.starts_with("erc2500@erc2500:~$ ls\r\nlogs\r\nerc2500@erc2500:~$ htop\r\n"));
        assert!(live_str.contains("\x1b[?1049h"));
        assert!(live_str.contains("PID USER Command"));

        // Now user quits htop (also split across chunk boundary)
        sb.append(b"\x1b[?1049");
        sb.append(b"l\x1b[?25herc2500@erc2500:~$ ");

        let after_quit = sb.snapshot();
        assert!(!after_quit.in_alt_screen);
        assert!(!after_quit.alt_truncated);
        let after_str = String::from_utf8_lossy(&after_quit.bytes);
        assert!(after_str.contains("erc2500@erc2500:~$ ls"));
        assert!(after_str.ends_with("erc2500@erc2500:~$ "));
        // Zero htop residue and zero unmatched ?1049l (which would DECRC cursor to row 1!)
        assert!(!after_str.contains("PID USER Command"));
        assert!(!after_str.contains("25.7%"));
        assert!(!after_str.contains("?1049l"));
    }

    #[test]
    fn disconnect_during_alt_screen_discards_tui_and_restores_clean_normal_buffer() {
        let mut sb = ScrollbackState::new();
        sb.append(b"user@bot:~$ htop\r\n");
        sb.append(b"\x1b[?1049h\x1b[?1000h\x1b[?25l\x1b[2;1H  1 [|||||]");

        // SSH drops abruptly while htop is still active (no ?1049l ever sent!)
        sb.reset_for_session_boundary();
        sb.append(b"\r\n\x1b[90m[SSH \xe8\xbf\x9e\xe6\x8e\xa5\xe5\xb7\xb2\xe4\xb8\xad\xe6\x96\xad]\x1b[0m\r\n");

        let snap = sb.snapshot();
        assert!(!snap.in_alt_screen);
        let text = String::from_utf8_lossy(&snap.bytes);
        assert!(text.contains("user@bot:~$ htop"));
        assert!(!text.contains("[|||||]"));
        assert!(text.contains("\x1b[?25h"));
        assert!(text.contains("\x1b[?1000l"));
        assert!(!text.contains("?1049l"));
    }

    #[test]
    fn combined_dec_private_modes_preserve_sibling_flags() {
        let mut sb = ScrollbackState::new();
        sb.append(b"prompt$ ");
        sb.append(b"\x1b[?1049;2004h\x1b[2;1Hinside-tui");
        let in_tui = sb.snapshot();
        assert!(in_tui.in_alt_screen);
        let in_tui_str = String::from_utf8_lossy(&in_tui.bytes);
        assert!(in_tui_str.contains("\x1b[?1049h\x1b[?2004h\x1b[2;1Hinside-tui"));

        sb.append(b"\x1b[?1049;2004lback$ ");
        let after = sb.snapshot();
        assert!(!after.in_alt_screen);
        assert_eq!(after.bytes, b"prompt$ \x1b[?2004lback$ ");
    }

    #[test]
    fn osc_title_and_ris_full_reset_are_handled_safely() {
        let mut sb = ScrollbackState::new();
        // OSC window title containing literal "c" and "[?1049h" must NOT trigger RIS or alt screen
        sb.append(b"\x1b]0;vim c [?1049h\x07hello\r\n");
        assert!(!sb.in_alt_screen);
        assert_eq!(sb.snapshot().bytes, b"\x1b]0;vim c [?1049h\x07hello\r\n");

        // Full reset (ESC c) clears screen and exits alt screen
        sb.append(b"\x1b[?1049htui-stuff\x1bcafter-reset$ ");
        assert!(!sb.in_alt_screen);
        assert_eq!(sb.snapshot().bytes, b"after-reset$ ");
    }

    #[test]
    fn safe_mode_reset_guards_decstbm_and_decom_inside_decsc_decrc() {
        let seq = std::str::from_utf8(SAFE_MODE_RESET_SEQ).expect("valid utf8");
        let decsc = seq.find("\x1b7").expect("must contain DECSC before DECSTBM");
        let decrc = seq.find("\x1b8").expect("must contain DECRC after DECSTBM");
        assert!(decsc < decrc);

        // Both DECOM (`?6l`) and DECSTBM (`[r`) home the cursor to (1,1) in VT100/xterm.js;
        // they MUST sit strictly inside `\x1b7 ... \x1b8` so reconnect banners never overwrite row 1.
        let decom = seq.find("\x1b[?6l").expect("must reset origin mode");
        let decstbm = seq.find("\x1b[r").expect("must reset scroll region");
        assert!(decsc < decom && decom < decrc);
        assert!(decsc < decstbm && decstbm < decrc);

        // SGR reset must come AFTER DECRC because DECRC restores saved SGR attributes.
        let sgr_reset = seq.rfind("\x1b[0m").expect("must reset SGR");
        assert!(sgr_reset > decrc);

        // Must never emit `?1049l` on the normal buffer.
        assert!(!seq.contains("?1049l"));
    }

    #[test]
    fn snapshot_preserves_incomplete_escape_prefix_across_chunk_boundary() {
        let mut sb = ScrollbackState::new();
        sb.append(b"prompt$ vim\r\n\x1b[?1049h\x1b[1;1Hline1");

        // Chunk 1 ends mid-CSI (`\x1b[12;`) right when frontend takes a scrollback snapshot
        let seq1 = sb.append(b"\x1b[12;");
        let snap1 = sb.snapshot();
        assert_eq!(snap1.seq, seq1);
        assert!(snap1.in_alt_screen);
        assert!(snap1.bytes.ends_with(b"\x1b[12;"));

        // Replaying snap1 followed by live chunk 2 (`34Hline2`) yields an intact `\x1b[12;34H`!
        let mut combined = snap1.bytes.clone();
        combined.extend_from_slice(b"34Hline2");
        assert!(combined.ends_with(b"\x1b[12;34Hline2"));

        // Normal screen mid-ESC + OSC-ESC boundaries are also preserved
        let mut sb_norm = ScrollbackState::new();
        sb_norm.append(b"hello\x1b]0;title\x1b");
        assert_eq!(sb_norm.snapshot().bytes, b"hello\x1b]0;title\x1b");

        let mut sb_inter = ScrollbackState::new();
        sb_inter.append(b"abc\x1b(");
        assert_eq!(sb_inter.snapshot().bytes, b"abc\x1b(");
    }

    #[test]
    fn clear_preserves_in_flight_escape_parser_state_across_alt_screen_exit() {
        let mut sb = ScrollbackState::new();
        sb.append(b"prompt$ vim\r\n\x1b[?1049h\x1b[1;1Hhello");
        // Split `\x1b[?1049l` arrives across two chunks; user clears scrollback in between
        sb.append(b"\x1b[?1049");
        sb.clear();
        sb.append(b"lback$ ");

        let snap = sb.snapshot();
        assert!(!snap.in_alt_screen);
        assert_eq!(snap.bytes, b"back$ ");
    }
}
