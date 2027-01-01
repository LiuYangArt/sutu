use std::{error::Error, fmt};

pub type RequestId = u64;
pub const MAX_AXIS: u32 = 15_000;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CanvasSize {
    width: u32,
    height: u32,
}

impl CanvasSize {
    pub fn new(width: u32, height: u32) -> Result<Self, EngineError> {
        if width == 0 || height == 0 || width > MAX_AXIS || height > MAX_AXIS {
            return Err(EngineError::InvalidCanvas);
        }
        Ok(Self { width, height })
    }

    pub fn width(self) -> u32 {
        self.width
    }

    pub fn height(self) -> u32 {
        self.height
    }

    pub fn contains(self, x: u32, y: u32) -> bool {
        x < self.width && y < self.height
    }
}

/// Pressure is normalized explicitly. Zero is a real zero-pressure contact.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Point {
    pub x: u32,
    pub y: u32,
    pub pressure: u16,
}

/// A deliberately bounded, deterministic CPU reference brush.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Stroke {
    pub points: Vec<Point>,
    pub diameter: u16,
    pub color: [u8; 4],
}

impl Stroke {
    pub(crate) fn validate(&self, size: CanvasSize, limits: Limits) -> Result<(), EngineError> {
        if self.points.is_empty()
            || self.points.len() > limits.max_points
            || self.diameter == 0
            || self.diameter > 512
        {
            return Err(EngineError::InvalidStroke);
        }
        if self.points.iter().any(|p| !size.contains(p.x, p.y)) {
            return Err(EngineError::OutOfBounds);
        }
        Ok(())
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Source {
    Human,
    External,
}

#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub max_pending: usize,
    pub max_requests: usize,
    pub max_history: usize,
    pub max_tiles: usize,
    pub max_changed_tiles: usize,
    pub max_points: usize,
    pub max_raster_work: u64,
    pub max_snapshots: usize,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_pending: 64,
            max_requests: 1024,
            max_history: 32,
            max_tiles: 256,
            max_changed_tiles: 64,
            max_points: 4096,
            max_raster_work: 16 * 1024 * 1024,
            max_snapshots: 8,
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum EngineError {
    InvalidCanvas,
    InvalidStroke,
    OutOfBounds,
    BudgetExceeded,
    Busy,
    RevisionConflict,
    IdReused,
    IdentityExhausted,
    UnknownRequest,
    InvalidCandidate,
    InvalidLayer,
    LayerNotEditable,
    UnsupportedLayeredDocument,
    NoHistory,
    PriorEditFailed,
    Cancelled,
    DeviceLost,
}

impl fmt::Display for EngineError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{self:?}")
    }
}
impl Error for EngineError {}
