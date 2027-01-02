use crate::brush::PaintStroke;
use crate::layer::{LayerRoot, RasterLayer, MAX_LAYERS, MAX_LAYER_NAME_BYTES};
use crate::tile::{CpuTile, HistoryRoot, TileCoord, TileData};
use crate::{
    Candidate, CanvasSize, DocumentProfile, EngineError, LayerEdit, LayerId, Limits,
    PixelSelection, PixelSelectionState, RasterEdit, RequestId, Snapshot, Source, Stroke,
};
use std::{
    collections::{BTreeMap, BTreeSet, VecDeque},
    sync::Arc,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Ticket {
    document: u64,
    device: u64,
    request: RequestId,
    revision: u64,
    layer: LayerId,
}
impl Ticket {
    pub fn layer(self) -> LayerId {
        self.layer
    }
}

#[derive(Clone, Debug)]
pub struct Job<T: TileData = CpuTile> {
    ticket: Ticket,
    snapshot: Snapshot<T>,
    edit: Arc<RasterEdit>,
    limits: Limits,
}

impl<T: TileData> Job<T> {
    pub fn ticket(&self) -> Ticket {
        self.ticket
    }
    pub fn snapshot(&self) -> &Snapshot<T> {
        &self.snapshot
    }
    pub fn edit(&self) -> &RasterEdit {
        &self.edit
    }
    pub fn stroke(&self) -> Option<&PaintStroke> {
        self.edit.paint()
    }
    pub fn candidate(&self, changed: BTreeMap<TileCoord, T>) -> Candidate<T> {
        self.candidate_with_removals(changed, BTreeSet::new())
    }
    pub fn candidate_with_removals(
        &self,
        changed: BTreeMap<TileCoord, T>,
        removed: BTreeSet<TileCoord>,
    ) -> Candidate<T> {
        Candidate {
            ticket: self.ticket,
            changed,
            removed,
        }
    }
    pub fn limits(&self) -> Limits {
        self.limits
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum RequestState {
    Pending,
    Published(u64),
    NoChange(u64),
    Failed(EngineError),
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Complete {
    Published(u64),
    NoChange(u64),
    Recompute,
    Stale,
    Failed(EngineError),
}

#[derive(Clone, Debug)]
pub enum SaveResult<T: TileData = CpuTile> {
    Waiting,
    Ready(Snapshot<T>),
    Failed(EngineError),
}

#[derive(Clone)]
struct Request {
    expected: u64,
    source: Source,
    layer: LayerId,
    edit: Arc<RasterEdit>,
    state: RequestState,
}

#[derive(Clone, Copy)]
enum Entry {
    Edit(RequestId),
    Save(RequestId),
}

/// Exactly one owner publishes immutable roots. Executers may complete out of
/// order; a ticket based on a different root is never silently rebased.
pub struct Engine<T: TileData = CpuTile> {
    current: Snapshot<T>,
    device: u64,
    requires_recovery: bool,
    limits: Limits,
    queue: VecDeque<Entry>,
    requests: BTreeMap<RequestId, Request>,
    retired_request_through: Option<RequestId>,
    saves: BTreeMap<RequestId, SaveResult<T>>,
    undo: VecDeque<HistoryRoot<T>>,
    redo: Vec<HistoryRoot<T>>,
}

impl Engine<CpuTile> {
    pub fn new(document: u64, size: CanvasSize, limits: Limits) -> Self {
        Self::new_with_tiles(document, size, limits)
    }
}
impl<T: TileData> Engine<T> {
    /// Layer operation on the unique owner. Native product UI must gate this on layered storage support.
    pub fn add_raster_layer(&mut self, name: String) -> Result<LayerId, EngineError> {
        self.ensure_live()?;
        if !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        if name.is_empty() || name.len() > MAX_LAYER_NAME_BYTES {
            return Err(EngineError::InvalidLayer);
        }
        if self.current.layer_count() >= MAX_LAYERS {
            return Err(EngineError::BudgetExceeded);
        }
        let id = LayerId::from_raw(self.current.next_layer)
            .map_err(|_| EngineError::IdentityExhausted)?;
        let next = self
            .current
            .next_layer
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)?;
        let mut layers = self.current.layers.as_ref().clone();
        layers.push(RasterLayer::empty(id, name));
        self.publish_layer_root(Arc::new(layers))?;
        self.current.layer = id;
        self.current.next_layer = next;
        Ok(id)
    }
    /// Topology/metadata transaction. Reject a stale revision or
    /// outstanding work rather than retargeting any admitted stroke.
    pub fn edit_layer(
        &mut self,
        expected: u64,
        layer: LayerId,
        edit: LayerEdit,
    ) -> Result<bool, EngineError> {
        self.ensure_live()?;
        if expected != self.current.revision {
            return Err(EngineError::RevisionConflict);
        }
        if !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        let mut layers = self.current.layers.as_ref().clone();
        let index = layers
            .iter()
            .position(|v| v.info.id == layer)
            .ok_or(EngineError::InvalidLayer)?;
        let info = &mut layers[index].info;
        match edit {
            LayerEdit::Rename(name) => {
                if name.is_empty() || name.len() > MAX_LAYER_NAME_BYTES {
                    return Err(EngineError::InvalidLayer);
                }
                if info.name == name {
                    return Ok(false);
                }
                info.name = name;
            }
            LayerEdit::Opacity(value) => {
                if info.opacity == value {
                    return Ok(false);
                }
                info.opacity = value;
            }
            LayerEdit::Blend(mode) => {
                if info.blend == mode {
                    return Ok(false);
                }
                info.blend = mode;
            }
            LayerEdit::Visible(value) => {
                if info.visible == value {
                    return Ok(false);
                }
                info.visible = value;
            }
            LayerEdit::Locked(value) => {
                if info.locked == value {
                    return Ok(false);
                }
                info.locked = value;
            }
            LayerEdit::MoveTo(target) => {
                if target >= layers.len() {
                    return Err(EngineError::InvalidLayer);
                }
                if target == index {
                    return Ok(false);
                }
                let moved = layers.remove(index);
                layers.insert(target, moved);
            }
            LayerEdit::Delete => {
                if layers.len() <= 1 {
                    return Err(EngineError::InvalidLayer);
                }
                layers.remove(index);
            }
        }
        self.publish_layer_root(Arc::new(layers))?;
        Ok(true)
    }
    fn publish_layer_root(&mut self, root: LayerRoot<T>) -> Result<(), EngineError> {
        let revision = self
            .current
            .revision
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)?;
        self.push_undo(self.current.history_root());
        self.redo.clear();
        self.current.install_root(root);
        self.current.revision = revision;
        Ok(())
    }
    /// Replace the pixel selection as a content history entry. No raster tile
    /// allocation or mutable external selection state is involved.
    pub fn set_pixel_selection(
        &mut self,
        expected_revision: u64,
        shape: PixelSelection,
    ) -> Result<bool, EngineError> {
        self.ensure_live()?;
        if expected_revision != self.current.revision {
            return Err(EngineError::RevisionConflict);
        }
        if !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        shape.validate(self.current.size())?;
        if self.current.pixel_selection.shape == shape {
            return Ok(false);
        }
        let revision = self
            .current
            .revision
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)?;
        self.push_undo(self.current.history_root());
        self.redo.clear();
        self.current.pixel_selection = PixelSelectionState { shape, revision };
        self.current.revision = revision;
        Ok(true)
    }
    /// Active layer selection is session state, not a document history entry. Do not redirect a pending stroke.
    pub fn select_layer(&mut self, layer: LayerId) -> Result<(), EngineError> {
        self.ensure_live()?;
        if !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        self.current = self.current.for_layer(layer)?;
        Ok(())
    }
    pub fn new_with_tiles(document: u64, size: CanvasSize, limits: Limits) -> Self {
        Self::new_with_profile(document, size, limits, DocumentProfile::native())
    }
    pub fn new_with_profile(
        document: u64,
        size: CanvasSize,
        limits: Limits,
        profile: DocumentProfile,
    ) -> Self {
        let mut current = Snapshot::empty(document, size);
        current.profile = profile;
        Self {
            current,
            device: 0,
            requires_recovery: false,
            limits,
            queue: VecDeque::new(),
            requests: BTreeMap::new(),
            retired_request_through: None,
            saves: BTreeMap::new(),
            undo: VecDeque::new(),
            redo: Vec::new(),
        }
    }

    /// Restore into a new owner session, not a replacement of a live document.
    /// History and pending tickets are not made up from recovered pixels.
    pub fn from_recovered_root(root: Snapshot<T>, limits: Limits) -> Result<Self, EngineError> {
        if root.total_tile_count() > limits.max_tiles {
            return Err(EngineError::BudgetExceeded);
        }
        let first = root.all_tiles().next().map(|(_, tile)| tile);
        if root.all_tiles().any(|(coord, tile)| {
            !tile.valid_for(coord) || first.is_some_and(|base| !base.compatible_with(tile))
        }) {
            return Err(EngineError::InvalidCandidate);
        }
        let mut engine =
            Self::new_with_profile(root.document(), root.size(), limits, root.profile());
        root.manifest().validate()?;
        root.pixel_selection()
            .validate(root.size(), root.revision())?;
        engine.current = root;
        Ok(engine)
    }

    pub fn snapshot(&self) -> Snapshot<T> {
        self.current.clone()
    }

    /// Queue order is stable: edits are appended and removed only from the
    /// first or last edit. First/last/count identifies the pending edit range
    /// even when a failed/no-op prefix is retired without advancing revision.
    pub fn pending_preview_key(&self) -> Option<crate::PendingPreviewKey> {
        let mut ids = self.queue.iter().filter_map(|entry| match entry {
            Entry::Edit(id) => Some(*id),
            Entry::Save(_) => None,
        });
        let first = ids.next()?;
        let mut last = first;
        let mut count = 1;
        for id in ids {
            last = id;
            count += 1;
        }
        Some(crate::PendingPreviewKey { first, last, count })
    }

    /// Compose completed-but-unpublished human strokes in queue order, then
    /// the active prefix. This is display only, with a bounded total budget.
    pub fn preview(
        &self,
        key: crate::PreviewKey,
        active: Option<Stroke>,
    ) -> Result<crate::PreviewWork<T>, EngineError> {
        self.preview_paint(key, active.map(Into::into))
    }
    pub fn preview_paint(
        &self,
        key: crate::PreviewKey,
        active: Option<PaintStroke>,
    ) -> Result<crate::PreviewWork<T>, EngineError> {
        self.ensure_live()?;
        if key.domain != crate::PreviewDomain::Paint
            || key.document != self.current.document()
            || key.revision != self.current.revision()
            || key.layer != self.current.layer_id()
            || key.pending != self.pending_preview_key()
            || key.active != active.is_some()
        {
            return Err(EngineError::RevisionConflict);
        }
        let mut strokes = Vec::new();
        for entry in &self.queue {
            if let Entry::Edit(id) = entry {
                let request = self.requests.get(id).ok_or(EngineError::InvalidCandidate)?;
                // A preview cannot predict a version-checked external mutation.
                if request.source != Source::Human || request.layer != self.current.layer_id() {
                    return Err(EngineError::Busy);
                }
                let RasterEdit::Paint(stroke) = request.edit.as_ref() else {
                    return Err(EngineError::Busy);
                };
                strokes.push(stroke.clone());
            }
        }
        if let Some(stroke) = active {
            if !self.current.target_editable() {
                return Err(EngineError::LayerNotEditable);
            }
            stroke.validate(self.current.size(), self.limits, false)?;
            strokes.push(Arc::new(stroke));
        }
        if strokes.is_empty() {
            return Err(EngineError::InvalidStroke);
        }
        // Do not make one preview arbitrarily expensive when edits back up.
        if strokes.len() > 4
            || strokes.iter().map(|s| s.point_count()).sum::<usize>() > self.limits.max_points
        {
            return Err(EngineError::BudgetExceeded);
        }
        let mut limits = if strokes.iter().all(|s| s.round().is_some()) {
            self.limits.for_round()
        } else {
            self.limits
        };
        limits.max_raster_work /= strokes.len() as u64;
        Ok(crate::PreviewWork {
            key,
            snapshot: self.snapshot(),
            content: crate::preview::PreviewContent::Paint(strokes),
            limits,
        })
    }

    pub fn preview_curves(
        &self,
        key: crate::PreviewKey,
        luts: Arc<crate::CurvesLuts>,
    ) -> Result<crate::PreviewWork<T>, EngineError> {
        self.ensure_live()?;
        if key.domain != crate::PreviewDomain::Curves
            || key.document != self.current.document()
            || key.revision != self.current.revision()
            || key.layer != self.current.layer_id()
            || key.pending.is_some()
            || !key.active
        {
            return Err(EngineError::RevisionConflict);
        }
        if !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        if !self.current.target_editable() {
            return Err(EngineError::LayerNotEditable);
        }
        crate::adjustment::plan_curves(&self.current, &luts, self.limits)?;
        Ok(crate::PreviewWork {
            key,
            snapshot: self.snapshot(),
            content: crate::preview::PreviewContent::Curves(luts),
            limits: self.limits,
        })
    }
    pub fn requires_recovery(&self) -> bool {
        self.requires_recovery
    }
    fn ensure_live(&self) -> Result<(), EngineError> {
        if self.requires_recovery {
            Err(EngineError::DeviceLost)
        } else {
            Ok(())
        }
    }
    pub fn history_depth(&self) -> (usize, usize) {
        (self.undo.len(), self.redo.len())
    }

    pub fn queue_len(&self) -> usize {
        self.queue.len()
    }
    pub fn has_pending_discrete(&self) -> bool {
        self.queue.iter().any(|e| matches!(e, Entry::Edit(id) if self.requests.get(id).is_some_and(|r| r.edit.paint().is_none())))
    }

    pub fn request_state(&self, id: RequestId) -> Option<RequestState> {
        self.requests.get(&id).map(|r| r.state)
    }

    /// The native owner allocates monotonically increasing local request IDs.
    /// A consumed terminal receipt is not undo/history; retain pending and
    /// external requests, then fence retired IDs against replay. Generic
    /// submit callers keep their existing explicit receipt budget contract.
    pub fn submit_local(
        &mut self,
        id: RequestId,
        expected: u64,
        edit: impl Into<RasterEdit>,
    ) -> Result<RequestState, EngineError> {
        self.ensure_live()?;
        if !self.requests.contains_key(&id)
            && self.requests.len() >= self.limits.max_requests.min(128)
        {
            let retired = &mut self.retired_request_through;
            self.requests.retain(|&old, request| {
                let remove = old < id
                    && request.source == Source::Human
                    && request.state != RequestState::Pending;
                if remove {
                    *retired = (*retired).max(Some(old));
                }
                !remove
            });
        }
        self.submit(id, expected, Source::Human, edit)
    }

    pub fn submit(
        &mut self,
        id: RequestId,
        expected: u64,
        source: Source,
        edit: impl Into<RasterEdit>,
    ) -> Result<RequestState, EngineError> {
        self.ensure_live()?;
        let edit = edit.into();
        if let Some(r) = self.requests.get(&id) {
            return if r.expected == expected
                && r.source == source
                && r.layer == self.current.layer_id()
                && *r.edit == edit
            {
                Ok(r.state)
            } else {
                Err(EngineError::IdReused)
            };
        }
        if self
            .retired_request_through
            .is_some_and(|retired| id <= retired)
        {
            return Err(EngineError::IdReused);
        }
        if expected != self.current.revision {
            return Err(EngineError::RevisionConflict);
        }
        // Discrete edits must settle before accepting strokes or previews.
        // This keeps the initial selection/delete slice version-bound.
        if ((source == Source::External || edit.paint().is_none()) && !self.queue.is_empty())
            || self.has_pending_discrete()
        {
            return Err(EngineError::Busy);
        }
        if self.queue.len() >= self.limits.max_pending
            || self.requests.len() >= self.limits.max_requests
        {
            return Err(EngineError::BudgetExceeded);
        }
        if !self.current.target_editable() {
            return Err(EngineError::LayerNotEditable);
        }
        edit.validate(self.current.size, self.limits)?;
        if let RasterEdit::Transform(t) = &edit {
            crate::transform::plan_transform(&self.current, t, self.limits)?;
        }
        self.requests.insert(
            id,
            Request {
                expected,
                source,
                layer: self.current.layer_id(),
                edit: Arc::new(edit),
                state: RequestState::Pending,
            },
        );
        self.queue.push_back(Entry::Edit(id));
        Ok(RequestState::Pending)
    }

    /// The host may dispatch the first pending edit; the save barrier remains ordered.
    pub fn next_job(&self) -> Result<Option<Job<T>>, EngineError> {
        self.ensure_live()?;
        match self.queue.front() {
            Some(Entry::Edit(id)) => self.job(*id).map(Some),
            _ => Ok(None),
        }
    }
    pub fn job(&self, id: RequestId) -> Result<Job<T>, EngineError> {
        self.ensure_live()?;
        let r = self
            .requests
            .get(&id)
            .filter(|r| r.state == RequestState::Pending)
            .ok_or(EngineError::UnknownRequest)?;
        Ok(Job {
            ticket: Ticket {
                document: self.current.document,
                device: self.device,
                request: id,
                revision: self.current.revision,
                layer: r.layer,
            },
            snapshot: self.current.for_layer(r.layer)?,
            edit: r.edit.clone(),
            limits: r.edit.effective_limits(self.limits),
        })
    }

    pub fn complete(
        &mut self,
        ticket: Ticket,
        result: Result<Candidate<T>, EngineError>,
    ) -> Complete {
        if self.requires_recovery
            || ticket.document != self.current.document
            || ticket.device != self.device
            || self.request_state(ticket.request) != Some(RequestState::Pending)
        {
            return Complete::Stale;
        }
        if ticket.layer != self.current.layer_id()
            || ticket.revision != self.current.revision
            || !matches!(self.queue.front(), Some(Entry::Edit(id)) if *id == ticket.request)
        {
            return Complete::Recompute;
        }
        let applied = result.and_then(|candidate| {
            if candidate.ticket != ticket {
                return Err(EngineError::InvalidCandidate);
            }
            if candidate
                .changed
                .len()
                .saturating_add(candidate.removed.len())
                > self.requests[&ticket.request]
                    .edit
                    .effective_limits(self.limits)
                    .max_changed_tiles
            {
                return Err(EngineError::BudgetExceeded);
            }
            self.current
                .apply(candidate.changed, candidate.removed, self.limits.max_tiles)
        });
        let applied = applied.and_then(|tiles| {
            self.current
                .revision
                .checked_add(1)
                .map(|rev| (tiles, rev))
                .ok_or(EngineError::IdentityExhausted)
        });
        self.queue.pop_front();
        let (state, outcome) = match applied {
            Ok((tiles, _)) if Arc::ptr_eq(&tiles, &self.current.layers) => {
                let rev = self.current.revision;
                (RequestState::NoChange(rev), Complete::NoChange(rev))
            }
            Ok((tiles, rev)) => {
                self.push_undo(self.current.history_root());
                self.redo.clear();
                self.current.install_root(tiles);
                self.current.revision = rev;
                (RequestState::Published(rev), Complete::Published(rev))
            }
            Err(error) => {
                self.fail_queued_saves(EngineError::PriorEditFailed);
                (RequestState::Failed(error), Complete::Failed(error))
            }
        };
        if let Some(r) = self.requests.get_mut(&ticket.request) {
            r.state = state;
        }
        self.flush_saves();
        outcome
    }

    fn push_undo(&mut self, tiles: HistoryRoot<T>) {
        if self.limits.max_history == 0 {
            return;
        }
        if self.undo.len() >= self.limits.max_history {
            self.undo.pop_front();
        }
        self.undo.push_back(tiles);
    }

    pub fn request_save(&mut self, id: RequestId) -> Result<(), EngineError> {
        self.ensure_live()?;
        if self.saves.contains_key(&id) {
            return Ok(());
        }
        if self.saves.len() >= self.limits.max_snapshots
            || self.queue.len() >= self.limits.max_pending
        {
            return Err(EngineError::BudgetExceeded);
        }
        self.saves.insert(id, SaveResult::Waiting);
        self.queue.push_back(Entry::Save(id));
        self.flush_saves();
        Ok(())
    }

    pub fn save_state(&self, id: RequestId) -> Option<&SaveResult<T>> {
        self.saves.get(&id)
    }

    pub fn release_save(&mut self, id: RequestId) -> Result<SaveResult<T>, EngineError> {
        match self.saves.get(&id) {
            Some(SaveResult::Waiting) => Err(EngineError::Busy),
            Some(_) => self.saves.remove(&id).ok_or(EngineError::UnknownRequest),
            None => Err(EngineError::UnknownRequest),
        }
    }

    fn flush_saves(&mut self) {
        while let Some(Entry::Save(id)) = self.queue.front().copied() {
            if let Some(s @ SaveResult::Waiting) = self.saves.get_mut(&id) {
                *s = SaveResult::Ready(self.current.clone());
            }
            self.queue.pop_front();
        }
    }

    fn fail_queued_saves(&mut self, error: EngineError) {
        for entry in &self.queue {
            if let Entry::Save(id) = entry {
                if let Some(s @ SaveResult::Waiting) = self.saves.get_mut(id) {
                    *s = SaveResult::Failed(error);
                }
            }
        }
    }

    pub fn undo(&mut self) -> Result<(), EngineError> {
        self.ensure_live()?;
        if let Some(i) = self.queue.iter().rposition(|e| matches!(e, Entry::Edit(_))) {
            let Some(Entry::Edit(id)) = self.queue.remove(i) else {
                return Err(EngineError::UnknownRequest);
            };
            if let Some(r) = self.requests.get_mut(&id) {
                r.state = RequestState::Failed(EngineError::Cancelled);
            }
            for entry in self.queue.iter().skip(i) {
                if let Entry::Save(id) = entry {
                    if let Some(s @ SaveResult::Waiting) = self.saves.get_mut(id) {
                        *s = SaveResult::Failed(EngineError::Cancelled);
                    }
                }
            }
            self.flush_saves();
            return Ok(());
        }
        let rev = self
            .current
            .revision
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)?;
        let tiles = self.undo.pop_back().ok_or(EngineError::NoHistory)?;
        self.redo.push(self.current.history_root());
        self.current.install_history(tiles, rev);
        self.current.revision = rev;
        Ok(())
    }

    pub fn redo(&mut self) -> Result<(), EngineError> {
        self.ensure_live()?;
        if !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        let rev = self
            .current
            .revision
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)?;
        let tiles = self.redo.pop().ok_or(EngineError::NoHistory)?;
        self.push_undo(self.current.history_root());
        self.current.install_history(tiles, rev);
        self.current.revision = rev;
        Ok(())
    }

    /// Recovery keeps the committed root. Unpublished jobs and dependent save
    /// barriers fail explicitly; a new device must request new tickets.
    pub fn device_lost(&mut self) -> Result<(), EngineError> {
        self.device = self
            .device
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)?;
        if T::DEVICE_OWNED {
            self.requires_recovery = true;
            for save in self.saves.values_mut() {
                *save = SaveResult::Failed(EngineError::DeviceLost);
            }
        }
        self.fail_queued_saves(EngineError::DeviceLost);
        while let Some(entry) = self.queue.pop_front() {
            if let Entry::Edit(id) = entry {
                if let Some(r) = self.requests.get_mut(&id) {
                    r.state = RequestState::Failed(EngineError::DeviceLost);
                }
            }
        }
        Ok(())
    }
}

#[path = "engine/discrete_preview.rs"]
mod discrete_preview;
