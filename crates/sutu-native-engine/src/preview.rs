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
    Gradient,
    Transform,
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
pub(crate) enum PreviewContent {
    Paint(Vec<Arc<PaintStroke>>),
    Curves(Arc<crate::CurvesLuts>),
    Gradient(Arc<crate::gradient::GradientFill>),
    Transform(Arc<crate::transform::TransformEdit>),
}
#[derive(Clone, Debug)]
pub struct PreviewWork<T: TileData> {
    pub(crate) key: PreviewKey,
    pub(crate) snapshot: Snapshot<T>,
    pub(crate) content: PreviewContent,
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
        self.strokes()
            .last()
            .expect("validated paint preview is nonempty")
    }
    pub fn strokes(&self) -> impl ExactSizeIterator<Item = &PaintStroke> {
        let strokes = match &self.content {
            PreviewContent::Paint(strokes) => strokes.as_slice(),
            _ => &[],
        };
        strokes.iter().map(Arc::as_ref)
    }
    pub fn curves(&self) -> Option<&crate::CurvesLuts> {
        if let PreviewContent::Curves(curves) = &self.content {
            Some(curves.as_ref())
        } else {
            None
        }
    }
    pub fn gradient(&self) -> Option<&crate::gradient::GradientFill> {
        if let PreviewContent::Gradient(fill) = &self.content {
            Some(fill.as_ref())
        } else {
            None
        }
    }
    pub fn transform(&self) -> Option<&crate::transform::TransformEdit> {
        if let PreviewContent::Transform(edit) = &self.content {
            Some(edit.as_ref())
        } else {
            None
        }
    }
    pub fn limits(&self) -> Limits {
        self.limits
    }
}
