use crate::tile::TileMap;
use crate::{Candidate, CanvasSize, EngineError, Limits, RequestId, Snapshot, Source, Stroke};
use std::{
    collections::{BTreeMap, VecDeque},
    sync::Arc,
};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct Ticket {
    document: u64,
    device: u64,
    request: RequestId,
    revision: u64,
}

#[derive(Clone, Debug)]
pub struct Job {
    ticket: Ticket,
    snapshot: Snapshot,
    stroke: Arc<Stroke>,
    limits: Limits,
}

impl Job {
    pub fn ticket(&self) -> Ticket {
        self.ticket
    }
    pub fn snapshot(&self) -> &Snapshot {
        &self.snapshot
    }
    pub fn stroke(&self) -> &Stroke {
        &self.stroke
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
pub enum SaveResult {
    Waiting,
    Ready(Snapshot),
    Failed(EngineError),
}

#[derive(Clone)]
struct Request {
    expected: u64,
    source: Source,
    stroke: Arc<Stroke>,
    state: RequestState,
}

#[derive(Clone, Copy)]
enum Entry {
    Edit(RequestId),
    Save(RequestId),
}

/// Exactly one owner publishes immutable roots. Executers may complete out of
/// order; a ticket based on a different root is never silently rebased.
pub struct Engine {
    current: Snapshot,
    device: u64,
    limits: Limits,
    queue: VecDeque<Entry>,
    requests: BTreeMap<RequestId, Request>,
    saves: BTreeMap<RequestId, SaveResult>,
    undo: VecDeque<Arc<TileMap>>,
    redo: Vec<Arc<TileMap>>,
}

impl Engine {
    pub fn new(document: u64, size: CanvasSize, limits: Limits) -> Self {
        Self {
            current: Snapshot::empty(document, size),
            device: 0,
            limits,
            queue: VecDeque::new(),
            requests: BTreeMap::new(),
            saves: BTreeMap::new(),
            undo: VecDeque::new(),
            redo: Vec::new(),
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        self.current.clone()
    }

    pub fn history_depth(&self) -> (usize, usize) {
        (self.undo.len(), self.redo.len())
    }

    pub fn queue_len(&self) -> usize {
        self.queue.len()
    }

    pub fn request_state(&self, id: RequestId) -> Option<RequestState> {
        self.requests.get(&id).map(|r| r.state)
    }

    pub fn submit(
        &mut self,
        id: RequestId,
        expected: u64,
        source: Source,
        stroke: Stroke,
    ) -> Result<RequestState, EngineError> {
        if let Some(r) = self.requests.get(&id) {
            return if r.expected == expected && r.source == source && *r.stroke == stroke {
                Ok(r.state)
            } else {
                Err(EngineError::IdReused)
            };
        }
        if expected != self.current.revision {
            return Err(EngineError::RevisionConflict);
        }
        if source == Source::External && !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        if self.queue.len() >= self.limits.max_pending
            || self.requests.len() >= self.limits.max_requests
        {
            return Err(EngineError::BudgetExceeded);
        }
        stroke.validate(self.current.size, self.limits)?;
        self.requests.insert(
            id,
            Request {
                expected,
                source,
                stroke: Arc::new(stroke),
                state: RequestState::Pending,
            },
        );
        self.queue.push_back(Entry::Edit(id));
        Ok(RequestState::Pending)
    }

    pub fn job(&self, id: RequestId) -> Result<Job, EngineError> {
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
            },
            snapshot: self.current.clone(),
            stroke: r.stroke.clone(),
            limits: self.limits,
        })
    }

    pub fn complete(&mut self, ticket: Ticket, result: Result<Candidate, EngineError>) -> Complete {
        if ticket.document != self.current.document
            || ticket.device != self.device
            || self.request_state(ticket.request) != Some(RequestState::Pending)
        {
            return Complete::Stale;
        }
        if ticket.revision != self.current.revision
            || !matches!(self.queue.front(), Some(Entry::Edit(id)) if *id == ticket.request)
        {
            return Complete::Recompute;
        }
        let applied = result.and_then(|candidate| {
            if candidate.ticket != ticket {
                return Err(EngineError::InvalidCandidate);
            }
            if candidate.changed.len() > self.limits.max_changed_tiles {
                return Err(EngineError::BudgetExceeded);
            }
            self.current.apply(candidate.changed, self.limits.max_tiles)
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
            Ok((tiles, _)) if tiles == self.current.tiles => {
                let rev = self.current.revision;
                (RequestState::NoChange(rev), Complete::NoChange(rev))
            }
            Ok((tiles, rev)) => {
                self.push_undo(self.current.tiles.clone());
                self.redo.clear();
                self.current.tiles = tiles;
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

    fn push_undo(&mut self, tiles: Arc<TileMap>) {
        if self.limits.max_history == 0 {
            return;
        }
        if self.undo.len() >= self.limits.max_history {
            self.undo.pop_front();
        }
        self.undo.push_back(tiles);
    }

    pub fn request_save(&mut self, id: RequestId) -> Result<(), EngineError> {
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

    pub fn save_state(&self, id: RequestId) -> Option<&SaveResult> {
        self.saves.get(&id)
    }

    pub fn release_save(&mut self, id: RequestId) -> Result<SaveResult, EngineError> {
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
        self.redo.push(self.current.tiles.clone());
        self.current.tiles = tiles;
        self.current.revision = rev;
        Ok(())
    }

    pub fn redo(&mut self) -> Result<(), EngineError> {
        if !self.queue.is_empty() {
            return Err(EngineError::Busy);
        }
        let rev = self
            .current
            .revision
            .checked_add(1)
            .ok_or(EngineError::IdentityExhausted)?;
        let tiles = self.redo.pop().ok_or(EngineError::NoHistory)?;
        self.push_undo(self.current.tiles.clone());
        self.current.tiles = tiles;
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
