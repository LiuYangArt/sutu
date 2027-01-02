//! The native window owns one document and input stream. The worker owns GPU
//! resources and no document mutation. Call on GPU wake, raw batch or layout event.
use crate::live_display::{LiveDisplay, SubmittedFrame};
use crate::{
    windows_capture::{NativeBrushMode, NativePaintMode, PointerBatch, PointerOwner},
    CanvasGeometry, Durability, DurabilityStatus, HostSession, HostState, PanelReply, PanelRequest,
};
#[cfg(feature = "gpu-recovery")]
use sutu_input::types::NativeTabletEventV3;
use sutu_native_engine::{Complete, Engine, EngineError, Snapshot};
use sutu_native_gpu::{GpuTile, GpuWorker};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

pub struct LiveCanvas {
    session: HostSession<GpuTile>,
    input: PointerOwner,
    geometry: CanvasGeometry,
    display: LiveDisplay,
    pick: crate::live_pick::LivePick,
    durability: Durability,
    edit_failure: Option<String>,
}
impl LiveCanvas {
    pub fn new(engine: Engine<GpuTile>, geometry: CanvasGeometry) -> Self {
        Self::with_mode(engine, geometry, false, NativePaintMode::default())
    }
    pub fn from_opened(engine: Engine<GpuTile>, geometry: CanvasGeometry) -> Self {
        Self::with_mode(engine, geometry, true, NativePaintMode::default())
    }
    pub(crate) fn with_mode(
        engine: Engine<GpuTile>,
        geometry: CanvasGeometry,
        opened: bool,
        mode: NativePaintMode,
    ) -> Self {
        let root = engine.snapshot();
        let mut session = match mode.brush {
            NativeBrushMode::Reference => HostSession::new(engine, mode.input.source()),
            brush => {
                use sutu_native_engine::brush::{
                    BrushRecipe, DabRecoveryMode, PressureLut, RoundBrushSettings,
                };
                let recipe =
                    BrushRecipe::round_v1(RoundBrushSettings::default(), PressureLut::linear())
                        .expect("valid default round brush")
                        // Issue #214's historical renderer compensation is only
                        // retained as a comparison oracle, not a production policy.
                        .with_dab_recovery(DabRecoveryMode::NoCompensation)
                        .with_static_tip(match brush {
                            NativeBrushMode::StaticTip(tip) => Some(tip),
                            _ => None,
                        });
                HostSession::new_round(engine, mode.input.source(), recipe)
            }
        };
        session
            .set_smoothing_geometry(geometry.placement().logical_zoom)
            .expect("valid initial canvas geometry");
        session.enable_exact_transform_bounds();
        Self {
            input: PointerOwner::new(session.generation()),
            session,
            geometry,
            display: LiveDisplay::default(),
            pick: crate::live_pick::LivePick::default(),
            durability: if opened {
                Durability::opened(root.document(), root.revision())
            } else {
                Durability::new(root.document(), root.revision())
            },
            edit_failure: None,
        }
    }
    pub(crate) fn set_selection_wakeup(&mut self, wake: impl Fn() + Send + Sync + 'static) {
        self.session.set_selection_wakeup(wake);
    }
    pub fn state(&self) -> HostState {
        self.session.state()
    }
    pub fn snapshot(&self) -> Snapshot<GpuTile> {
        self.session.snapshot()
    }
    pub fn preview_key(&self) -> Option<sutu_native_engine::PreviewKey> {
        self.session.preview_key()
    }
    pub fn cursor_leave(&mut self, worker: &GpuWorker) -> Result<()> {
        self.session.clear_cursor();
        self.refresh(worker)
    }
    pub fn can_navigate(&self) -> bool {
        let s = self.session.state();
        !s.drawing || (s.transform.is_some() && !self.session.capture_held())
    }
    pub fn transform_active(&self) -> bool {
        self.session.transform_active()
    }
    pub fn set_transform_shift(&mut self, held: bool) {
        self.session.set_transform_shift(held);
    }
    pub fn display_idle(&self) -> bool {
        self.display.idle()
    }
    pub fn geometry(&self) -> CanvasGeometry {
        self.geometry
    }
    pub fn durability(&self) -> DurabilityStatus {
        self.durability.status()
    }
    pub fn submitted(&self) -> Option<SubmittedFrame> {
        self.display.submitted
    }
    pub fn begin_recovery(&mut self, id: u64, revision: u64) -> Result<crate::RecoveryToken> {
        Ok(self.durability.begin_recovery(id, revision)?)
    }
    pub fn recovery_done(
        &mut self,
        token: crate::RecoveryToken,
        durable: Option<(u64, u64)>,
    ) -> Result<()> {
        Ok(self.durability.recovery_done(token, durable)?)
    }
    pub fn begin_save_as(&mut self, id: u64, revision: u64) -> Result<crate::SaveToken> {
        Ok(self.durability.begin_save_as(id, revision)?)
    }
    pub fn save_done(
        &mut self,
        token: crate::SaveToken,
        written: Option<(u64, u64, u64)>,
    ) -> Result<()> {
        Ok(self.durability.save_done(token, written)?)
    }
    pub fn edit_failure(&self) -> Option<&str> {
        self.edit_failure.as_deref()
    }
    pub fn acknowledge_edit_failure(&mut self) {
        self.edit_failure = None;
    }
    pub fn pick_modifier(&self) -> bool {
        self.session.pick_modifier()
    }
    pub fn supports_temporary_pick(&self) -> bool {
        self.session.supports_temporary_pick()
    }
    pub fn set_pick_modifier(&mut self, held: bool) {
        self.session.set_pick_modifier(held);
    }
    // Only a WinTab idle Alt edge can use this specialized fence. A focus,
    // resize, capture loss or close still invalidates every pending pick.
    pub fn fence_pick_modifier(
        &mut self,
        worker: &GpuWorker,
        epoch: u64,
        held: bool,
    ) -> Result<()> {
        let terminal = if !held {
            self.session.terminal_pick()
        } else {
            None
        };
        self.input
            .fence_to(&mut self.session, epoch)
            .map_err(|e| format!("{e:?}"))?;
        if let Some((old, queued)) = terminal {
            let new = self.session.resume_terminal_pick(old, queued);
            self.pick.rebind_terminal(old, new);
        }
        self.session.set_pick_modifier(held);
        self.refresh(worker)
    }
    pub fn gradient_tool_active(&self) -> bool {
        self.session.gradient_tool_active()
    }
    pub fn set_gradient_snap(&mut self, held: bool) {
        self.session.set_gradient_snap(held);
    }
    pub fn set_pan_modifier(&mut self, held: bool) {
        self.session.set_pan_modifier(held);
    }
    pub fn pan_modifier(&self) -> bool {
        self.session.pan_modifier()
    }
    pub fn capture_held(&self) -> bool {
        self.session.capture_held()
    }
    pub fn pan_active(&self) -> bool {
        self.session.pan_active()
    }
    pub fn move_tool_active(&self) -> bool {
        self.session.move_tool_active()
    }
    pub fn set_move_control(&mut self, held: bool) {
        self.session.set_move_control(held);
    }
    pub fn selection_tool_active(&self) -> bool {
        self.session.selection_tool_active()
    }
    pub fn set_selection_modifiers(&mut self, shift: bool, control: bool) {
        self.session.set_selection_modifiers(shift, control);
    }
    pub fn selection_drag_active(&self) -> bool {
        self.session.selection_drag_active()
    }
    fn reconcile_immediate_commits(&mut self) -> Result<()> {
        let committed = self.session.snapshot().revision();
        while self.durability.status().committed < committed {
            self.durability
                .committed(self.durability.status().committed + 1)?;
        }
        Ok(())
    }
    pub fn warning(&self) -> Option<&str> {
        self.edit_failure
            .as_deref()
            .or(self.display.warning.as_deref())
            .or(self.pick.warning.as_deref())
            .or(self.session.move_warning())
    }
    pub fn attach_panel(&mut self) -> Result<HostState> {
        self.session
            .attach_panel()
            .map_err(|e| format!("{e:?}").into())
    }
    pub fn reject_panel_while_closed(&mut self, request: PanelRequest) -> PanelReply {
        self.session.panel_gated(request, false)
    }
    pub fn local_command(
        &mut self,
        worker: &GpuWorker,
        command: crate::CanvasCommand,
    ) -> Result<Option<crate::PanelError>> {
        let rejection = self.session.local_command(command).err();
        self.reconcile_immediate_commits()?;
        self.refresh(worker)?;
        Ok(rejection)
    }

