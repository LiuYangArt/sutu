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
#[derive(Clone, Copy)]
pub(super) enum MoveFollowUp {
    Undo,
    SelectLayer(LayerId),
}
#[derive(Clone, Copy)]
pub(super) struct PendingMoveFollowUp {
    pub request: RequestId,
    pub action: MoveFollowUp,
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
    pub(super) fn complete_move_follow_up(&mut self, ticket: Ticket, complete: Complete) {
        let Some(pending) = self.move_follow_up else {
            return;
        };
        if pending.request != ticket.request_id() || complete == Complete::Recompute {
            return;
        }
        self.move_follow_up = None;
        // Accepted canvas action outlives its original UI lease. No
        // unrelated history or layer mutation if the anchor failed.
        let result = match (complete, pending.action) {
            (Complete::Published(_), MoveFollowUp::Undo) => self.history_step(true),
            (Complete::Published(_) | Complete::NoChange(_), MoveFollowUp::SelectLayer(layer)) => {
                self.select_layer_owner(layer).map(|_| ())
            }
            _ => Ok(()),
        };
        if let Err(error) = result {
            self.move_tool.warning = Some(error);
        }
    }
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
