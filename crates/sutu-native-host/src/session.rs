use crate::{
    Brush, HostState, Ingress, IngressError, PanelAction, PanelError, PanelReply, PanelRequest,
    Route, Viewport,
};
use std::collections::BTreeMap;
use sutu_input::types::{InputSourceV3, NativeTabletEventV3};
use sutu_native_engine::{
    rasterize_cpu, Candidate, Complete, CpuTile, Engine, EngineError, Job, RequestId, Snapshot,
    Source, Ticket, TileData,
};

const PANEL_REQUEST_LIMIT: usize = 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostError {
    Input(IngressError),
    Engine(EngineError),
    InvalidLease,
}

/// The host is the only owner of mutable engine and tool state. A panel
/// replacement changes its lease, not the document identity or history.
pub struct HostSession<T: TileData = CpuTile> {
    engine: Engine<T>,
    ingress: Ingress,
    brush: Brush,
    config_revision: u64,
    panel_lease: u64,
    replies: BTreeMap<u64, (PanelRequest, PanelReply)>,
    last_panel_request: u64,
    next_stroke: u64,
    in_flight: Option<Ticket>,
}

impl<T: TileData> HostSession<T> {
    pub fn new(engine: Engine<T>, source: InputSourceV3) -> Self {
        Self {
            engine,
            ingress: Ingress::new(source, 4096),
            brush: Brush {
                diameter: 16,
                color: [40, 80, 160, 255],
            },
            config_revision: 0,
            panel_lease: 0,
            replies: BTreeMap::new(),
            last_panel_request: 0,
            next_stroke: 1,
            in_flight: None,
        }
    }

    pub fn attach_panel(&mut self) -> Result<HostState, HostError> {
        self.panel_lease = self
            .panel_lease
            .checked_add(1)
            .ok_or(HostError::InvalidLease)?;
        self.replies.clear();
        self.last_panel_request = 0;
        Ok(self.state())
    }

    pub fn state(&self) -> HostState {
        let snapshot = self.engine.snapshot();
        let (undo, redo) = self.engine.history_depth();
        HostState {
            panel_lease: self.panel_lease,
            document: snapshot.document(),
            doc_revision: snapshot.revision(),
            config_revision: self.config_revision,
            brush_size: self.brush.diameter,
            undo,
            redo,
            drawing: self.ingress.active() || self.engine.queue_len() != 0,
        }
    }

    pub fn snapshot(&self) -> Snapshot<T> {
        self.engine.snapshot()
    }

    /// Called by the owner only when a preview slot is available. No raster work
    /// occurs here. The prefix uses the same frozen brush as the final stroke.
    pub fn preview_key(&self) -> Option<sutu_native_engine::PreviewKey> {
        let pending = self.engine.pending_preview_key();
        let active = self.ingress.prefix_identity();
        if pending.is_none() && active.is_none() {
            return None;
        }
        let (generation, stroke, stroke_start, sequence) =
            active.unwrap_or((self.ingress.generation(), 0, 0, 0));
        let root = self.snapshot();
        Some(sutu_native_engine::PreviewKey {
            document: root.document(),
            revision: root.revision(),
            layer: root.layer_id(),
            generation,
            pending,
            active: active.is_some(),
            stroke,
            stroke_start,
            sequence,
        })
    }
    pub fn preview_work(&self) -> Result<Option<sutu_native_engine::PreviewWork<T>>, HostError> {
        let Some(key) = self.preview_key() else {
            return Ok(None);
        };
        let stroke = self.ingress.prefix();
        self.engine
            .preview(key, stroke)
            .map(Some)
            .map_err(HostError::Engine)
    }
    pub fn admits_preview(&self, key: sutu_native_engine::PreviewKey) -> bool {
        self.preview_key() == Some(key) && !self.engine.requires_recovery()
    }

    pub fn generation(&self) -> u64 {
        self.ingress.generation()
    }

    pub fn fence(&mut self) -> Result<u64, HostError> {
        self.ingress.fence().map_err(HostError::Input)
    }

    /// Only admission and document sequencing happen on the owner. This never waits
    /// for an executor, and the OS message callback does not enter this method.
    pub fn admit_input(
        &mut self,
        generation: u64,
        event: NativeTabletEventV3,
        viewport: Viewport,
    ) -> Result<Option<RequestId>, HostError> {
        if self.engine.requires_recovery() {
            return Err(HostError::Engine(EngineError::DeviceLost));
        }
        let snap = self.engine.snapshot();
        let route = self
            .ingress
            .route(generation, event, viewport, snap.size(), self.brush)
            .map_err(HostError::Input)?;
        let Route::Finished(stroke) = route else {
            return Ok(None);
        };
        let id = self.next_stroke;
        self.next_stroke = id
            .checked_add(1)
            .ok_or(HostError::Engine(EngineError::IdentityExhausted))?;
        self.engine
            .submit(id, snap.revision(), Source::Human, stroke.stroke)
            .map_err(HostError::Engine)?;
        Ok(Some(id))
    }

