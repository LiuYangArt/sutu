//! Non-authoritative live-stroke input. There is no transaction ticket here
//! and no method that converts preview output into a publication candidate.
use crate::{Limits, Snapshot, Stroke, TileData};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct PreviewKey {
    pub document: u64,
    pub revision: u64,
    pub generation: u64,
    pub stroke: u64,
    pub sequence: u64,
}
#[derive(Clone, Debug)]
pub struct PreviewWork<T: TileData> {
    pub(crate) key: PreviewKey,
    pub(crate) snapshot: Snapshot<T>,
    pub(crate) stroke: Stroke,
    pub(crate) limits: Limits,
}
impl<T: TileData> PreviewWork<T> {
    pub fn key(&self) -> PreviewKey {
        self.key
    }
    pub fn snapshot(&self) -> &Snapshot<T> {
        &self.snapshot
    }
    pub fn stroke(&self) -> &Stroke {
        &self.stroke
    }
    pub fn limits(&self) -> Limits {
        self.limits
    }
}
