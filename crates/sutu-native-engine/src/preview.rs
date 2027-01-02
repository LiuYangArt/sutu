//! Non-authoritative live-stroke input. There is no transaction ticket here
//! and no method that converts preview output into a publication candidate.
use crate::{brush::PaintStroke, LayerId, Limits, RequestId, Snapshot, TileData};
use std::sync::Arc;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PendingPreviewKey {
    pub first: RequestId,
    pub last: RequestId,
    pub count: usize,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PreviewDomain {
    Paint,
    Curves,
}
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PreviewKey {
    pub domain: PreviewDomain,
    pub document: u64,
    pub revision: u64,
    pub layer: LayerId,
    pub generation: u64,
    pub pending: Option<PendingPreviewKey>,
    pub active: bool,
    pub stroke: u64,
    pub stroke_start: u64,
    pub sequence: u64,
}
impl PreviewKey {
    pub fn same_context(self, other: Self) -> bool {
        Self {
            sequence: 0,
            ..self
        } == Self {
            sequence: 0,
            ..other
        }
    }
}
#[derive(Clone, Debug)]
pub struct PreviewWork<T: TileData> {
    pub(crate) key: PreviewKey,
    pub(crate) snapshot: Snapshot<T>,
    pub(crate) strokes: Vec<Arc<PaintStroke>>,
    pub(crate) curves: Option<Arc<crate::CurvesLuts>>,
    pub(crate) limits: Limits,
}
impl<T: TileData> PreviewWork<T> {
    pub fn key(&self) -> PreviewKey {
        self.key
    }
    pub fn snapshot(&self) -> &Snapshot<T> {
        &self.snapshot
    }
    pub fn stroke(&self) -> &PaintStroke {
        self.strokes.last().expect("validated preview is nonempty")
    }
    pub fn strokes(&self) -> impl ExactSizeIterator<Item = &PaintStroke> {
        self.strokes.iter().map(Arc::as_ref)
    }
    pub fn curves(&self) -> Option<&crate::CurvesLuts> {
        self.curves.as_deref()
    }
    pub fn limits(&self) -> Limits {
        self.limits
    }
}
