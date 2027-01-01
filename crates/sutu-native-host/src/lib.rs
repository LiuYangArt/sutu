//! Host-owned state and input admission. No UI toolkit or legacy shell.
mod geometry;
mod ingress;
pub use geometry::{CanvasGeometry, CanvasPlacement, GeometryError};
mod panel;
mod preview_gate;
pub use preview_gate::LivePreviewGate;
mod session;
#[cfg(windows)]
pub mod windows_capture;

pub use ingress::{Brush, CapturedStroke, Ingress, IngressError, Route, Viewport};
pub use panel::{
    parse_panel_request, HostState, PanelAction, PanelError, PanelReply, PanelRequest,
};
pub use session::{HostError, HostSession};

mod durability;
pub use durability::{Durability, DurabilityError, DurabilityStatus, RecoveryToken, SaveToken};
