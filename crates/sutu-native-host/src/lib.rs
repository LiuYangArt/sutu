//! Host-owned state and input admission. No UI toolkit or legacy shell.
mod canvas_command;
pub use canvas_command::{CanvasCommand, CanvasKey, KeyModifiers};
mod geometry;
mod ingress;
mod input_diagnostics;
pub use geometry::{CanvasGeometry, CanvasPlacement, GeometryError};
#[cfg(all(windows, feature = "gpu-runtime"))]
pub use input_diagnostics::finish as finish_input_diagnostics;
mod paint_profiles;
mod panel;
mod preview_gate;
pub use preview_gate::LivePreviewGate;
mod session;
#[cfg(windows)]
pub mod windows_capture;

pub use ingress::{Brush, CaptureTool, CapturedStroke, Ingress, IngressError, Route, Viewport};
pub use panel::{
    parse_panel_request, HostState, PanelAction, PanelError, PanelReply, PanelRequest,
};
pub use session::{HostError, HostSession, PickIntent};

mod close_guard;
pub use close_guard::{CloseGuard, CloseState};
mod durability;
pub use durability::{Durability, DurabilityError, DurabilityStatus, RecoveryToken, SaveToken};

#[cfg(all(windows, feature = "gpu-recovery"))]
mod cursor_policy;
#[cfg(all(windows, feature = "gpu-runtime"))]
mod live_canvas;
#[cfg(all(windows, feature = "gpu-runtime"))]
mod live_display;
#[cfg(all(windows, feature = "gpu-runtime"))]
mod live_pick;
#[cfg(all(windows, feature = "gpu-runtime"))]
pub use live_canvas::LiveCanvas;
#[cfg(all(windows, feature = "gpu-runtime"))]
pub use live_display::SubmittedFrame;

#[cfg(all(windows, feature = "gpu-recovery"))]
mod live_recovery;
#[cfg(all(windows, feature = "gpu-recovery"))]
pub use live_recovery::LiveRecovery;

#[cfg(all(windows, feature = "gpu-psd-copy"))]
mod live_psd_copy;
#[cfg(all(windows, feature = "gpu-psd-copy"))]
pub use live_psd_copy::{CopyReceipt, CopyToken, LivePsdCopy};

#[cfg(feature = "gpu-brush-assets")]
pub mod static_tip_catalog;

#[cfg(feature = "gpu-brush-assets")]
pub use session::BrushTipTicket;
