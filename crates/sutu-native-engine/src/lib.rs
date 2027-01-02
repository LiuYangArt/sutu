//! Native headless document slice, independent of desktop and panel runtimes.
//! The CPU reference uses RGBA8; it is not the production GPU renderer.

pub mod adjustment;
pub mod brush;
pub mod gradient;
pub mod spline;
pub mod transform;
pub use sutu_core_color::curves::{CurveEndpoints, CurvesLuts, NaturalCurve};
mod engine;
mod raster_edit;
mod selection;
pub use raster_edit::{plan_clear_mask, plan_clear_rect, ClearTile, PixelRect, RasterEdit};
pub use selection::{
    polygon_selection, MaskTile, PixelSelection, PixelSelectionState, SelectionCombine,
    SelectionMask, MASK_TILE_BYTES, MAX_FEATHER_RADIUS, MAX_MASK_BYTES, MAX_POLYGON_POINTS,
};
pub use sutu_core_color::{composite_layer_reference, LayerBlend};
mod layer;
pub use layer::{LayerEdit, LayerId, LayerInfo, LayerManifest, LayerTileKey};
mod paint;
mod preview;
pub use preview::{PendingPreviewKey, PreviewDomain, PreviewKey, PreviewWork};
mod schema;
mod tile;

pub use engine::{Complete, Engine, Job, RequestState, SaveResult, Ticket};
pub use paint::{for_each_stamp, for_each_stroke_stamp, rasterize_cpu, Candidate};
pub use schema::{
    CanvasSize, DocumentFormat, DocumentProfile, EngineError, Limits, Point, RequestId, Source,
    Stroke,
};
pub use tile::{CpuTile, Snapshot, TileCoord, TileData, TILE_EDGE};
