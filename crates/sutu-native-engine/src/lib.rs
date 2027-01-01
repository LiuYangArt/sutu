//! Native headless document slice, independent of desktop and panel runtimes.
//! The CPU reference uses RGBA8; it is not the production GPU renderer.

mod engine;
mod paint;
mod schema;
mod tile;

pub use engine::{Complete, Engine, Job, RequestState, SaveResult, Ticket};
pub use paint::{rasterize_cpu, Candidate};
pub use schema::{CanvasSize, EngineError, Limits, Point, RequestId, Source, Stroke};
pub use tile::{Snapshot, TILE_EDGE};
