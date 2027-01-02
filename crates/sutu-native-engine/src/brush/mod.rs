mod recipe;
mod segment;
pub use recipe::{
    BrushRecipe, ColorMixModel, DabAttributes, DabRecoveryMode, PressureLut, RoundBrushSettings,
    StrokeComposite, MAX_ROUND_DIAMETER,
};
pub use segment::{SegmentRequest, SegmentSampler};
mod planner;
pub use planner::{BrushPhase, BrushSample, RoundDab, RoundStrokePlanner};
mod bins;
mod coverage;
pub use bins::{
    plan_brush_tiles, plan_brush_tiles_clipped, plan_round_tiles, RoundTileBins, RoundTilePlan,
    ROUND_BINS_PER_AXIS, ROUND_BIN_COUNT, ROUND_BIN_EDGE,
};
pub use coverage::{alpha_darken, dab_mask, effective_radius, round_mask, round_pixel};
mod stroke;
pub use stroke::{PaintStroke, RoundStroke, RoundStrokeBuilder};

mod leash_smoothing;
pub use leash_smoothing::{LeashSmoothingSession, LeashSmoothingSettings};

mod texture;
pub use texture::{mip_lod, polyphase, StaticTip, TipLevel, TipTexture};