    /// At most one in-flight job, without blocking the owner or the input pump.
    pub fn dispatch_next(&mut self) -> Result<Option<Job<T>>, HostError> {
        if self.in_flight.is_some() {
            return Ok(None);
        }
        let job = self.engine.next_job().map_err(HostError::Engine)?;
        self.in_flight = job.as_ref().map(Job::ticket);
        Ok(job)
    }

    /// The owner receives a device-loss/disconnect event even without a job ticket.
    pub fn device_lost(&mut self) -> Result<(), HostError> {
        self.in_flight = None;
        self.engine.device_lost().map_err(HostError::Engine)?;
        self.ingress.fence().map_err(HostError::Input)?;
        Ok(())
    }
    pub fn complete_job(
        &mut self,
        ticket: Ticket,
        result: Result<Candidate<T>, EngineError>,
    ) -> Result<Complete, HostError> {
        if self.in_flight != Some(ticket) {
            return Ok(Complete::Stale);
        }
        self.in_flight = None;
        if matches!(result, Err(EngineError::DeviceLost)) {
            self.device_lost()?;
            return Ok(Complete::Failed(EngineError::DeviceLost));
        }
        Ok(self.engine.complete(ticket, result))
    }

    fn reject(&self, error: PanelError) -> PanelReply {
        PanelReply::Rejected {
            error,
            state: self.state(),
        }
    }

    fn apply(&mut self, request: &PanelRequest) -> Result<(), PanelError> {
        match request.action {
            PanelAction::Inspect => Ok(()),
            PanelAction::SetBrushSize {
                expected_config_revision,
                diameter,
            } => {
                if expected_config_revision != self.config_revision {
                    return Err(PanelError::RevisionConflict);
                }
                if !(1..=512).contains(&diameter) {
                    return Err(PanelError::Rejected);
                }
                if self.brush.diameter != diameter {
                    let rev = self
                        .config_revision
                        .checked_add(1)
                        .ok_or(PanelError::Budget)?;
                    self.brush.diameter = diameter;
                    self.config_revision = rev;
                }
                Ok(())
            }
            PanelAction::Undo {
                expected_doc_revision,
            }
            | PanelAction::Redo {
                expected_doc_revision,
            } => {
                if expected_doc_revision != self.engine.snapshot().revision() {
                    return Err(PanelError::RevisionConflict);
                }
                if self.ingress.active() || self.engine.queue_len() != 0 {
                    return Err(PanelError::Busy);
                }
                let result = if matches!(request.action, PanelAction::Undo { .. }) {
                    self.engine.undo()
                } else {
                    self.engine.redo()
                };
                result.map_err(|_| PanelError::Rejected)
            }
        }
    }

    pub fn panel(&mut self, request: PanelRequest) -> PanelReply {
        self.panel_gated(request, true)
    }
    pub fn panel_gated(&mut self, request: PanelRequest, accepting: bool) -> PanelReply {
        if self.panel_lease == 0 || request.panel_lease != self.panel_lease {
            return self.reject(PanelError::StalePanel);
        }
        if request.document != self.engine.snapshot().document() {
            return self.reject(PanelError::WrongDocument);
        }
        if let Some((previous, reply)) = self.replies.get(&request.request_id) {
            return if *previous == request {
                reply.clone()
            } else {
                self.reject(PanelError::RequestIdReused)
            };
        }
        // A long-lived panel can exceed the bounded replay window. Older
        // retired IDs can never execute again, even after their cache eviction.
        if request.request_id <= self.last_panel_request {
            return self.reject(PanelError::RequestIdReused);
        }
        self.last_panel_request = request.request_id;
        if self.replies.len() >= PANEL_REQUEST_LIMIT {
            self.replies.pop_first();
        }
        let result = if accepting {
            self.apply(&request)
        } else {
            Err(PanelError::Busy)
        };
        let reply = match result {
            Ok(()) => PanelReply::Accepted {
                state: self.state(),
            },
            Err(error) => self.reject(error),
        };
        self.replies
            .insert(request.request_id, (request, reply.clone()));
        reply
    }
}

impl HostSession<CpuTile> {
    /// Synchronous CPU reference convenience for tests and explicit fallback only.
    pub fn input(
        &mut self,
        generation: u64,
        event: NativeTabletEventV3,
        viewport: Viewport,
    ) -> Result<Option<Complete>, HostError> {
        if self.admit_input(generation, event, viewport)?.is_none() {
            return Ok(None);
        }
        let job = self
            .dispatch_next()?
            .ok_or(HostError::Engine(EngineError::Busy))?;
        let ticket = job.ticket();
        self.complete_job(ticket, rasterize_cpu(&job)).map(Some)
    }
}
