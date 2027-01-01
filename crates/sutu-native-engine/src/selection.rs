//! Document-owned hard pixel selection. The shape is distinct from active
//! layer/session selection. The version is an identity fence, not a mask.
use crate::{CanvasSize, EngineError, PixelRect};

#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum PixelSelection {
    #[default]
    Unrestricted,
    Empty,
    Rect(PixelRect),
}
impl PixelSelection {
    pub fn validate(self, size: CanvasSize) -> Result<(), EngineError> {
        match self {
            Self::Rect(rect) => rect.validate(size),
            _ => Ok(()),
        }
    }
    /// Half-open coverage for the supported hard mask. None means no covered
    /// pixels, not unrestricted. Unrestricted covers the whole document.
    pub fn bounds(self, size: CanvasSize) -> Option<PixelRect> {
        match self {
            Self::Unrestricted => PixelRect::new([0, 0], [size.width(), size.height()]).ok(),
            Self::Empty => None,
            Self::Rect(rect) => Some(rect),
        }
    }
    pub fn contains(self, point: [u32; 2], size: CanvasSize) -> bool {
        self.bounds(size).is_some_and(|r| r.contains(point))
    }
}
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct PixelSelectionState {
    pub shape: PixelSelection,
    pub revision: u64,
}
impl PixelSelectionState {
    pub fn validate(self, size: CanvasSize, document_revision: u64) -> Result<(), EngineError> {
        if self.revision > document_revision {
            return Err(EngineError::RevisionConflict);
        }
        self.shape.validate(size)
    }
}
