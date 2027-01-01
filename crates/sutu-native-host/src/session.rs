use crate::{
    Brush, HostState, Ingress, IngressError, PanelAction, PanelError, PanelReply, PanelRequest,
    Route, Viewport,
};
use std::collections::BTreeMap;
use sutu_input::types::{InputSourceV3, NativeTabletEventV3};
use sutu_native_engine::{rasterize_cpu, Complete, Engine, EngineError, Snapshot, Source};

const PANEL_REQUEST_LIMIT: usize = 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum HostError {
    Input(IngressError),
    Engine(EngineError),
    InvalidLease,
}

/// The host is the only owner of mutable engine and tool state. A panel
/// replacement changes its lease, not the document identity or history.
pub struct HostSession {
    engine: Engine,
    ingress: Ingress,
    brush: Brush,
    config_revision: u64,
    panel_lease: u64,
    replies: BTreeMap<u64, (PanelRequest, PanelReply)>,
    next_stroke: u64,
}

impl HostSession {
    pub fn new(engine: Engine, source: InputSourceV3) -> Self {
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
            next_stroke: 1,
        }
    }

    pub fn attach_panel(&mut self) -> Result<HostState, HostError> {
        self.panel_lease = self
            .panel_lease
            .checked_add(1)
            .ok_or(HostError::InvalidLease)?;
        self.replies.clear();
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
            drawing: self.ingress.active(),
        }
    }

    pub fn snapshot(&self) -> Snapshot {
        self.engine.snapshot()
    }

    pub fn generation(&self) -> u64 {
        self.ingress.generation()
    }

    pub fn fence(&mut self) -> Result<u64, HostError> {
        self.ingress.fence().map_err(HostError::Input)
    }

    /// Called by an input consumer after capture, never by the window message
    /// handler or the panel. The initial executor is the explicit CPU reference.
    pub fn input(
        &mut self,
        generation: u64,
        event: NativeTabletEventV3,
        viewport: Viewport,
    ) -> Result<Option<Complete>, HostError> {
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
        let job = self.engine.job(id).map_err(HostError::Engine)?;
        Ok(Some(
            self.engine.complete(job.ticket(), rasterize_cpu(&job)),
        ))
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
        if self.replies.len() >= PANEL_REQUEST_LIMIT {
            return self.reject(PanelError::Budget);
        }
        let reply = match self.apply(&request) {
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
