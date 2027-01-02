//! Move capture owns only the gesture and any recoverable rejection. The
//! shared immutable TransformSession owns the frozen source and GPU edit.
use super::*;

#[derive(Clone, Copy)]
pub(super) struct MoveGesture {
    pub anchor: [f64; 2],
    pub latest: [f64; 2],
    pub fresh: bool,
    pub begun: bool,
    pub released: bool,
}
#[derive(Default)]
pub(super) struct MoveTool {
    pub gesture: Option<MoveGesture>,
    pub warning: Option<PanelError>,
    pub control: bool,
}
impl MoveTool {
    pub fn pending(&self) -> bool {
        self.gesture.is_some()
    }
    pub fn held(&self) -> bool {
        self.gesture.is_some_and(|g| !g.released)
    }
    pub fn clear(&mut self) {
        self.gesture = None;
        self.warning = None;
        self.control = false;
    }
}
impl<T: TileData> HostSession<T> {
    pub fn move_tool_active(&self) -> bool {
        self.tool == CanvasTool::Move && (self.transform.is_none() || self.moving_transform())
    }
    pub fn set_move_control(&mut self, held: bool) {
        self.move_tool.control = held && self.move_tool_active();
    }
    pub(super) fn begin_move_capture(&mut self, anchor: [f64; 2]) {
        self.move_tool.gesture = Some(MoveGesture {
            anchor,
            latest: anchor,
            fresh: self.transform.is_none(),
            begun: false,
            released: false,
        });
        self.move_tool.warning = None;
    }
    #[cfg(all(windows, feature = "gpu-runtime"))]
    pub(crate) fn move_warning(&self) -> Option<&'static str> {
        self.move_tool.warning.map(|error| match error {
            PanelError::Budget => "Move exceeds the current transform budget.",
            PanelError::Rejected => "Move unavailable: empty selection/layer or invalid target.",
            _ => "Move could not apply; original pixels preserved.",
        })
    }
}
