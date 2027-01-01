// Native capture never interpolates over a driver overrun or an unknown
// cursor. Serial numbers are context-wide and wrap as u32.
#[cfg(windows)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum NativePacketDecision {
    Accept,
    Skip,
    Fence,
}
#[cfg(windows)]
pub(super) struct NativePacketGate {
    last_serial: Option<u32>,
    waiting_release: bool,
    blocked_cursor: Option<u32>,
    active_cursor: Option<u32>,
}
#[cfg(windows)]
impl Default for NativePacketGate {
    fn default() -> Self {
        Self {
            last_serial: None,
            waiting_release: true,
            blocked_cursor: None,
            active_cursor: None,
        }
    }
}
#[cfg(windows)]
impl NativePacketGate {
    pub(super) fn retire(&mut self) {
        self.last_serial = None;
        self.waiting_release = true;
        self.blocked_cursor = self.active_cursor.take().or(self.blocked_cursor);
    }
    pub(super) fn check(
        &mut self,
        serial: u32,
        cursor: u32,
        status: u32,
        contacting: bool,
    ) -> NativePacketDecision {
        use NativePacketDecision::*;
        // TPS_QUEUE_ERR = 0x02; TPS_INVERT = 0x10; TPS_PROXIMITY = 0x01
        // (out of context). The native tool is not yet an eraser.
        let missing = self
            .last_serial
            .replace(serial)
            .is_some_and(|last| last.wrapping_add(1) != serial);
        if missing || status & 0x02 != 0 {
            self.retire();
            if contacting && self.blocked_cursor.is_none() {
                self.blocked_cursor = Some(cursor);
            }
            return Fence;
        }
        if self.active_cursor.is_some_and(|active| active != cursor)
            || (status & 0x01 != 0 && self.active_cursor.is_some())
            || (status & 0x10 != 0 && self.active_cursor.is_some())
        {
            self.retire();
            return Fence;
        }
        if status & 0x10 != 0 || (status & 0x01 != 0 && contacting) {
            self.retire();
            if contacting && self.blocked_cursor.is_none() {
                self.blocked_cursor = Some(cursor);
            }
            return Skip;
        }
        if self.waiting_release {
            if contacting {
                if self.blocked_cursor.is_none() {
                    self.blocked_cursor = Some(cursor);
                }
                return Skip;
            }
            if self.blocked_cursor.is_some_and(|blocked| blocked != cursor) {
                return Skip;
            }
            self.blocked_cursor = None;
            self.waiting_release = false;
        }
        self.active_cursor = contacting.then_some(cursor);
        Accept
    }
}

#[cfg(test)]
mod tests {
    use super::{NativePacketDecision::*, NativePacketGate};

    #[test]
    fn new_context_and_fence_wait_for_same_cursor_release() {
        let mut gate = NativePacketGate::default();
        assert_eq!(gate.check(10, 7, 0, true), Skip);
        assert_eq!(gate.check(11, 8, 0, false), Skip);
        assert_eq!(gate.check(12, 7, 0, false), Accept);
        assert_eq!(gate.check(13, 7, 0, true), Accept);
        gate.retire();
        assert_eq!(gate.check(30, 8, 0, false), Skip);
        assert_eq!(gate.check(31, 7, 0, true), Skip);
        assert_eq!(gate.check(32, 7, 0, false), Accept);
        assert_eq!(gate.check(33, 7, 0, true), Accept);
    }

    #[test]
    fn loss_wrap_overrun_eraser_and_other_cursor_are_not_chords() {
        let mut gate = NativePacketGate::default();
        assert_eq!(gate.check(u32::MAX, 7, 0, false), Accept);
        assert_eq!(gate.check(0, 7, 0, true), Accept);
        assert_eq!(gate.check(2, 7, 0, true), Fence);
        assert_eq!(gate.check(3, 7, 0, true), Skip);
        assert_eq!(gate.check(4, 7, 0, false), Accept);
        assert_eq!(gate.check(5, 7, 0, true), Accept);
        assert_eq!(gate.check(6, 7, 2, true), Fence);
        assert_eq!(gate.check(7, 7, 0, false), Accept);
        assert_eq!(gate.check(8, 7, 0, true), Accept);
        assert_eq!(gate.check(9, 8, 0x10, true), Fence);
        assert_eq!(gate.check(10, 8, 0x10, false), Skip);
        assert_eq!(gate.check(11, 7, 0, false), Accept);
        assert_eq!(gate.check(12, 7, 0, true), Accept);
        assert_eq!(gate.check(13, 7, 1, true), Fence);
    }
}
