//! Accept the newest completed prefix without waiting for a continuously moving
//! pen to stop. A different stroke/root/pending range/generation is never a prefix.
use sutu_native_engine::PreviewKey;
#[derive(Default)]
pub struct LivePreviewGate {
    last: Option<PreviewKey>,
}
impl LivePreviewGate {
    pub fn accept(&mut self, current: Option<PreviewKey>, candidate: PreviewKey) -> bool {
        let Some(current) = current else {
            self.last = None;
            return false;
        };
        if !candidate.same_context(current) || candidate.sequence > current.sequence {
            return false;
        }
        if !candidate.active && candidate != current {
            return false;
        }
        if self
            .last
            .is_some_and(|old| old.same_context(candidate) && old.sequence >= candidate.sequence)
        {
            return false;
        }
        self.last = Some(candidate);
        true
    }
    pub fn reset(&mut self) {
        self.last = None;
    }
}