    pub fn panel(&mut self, worker: &GpuWorker, request: PanelRequest) -> Result<PanelReply> {
        let reply = self.session.panel(request);
        self.reconcile_immediate_commits()?;
        self.refresh(worker)?;
        Ok(reply)
    }
    #[cfg(feature = "gpu-brush-assets")]
    pub fn take_requested_brush_tip(&mut self) -> Option<crate::BrushTipTicket> {
        self.session.take_requested_brush_tip()
    }

    #[cfg(feature = "gpu-brush-assets")]
    pub fn begin_brush_tip_change(
        &self,
        expected_config: u64,
    ) -> std::result::Result<crate::BrushTipTicket, crate::PanelError> {
        self.session.begin_brush_tip_change(expected_config)
    }

    #[cfg(all(feature = "gpu-brush-assets", feature = "gpu-psd-copy"))]
    pub(crate) fn renew_modal_tip_ticket(
        &self,
        old: crate::BrushTipTicket,
    ) -> std::result::Result<crate::BrushTipTicket, crate::PanelError> {
        self.session.renew_modal_tip_ticket(old)
    }

    #[cfg(feature = "gpu-brush-assets")]
    pub fn apply_brush_tip_change(
        &mut self,
        worker: &GpuWorker,
        ticket: crate::BrushTipTicket,
        tip: Option<sutu_native_engine::brush::StaticTip>,
    ) -> Result<Option<crate::PanelError>> {
        let rejected = self.session.apply_brush_tip_change(ticket, tip).err();
        self.refresh(worker)?;
        Ok(rejected)
    }

