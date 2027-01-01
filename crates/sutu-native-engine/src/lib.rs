//! Native headless document slice, independent of desktop and panel runtimes.
//! The CPU reference uses RGBA8; it is not the production GPU renderer.

pub mod brush;
mod engine;
mod raster_edit;
mod selection;
pub use raster_edit::{plan_clear_rect, ClearTile, PixelRect, RasterEdit};
pub use selection::{PixelSelection, PixelSelectionState};
mod layer_blend;
pub use layer_blend::{composite_layer_reference, LayerBlend};
mod layer;
pub use layer::{LayerEdit, LayerId, LayerInfo, LayerManifest, LayerTileKey};
mod paint;
mod preview;
pub use preview::{PendingPreviewKey, PreviewKey, PreviewWork};
mod schema;
mod tile;

pub use engine::{Complete, Engine, Job, RequestState, SaveResult, Ticket};
pub use paint::{for_each_stamp, for_each_stroke_stamp, rasterize_cpu, Candidate};
pub use schema::{
    CanvasSize, DocumentFormat, DocumentProfile, EngineError, Limits, Point, RequestId, Source,
    Stroke,
};
pub use tile::{CpuTile, Snapshot, TileCoord, TileData, TILE_EDGE};