    pub fn set_pixel_selection(
        &mut self,
        worker: &GpuWorker,
        expected_revision: u64,
        shape: sutu_native_engine::PixelSelection,
    ) -> Result<bool> {
        let changed = self
            .session
            .set_pixel_selection(expected_revision, shape)
            .map_err(|e| format!("{e:?}"))?;
        if changed {
            self.durability
                .committed(self.session.snapshot().revision())?;
            self.refresh(worker)?;
        }
        Ok(changed)
    }
    pub fn delete_selection(
        &mut self,
        worker: &GpuWorker,
        expected_revision: u64,
        layer: sutu_native_engine::LayerId,
        selection_revision: u64,
    ) -> Result<Option<u64>> {
        let id = self
            .session
            .admit_delete_selection(expected_revision, layer, selection_revision)
            .map_err(|e| format!("{e:?}"))?;
        if id.is_some() {
            self.refresh(worker)?;
        }
        Ok(id)
    }
    /// Submit a frozen document-space hard clear through the existing owner.
    /// The future selection UI must supply its validated rect, layer and root.
    pub fn clear_rect(
        &mut self,
        worker: &GpuWorker,
        expected_revision: u64,
        layer: sutu_native_engine::LayerId,
        rect: sutu_native_engine::PixelRect,
    ) -> Result<u64> {
        let id = self
            .session
            .admit_clear_rect(expected_revision, layer, rect)
            .map_err(|e| format!("{e:?}"))?;
        self.refresh(worker)?;
        Ok(id)
    }
    pub fn accept(&mut self, worker: &GpuWorker, epoch: u64, batch: PointerBatch) -> Result<usize> {
        let outcome = self
            .input
            .accept_canvas(&mut self.session, epoch, batch, &mut self.geometry);
        self.reconcile_immediate_commits()?;
        let n = outcome?;
        self.refresh(worker)?;
        Ok(n)
    }
    #[cfg(feature = "gpu-recovery")]
    pub(crate) fn accept_wintab(
        &mut self,
        worker: &GpuWorker,
        epoch: u64,
        events: Vec<NativeTabletEventV3>,
    ) -> Result<usize> {
        let outcome =
            self.input
                .accept_wintab(&mut self.session, epoch, events, &mut self.geometry);
        self.reconcile_immediate_commits()?;
        let n = outcome?;
        self.refresh(worker)?;
        Ok(n)
    }
    pub fn cancel_modal_tools(&mut self, worker: &GpuWorker) -> Result<bool> {
        let cancelled = self
            .session
            .cancel_curves()
            .map_err(|e| format!("curves cancellation: {e:?}"))?;
        let cancelled = self
            .session
            .cancel_pressure()
            .map_err(|e| format!("pressure curve cancellation: {e:?}"))?
            || cancelled;
        let cancelled = self
            .session
            .cancel_transform()
            .map_err(|e| format!("transform cancellation: {e:?}"))?
            || cancelled;
        let cancelled = self
            .session
            .cancel_selection_feather()
            .map_err(|e| format!("selection feather cancellation: {e:?}"))?
            || cancelled;
        if cancelled {
            self.refresh(worker)?;
        }
        Ok(cancelled)
    }
    // A detached controls window is not the canvas gesture owner. Only
    // retire panel-owned modals; a Move may finish before or after reconnect.
    pub(crate) fn retire_panel_tools(&mut self, worker: &GpuWorker) -> Result<()> {
        if self.session.canvas_move_owned() {
            return self.refresh(worker);
        }
        self.cancel_modal_tools(worker).map(|_| ())
    }
    #[cfg(feature = "gpu-recovery")]
    pub(crate) fn settle_modal_tools_for_close(&mut self, worker: &GpuWorker) -> Result<()> {
        if self.session.released_layer_move() {
            return self.refresh(worker);
        }
        if self.session.idle_floating_move() {
            if let Err(error) = self.session.apply_current_transform() {
                self.edit_failure = Some(format!("Floating Move did not publish: {error:?}"));
                self.session
                    .cancel_transform()
                    .map_err(|e| format!("{e:?}"))?;
            }
            return self.refresh(worker);
        }
        self.cancel_modal_tools(worker).map(|_| ())
    }
    #[cfg(feature = "gpu-psd-copy")]
    pub(crate) fn idle_floating_move(&self) -> bool {
        self.session.idle_floating_move()
    }
    pub fn apply_transform(&mut self, worker: &GpuWorker) -> Result<Option<crate::PanelError>> {
        let result = self.session.apply_current_transform();
        self.refresh(worker)?;
        Ok(result.err())
    }
    pub fn fence(&mut self, worker: &GpuWorker, epoch: u64) -> Result<()> {
        self.input
            .fence_to(&mut self.session, epoch)
            .map_err(|e| format!("{e:?}"))?;
        self.refresh(worker)
    }
    pub fn geometry_changed(
        &mut self,
        worker: &GpuWorker,
        epoch: u64,
        geometry: CanvasGeometry,
    ) -> Result<()> {
        if self.geometry != geometry {
            if geometry.revision() <= self.geometry.revision() {
                return Err("non-monotonic canvas geometry".into());
            }
            self.geometry = geometry;
            self.input
                .fence_to(&mut self.session, epoch)
                .map_err(|e| format!("{e:?}"))?;
            self.session
                .set_smoothing_geometry(geometry.placement().logical_zoom)?;
        }
        self.refresh(worker)
    }
    pub fn redraw(&mut self, worker: &GpuWorker) -> Result<()> {
        self.display.align(&self.session, self.geometry, worker)?;
        self.display.redraw(&self.session);
        self.refresh(worker)
    }
    pub fn refresh(&mut self, worker: &GpuWorker) -> Result<()> {
        if self
            .session
            .poll_selection_feather()
            .map_err(|e| format!("{e:?}"))?
        {
            self.reconcile_immediate_commits()?;
        }
        // Fine edit always takes priority. The owner can still admit more input.
        if let Some(job) = self.session.dispatch_next().map_err(|e| format!("{e:?}"))? {
            let ticket = job.ticket();
            if let Err(error) = worker.dispatch(job) {
                let _ = self
                    .session
                    .complete_job(ticket, Err(error))
                    .map_err(|e| format!("{e:?}"))?;
                return Err(error.into());
            }
        }
        if let Some(id) = self.session.pending_transform_bounds() {
            if !worker.alpha_bounds_pending() {
                match worker.dispatch_alpha_bounds(sutu_native_gpu::AlphaBoundsRequest {
                    id,
                    root: self.session.snapshot(),
                }) {
                    Ok(()) | Err(EngineError::Busy) => {}
                    Err(error) => return Err(error.into()),
                }
            }
        }
        self.display.refresh(&self.session, self.geometry, worker)?;
        self.pick
            .refresh(&mut self.session, self.geometry.revision(), worker)
    }
    /// Multiple completions may be ready on a wake, and a later wake may be
    /// empty; all accepted document commits remain sequenced by the owner.
    pub fn gpu_wake(&mut self, worker: &GpuWorker) -> Result<()> {
        if let Some(edit) = worker.poll()? {
            match self
                .session
                .complete_job(edit.ticket, edit.result)
                .map_err(|e| format!("{e:?}"))?
            {
                Complete::Published(revision) => {
                    self.durability.committed(revision)?;
                    crate::input_diagnostics::commit(edit.ticket, revision);
                    // Floating Move Undo may reverse that publication in
                    // the same wake. Keep durability ordered through both.
                    self.reconcile_immediate_commits()?;
                }
                Complete::NoChange(_) | Complete::Stale | Complete::Recompute => {
                    crate::input_diagnostics::edit_outcome(edit.ticket, "no publication");
                }
                Complete::Failed(EngineError::DeviceLost) => {
                    return Err(EngineError::DeviceLost.into())
                }
                Complete::Failed(error) => {
                    let stats = worker.residency_stats();
                    eprintln!("Native edit rejected: ticket={:?} error={error:?} resident={}/{} driver_available={:?}",
                        edit.ticket, stats.live_tiles, stats.capacity_tiles, stats.driver_remaining_tiles);
                    self.edit_failure = Some(format!("Raster edit did not publish: {error:?}"))
                }
            }
        }
        if let Some(bounds) = worker.poll_alpha_bounds()? {
            if matches!(bounds.result, Err(EngineError::DeviceLost)) {
                return Err(EngineError::DeviceLost.into());
            }
            let root = self.session.snapshot();
            let current = (root.document(), root.revision(), root.layer_id())
                == (bounds.document, bounds.revision, bounds.layer);
            if current {
                if let Err(error) = self
                    .session
                    .complete_transform_bounds(bounds.id, bounds.result)
                {
                    self.edit_failure = Some(format!(
                        "Layer transform unavailable: {error:?} (empty layer or transform budget)"
                    ));
                }
            }
        }
        self.display.align(&self.session, self.geometry, worker)?;
        if let Some(preview) = worker.poll_preview()? {
            self.display.preview_done(&self.session, preview)?;
        }
        if let Some(frame) = worker.poll_frame()? {
            self.display.frame_done(frame)?;
        }
        self.pick
            .poll(&mut self.session, self.geometry.revision(), worker)?;
        self.refresh(worker)
    }
}
