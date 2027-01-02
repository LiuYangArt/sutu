//! Exercise the same reusable canvas owner intended for a real window, not a
//! per-frame scripted GPU state machine. Hidden HWND and synthetic raw samples.
use super::{batch, fixture, lifetime::run_hidden_with_pump, placement, Context, Event, Result};
use crate::{
    windows_capture::PointerOwner, CanvasGeometry, HostSession, LiveCanvas, PanelAction,
    PanelReply, PanelRequest,
};
use std::sync::{atomic::Ordering, mpsc::Receiver};
use sutu_input::types::InputSourceV3;
use sutu_native_engine::{rasterize_cpu, CanvasSize, Complete, Engine, Limits};
use sutu_native_gpu::{GpuTile, GpuWorker};
use windows::Win32::{Foundation::HWND, UI::WindowsAndMessaging::*};
#[path = "check_bounds.rs"]
mod check_bounds;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Phase {
    FirstHeld,
    SecondHeld,
    Commit,
    Resize,
    Undo,
    Redo,
    Clear,
    SelectionDraft,
    SelectionCommit,
    Deselect,
    SelectionUndo,
    SelectionRedo,
    TransformGuide,
    TransformPreview,
    TransformCommit,
}
struct Reference {
    cpu: HostSession,
    input: PointerOwner,
    admitted: usize,
}
impl Reference {
    fn new() -> Self {
        let cpu = HostSession::new(
            Engine::new(7, CanvasSize::new(520, 260).unwrap(), Limits::default()),
            InputSourceV3::PointerEvent,
        );
        Self {
            input: PointerOwner::new(cpu.generation()),
            cpu,
            admitted: 0,
        }
    }
    fn admit(
        &mut self,
        live: &mut LiveCanvas,
        worker: &GpuWorker,
        epoch: u64,
        range: std::ops::Range<usize>,
    ) -> Result<()> {
        let geometry = live.geometry();
        let origin = geometry.placement().screen_origin;
        for (message, mut points) in fixture().into_iter().skip(range.start).take(range.len()) {
            for p in &mut points {
                p.screen_x += origin[0] as i32;
                p.screen_y += origin[1] as i32;
                p.raw_screen_x += origin[0] as i32;
                p.raw_screen_y += origin[1] as i32;
            }
            let a = live.accept(worker, epoch, batch(message, points.clone()))?;
            let b = self
                .input
                .accept(
                    &mut self.cpu,
                    epoch,
                    batch(message, points),
                    geometry.input_viewport(),
                )
                .map_err(|e| format!("{e:?}"))?;
            if a != b {
                return Err("live owner reference input mismatch".into());
            }
            self.admitted += a;
            if let Some(job) = self.cpu.dispatch_next().map_err(|e| format!("{e:?}"))? {
                if !matches!(
                    self.cpu
                        .complete_job(job.ticket(), rasterize_cpu(&job))
                        .map_err(|e| format!("{e:?}"))?,
                    Complete::Published(_)
                ) {
                    return Err("reference edit failed".into());
                }
            }
        }
        Ok(())
    }
    fn fence(&mut self, epoch: u64) -> Result<()> {
        self.input
            .fence_to(&mut self.cpu, epoch)
            .map_err(|e| format!("{e:?}"))?;
        Ok(())
    }
    fn compare(&self, live: &LiveCanvas, worker: &GpuWorker) -> Result<Vec<u8>> {
        let actual = worker.readback_for_validation(live.snapshot())?;
        let expected = self.cpu.snapshot().rgba8(520 * 260 * 4)?;
        if actual != expected {
            return Err("live owner GPU/CPU pixels differ".into());
        }
        Ok(actual)
    }
}
fn panel_pair(
    live: &mut LiveCanvas,
    reference: &mut Reference,
    worker: &GpuWorker,
    id: u64,
    action: PanelAction,
) -> Result<()> {
    let gpu_lease = live.attach_panel()?.panel_lease;
    let cpu_lease = reference
        .cpu
        .attach_panel()
        .map_err(|e| format!("{e:?}"))?
        .panel_lease;
    let a = live.panel(
        worker,
        PanelRequest {
            document: 7,
            panel_lease: gpu_lease,
            request_id: id,
            action: action.clone(),
        },
    )?;
    let b = reference.cpu.panel(PanelRequest {
        document: 7,
        panel_lease: cpu_lease,
        request_id: id,
        action,
    });
    if !matches!(a, PanelReply::Accepted { .. }) || !matches!(b, PanelReply::Accepted { .. }) {
        return Err("panel command rejected".into());
    }
    Ok(())
}
#[cfg(feature = "gpu-recovery")]
struct RecoveryScratch(std::path::PathBuf);
#[cfg(feature = "gpu-recovery")]
impl Drop for RecoveryScratch {
    fn drop(&mut self) {
        for name in [
            "live.sqlite",
            "live.sqlite-wal",
            "live.sqlite-shm",
            "live.sqlite-journal",
            "copy.psd",
        ] {
            let _ = std::fs::remove_file(self.0.join(name));
        }
        let _ = std::fs::remove_dir(&self.0);
    }
}

#[cfg(feature = "gpu-psd-copy")]
mod psd;
#[cfg(feature = "gpu-psd-copy")]
use psd::PsdHarness;
#[cfg(feature = "gpu-recovery")]
struct RecoveryHarness {
    recovery: crate::LiveRecovery,
    #[cfg(feature = "gpu-psd-copy")]
    psd: Option<PsdHarness>,
    scratch: RecoveryScratch,
}
#[cfg(feature = "gpu-recovery")]
impl RecoveryHarness {
    fn create(hwnd: HWND, copy_enabled: bool) -> Result<Self> {
        use std::time::{SystemTime, UNIX_EPOCH};
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        let now = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
        let dir = std::env::temp_dir().join(format!(
            "sutu-live-recovery-proof-{}-{now}",
            std::process::id()
        ));
        std::fs::create_dir(&dir)?;
        let scratch = RecoveryScratch(dir);
        let hwnd_value = hwnd.0;
        let recovery = crate::LiveRecovery::create(
            scratch.0.join("live.sqlite"),
            sutu_native_storage::recovery::RecoveryBudget::default(),
            move || {
                unsafe {
                    PostMessageW(
                        HWND(hwnd_value),
                        super::GPU_WAKE_MESSAGE,
                        WPARAM(0),
                        LPARAM(0),
                    )
                }
                .is_ok()
            },
        )?;
        #[cfg(feature = "gpu-psd-copy")]
        let psd = if copy_enabled {
            Some(PsdHarness::create(hwnd, scratch.0.join("copy.psd"))?)
        } else {
            None
        };
        #[cfg(not(feature = "gpu-psd-copy"))]
        let _ = copy_enabled;
        Ok(Self {
            recovery,
            #[cfg(feature = "gpu-psd-copy")]
            psd,
            scratch,
        })
    }
    fn verify(mut self, live: &LiveCanvas) -> Result<()> {
        use std::time::{Duration, Instant};
        use sutu_native_storage::recovery::{read_recovery, RecoveryBudget, TileEncoding};
        let state = live.durability();
        if state.committed != 4 || state.recoverable != Some(4) || state.saved.is_some() {
            return Err("incorrect live owner recovery indicators".into());
        }
        #[cfg(feature = "gpu-psd-copy")]
        if let Some(psd) = self.psd.take() {
            psd.verify(live)?;
        }
        self.recovery.begin_shutdown();
        let deadline = Instant::now() + Duration::from_secs(5);
        while !self.recovery.is_finished() {
            if Instant::now() > deadline {
                return Err("recovery shutdown timeout".into());
            }
            std::thread::sleep(Duration::from_millis(1));
        }
        let image = read_recovery(
            &self.scratch.0.join("live.sqlite"),
            RecoveryBudget::default(),
        )?
        .ok_or("missing durable image")?;
        if image.head.document != 7
            || image.head.revision != 4
            || image.head.encoding != TileEncoding::GpuRgba16fPremultiplied
            || image.tiles.is_empty()
        {
            return Err("incorrect restored live owner image".into());
        }
        let bytes = image.tiles.values().map(Vec::len).sum::<usize>();
        println!("PASS live owner durable recovery: committed=4 recoverable=4 saved=None raw_bytes={bytes} tiles={}", image.tiles.len());
        Ok(())
    }
}

fn pump(
    hwnd: HWND,
    ctx: &Context,
    rx: &Receiver<Event>,
    worker: &mut GpuWorker,
    recovery_enabled: bool,
    copy_enabled: bool,
) -> Result<()> {
    #[cfg(feature = "gpu-recovery")]
    let mut recovery = None::<RecoveryHarness>;
    #[cfg(not(feature = "gpu-recovery"))]
    let _ = (recovery_enabled, copy_enabled);
    let mut live = None::<LiveCanvas>;
    let mut reference = Reference::new();
    let mut phase = Phase::FirstHeld;
    let mut held_a = false;
    let mut held_b = false;
    loop {
        let mut msg = MSG::default();
        if unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 <= 0 {
            return Err("live owner probe message loop stopped".into());
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if ctx.overflow.load(Ordering::Acquire) {
            return Err("live owner event overflow".into());
        }
        while let Ok(event) = rx.try_recv() {
            match event {
                Event::GpuWake => {
                    if live.is_none() {
                        if worker.poll_ready()?.is_none() {
                            return Err("live owner startup wake missing".into());
                        }
                        let geom = CanvasGeometry::new(1, placement(hwnd, [0.; 2], 1.)?)
                            .map_err(|e| format!("{e:?}"))?;
                        let mut owner = LiveCanvas::new(
                            Engine::<GpuTile>::new_with_tiles(
                                7,
                                CanvasSize::new(520, 260)?,
                                Limits::default(),
                            ),
                            geom,
                        );
                        if ctx.epoch.get() != 0 {
                            owner.fence(worker, ctx.epoch.get())?;
                            reference.fence(ctx.epoch.get())?;
                        }
                        reference.admit(&mut owner, worker, ctx.epoch.get(), 0..2)?;
                        live = Some(owner);
                        #[cfg(feature = "gpu-recovery")]
                        if recovery_enabled {
                            recovery = Some(RecoveryHarness::create(hwnd, copy_enabled)?);
                        }
                    } else if let Some(owner) = live.as_mut() {
                        owner.gpu_wake(worker)?;
                        #[cfg(feature = "gpu-recovery")]
                        if let Some(harness) = recovery.as_mut() {
                            #[cfg(feature = "gpu-psd-copy")]
                            if let Some(psd) = harness.psd.as_mut() {
                                psd.poll(owner, worker)?;
                            }
                            harness.recovery.poll(owner, worker)?;
                            #[cfg(feature = "gpu-psd-copy")]
                            if let Some(psd) = harness.psd.as_mut() {
                                psd.refresh(owner, worker)?;
                            }
                            harness.recovery.refresh(owner, worker)?;
                            if let Some(warning) = harness.recovery.warning() {
                                return Err(format!("live recovery: {warning}").into());
                            }
                        }
                        if let Some(frame) = owner.submitted() {
                            let current = owner.preview_key();
                            let state = owner.state();
                            match phase {
                                Phase::FirstHeld
                                    if frame.preview.is_some()
                                        && frame.preview == current
                                        && state.doc_revision == 0
                                        && state.undo == 0 =>
                                {
                                    held_a = true;
                                    reference.admit(owner, worker, ctx.epoch.get(), 2..5)?;
                                    phase = Phase::SecondHeld;
                                }
                                Phase::SecondHeld
                                    if frame.preview.is_some()
                                        && frame.preview == current
                                        && state.doc_revision == 1
                                        && state.undo == 1 =>
                                {
                                    held_b = true;
                                    #[cfg(feature = "gpu-psd-copy")]
                                    if let Some(psd) =
                                        recovery.as_mut().and_then(|h| h.psd.as_mut())
                                    {
                                        psd.start_first(owner, &reference, worker)?;
                                    }
                                    reference.admit(owner, worker, ctx.epoch.get(), 5..6)?;
                                    phase = Phase::Commit;
                                }
                                Phase::Commit
                                    if frame.preview.is_none()
                                        && frame.revision == 2
                                        && owner.display_idle() =>
                                {
                                    // The explicit diagnostic readback is intentionally exclusive.
                                    #[cfg(feature = "gpu-recovery")]
                                    if recovery.as_ref().is_some_and(|h| h.recovery.is_pending()) {
                                        continue;
                                    }
                                    #[cfg(feature = "gpu-psd-copy")]
                                    if recovery
                                        .as_ref()
                                        .and_then(|h| h.psd.as_ref())
                                        .is_some_and(|p| !p.finished())
                                    {
                                        continue;
                                    }
                                    reference.compare(owner, worker)?;
                                    unsafe {
                                        SetWindowPos(
                                            hwnd,
                                            HWND(0),
                                            0,
                                            0,
                                            320,
                                            200,
                                            SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                                        )?;
                                    }
                                    let geom = owner
                                        .geometry()
                                        .update(placement(hwnd, [240., 115.], 2.)?)
                                        .map_err(|e| format!("{e:?}"))?;
                                    let epoch = ctx.advance_epoch();
                                    reference.fence(epoch)?;
                                    owner.geometry_changed(worker, epoch, geom)?;
                                    phase = Phase::Resize;
                                }
                                Phase::Resize
                                    if frame.geometry == owner.geometry().revision()
                                        && frame.revision == 2
                                        && owner.display_idle() =>
                                {
                                    panel_pair(
                                        owner,
                                        &mut reference,
                                        worker,
                                        1,
                                        PanelAction::Undo {
                                            expected_doc_revision: 2,
                                        },
                                    )?;
                                    phase = Phase::Undo;
                                }
                                Phase::Undo
                                    if frame.revision == 3
                                        && frame.preview.is_none()
                                        && owner.display_idle() =>
                                {
                                    // The explicit diagnostic readback is intentionally exclusive.
                                    #[cfg(feature = "gpu-recovery")]
                                    if recovery.as_ref().is_some_and(|h| h.recovery.is_pending()) {
                                        continue;
                                    }
                                    reference.compare(owner, worker)?;
                                    panel_pair(
                                        owner,
                                        &mut reference,
                                        worker,
                                        2,
                                        PanelAction::Redo {
                                            expected_doc_revision: 3,
                                        },
                                    )?;
                                    phase = Phase::Redo;
                                }
                                Phase::Redo
                                    if frame.revision == 4
                                        && frame.preview.is_none()
                                        && owner.display_idle() =>
                                {
                                    #[cfg(feature = "gpu-recovery")]
                                    if let Some(harness) = recovery.as_ref() {
                                        if harness.recovery.is_pending()
                                            || owner.durability().recoverable != Some(4)
                                        {
                                            continue;
                                        }
                                    }
                                    let actual = reference.compare(owner, worker)?;
                                    #[cfg(feature = "gpu-recovery")]
                                    if let Some(harness) = recovery.take() {
                                        harness.verify(owner)?;
                                    }
                                    if reference.admitted != 8
                                        || !held_a
                                        || !held_b
                                        || owner.state().undo != 2
                                        || owner.durability().committed != 4
                                        || owner.warning().is_some()
                                    {
                                        return Err(format!(
                                            "live owner unexpected state {:?}",
                                            owner.warning()
                                        )
                                        .into());
                                    }
                                    println!("PASS reusable LiveCanvas hidden owner: latest held A/B frames submitted=true edit/preview/frame coalescing=true layout_epoch={} undo_redo_revision=4 points={} exact_bytes={} synthetic_input=true physical_pen=false visible_present=false",frame.geometry,reference.admitted,actual.len());
                                    if recovery_enabled || copy_enabled {
                                        return Ok(());
                                    }
                                    let rect =
                                        sutu_native_engine::PixelRect::new([254, 0], [520, 260])?;
                                    let layer = owner.snapshot().layer_id();
                                    owner.clear_rect(worker, 4, layer, rect)?;
                                    reference
                                        .cpu
                                        .admit_clear_rect(4, layer, rect)
                                        .map_err(|e| format!("{e:?}"))?;
                                    let job = reference
                                        .cpu
                                        .dispatch_next()
                                        .map_err(|e| format!("{e:?}"))?
                                        .ok_or("CPU clear job absent")?;
                                    if reference
                                        .cpu
                                        .complete_job(job.ticket(), rasterize_cpu(&job))
                                        .map_err(|e| format!("{e:?}"))?
                                        != Complete::Published(5)
                                    {
                                        return Err("CPU clear failed".into());
                                    }
                                    phase = Phase::Clear;
                                }
                                Phase::Clear
                                    if frame.revision == 5
                                        && frame.preview.is_none()
                                        && owner.display_idle() =>
                                {
                                    let bytes = reference.compare(owner, worker)?;
                                    if owner.state().undo != 3
                                        || owner.durability().committed != 5
                                        || owner.warning().is_some()
                                    {
                                        return Err(
                                            "clear owner history or display mismatch".into()
                                        );
                                    }
                                    println!("PASS actual hidden LiveCanvas rectangle clear: exact CPU/GPU {} bytes, submitted rev5, undo3, no paint preview, synthetic input only",bytes.len());
                                    if owner
                                        .local_command(worker, crate::CanvasCommand::Rectangle)?
                                        .is_some()
                                    {
                                        return Err("native rectangle command rejected".into());
                                    }
                                    reference
                                        .cpu
                                        .local_command(crate::CanvasCommand::Rectangle)
                                        .map_err(|e| format!("{e:?}"))?;
                                    let epoch = ctx.advance_epoch();
                                    owner.fence(worker, epoch)?;
                                    reference.fence(epoch)?;
                                    reference.admit(owner, worker, epoch, 3..5)?;
                                    phase = Phase::SelectionDraft;
                                }
                                Phase::SelectionDraft
                                    if frame.revision == 5
                                        && frame.preview.is_none()
                                        && frame.selection_overlay.is_some()
                                        && owner.display_idle() =>
                                {
                                    if !owner.selection_drag_active()
                                        || frame.selection_overlay
                                            != reference.cpu.selection_overlay()
                                        || owner.state().undo != 3
                                        || owner.durability().committed != 5
                                    {
                                        return Err("selection draft mutated document or did not submit overlay".into());
                                    }
                                    reference.admit(owner, worker, ctx.epoch.get(), 5..6)?;
                                    phase = Phase::SelectionCommit;
                                }
                                Phase::SelectionCommit
                                    if frame.revision == 6
                                        && frame.preview.is_none()
                                        && frame.selection_overlay.is_some()
                                        && owner.display_idle() =>
                                {
                                    let bytes = reference.compare(owner, worker)?;
                                    if owner.selection_drag_active()
                                        || frame.selection_overlay
                                            != reference.cpu.selection_overlay()
                                        || owner.state().undo != 4
                                        || owner.durability().committed != 6
                                    {
                                        return Err("selection commit inconsistent".into());
                                    }
                                    println!("PASS hidden LiveCanvas selection draft->commit: rect={:?} actual overlay submitted, no raster edit, exact document bytes={}, committed=6", frame.selection_overlay, bytes.len());
                                    if owner
                                        .local_command(worker, crate::CanvasCommand::Deselect)?
                                        .is_some()
                                    {
                                        return Err("native deselect command rejected".into());
                                    }
                                    reference
                                        .cpu
                                        .local_command(crate::CanvasCommand::Deselect)
                                        .map_err(|e| format!("{e:?}"))?;
                                    phase = Phase::Deselect;
                                }
                                Phase::Deselect
                                    if frame.revision == 7
                                        && frame.preview.is_none()
                                        && frame.selection_overlay.is_none()
                                        && owner.display_idle() =>
                                {
                                    let bytes = reference.compare(owner, worker)?;
                                    if owner.state().has_pixel_selection
                                        || owner.state().undo != 5
                                        || owner.durability().committed != 7
                                        || owner.warning().is_some()
                                    {
                                        return Err(
                                            "deselect owner history or display mismatch".into()
                                        );
                                    }
                                    println!("PASS hidden LiveCanvas deselect: outline removed, exact document bytes={}, rev7, synthetic input only, physical_pen=false visible_present=false",bytes.len());
                                    if owner
                                        .local_command(
                                            worker,
                                            crate::CanvasCommand::ClearSelection,
                                        )?
                                        .is_some()
                                        || owner.state().doc_revision != 7
                                    {
                                        return Err("unselected clear is destructive".into());
                                    }
                                    if owner
                                        .local_command(worker, crate::CanvasCommand::Undo)?
                                        .is_some()
                                    {
                                        return Err("native undo command rejected".into());
                                    }
                                    reference
                                        .cpu
                                        .local_command(crate::CanvasCommand::Undo)
                                        .map_err(|e| format!("{e:?}"))?;
                                    phase = Phase::SelectionUndo;
                                }
                                Phase::SelectionUndo
                                    if frame.revision == 8
                                        && frame.selection_overlay.is_some()
                                        && frame.preview.is_none()
                                        && owner.display_idle() =>
                                {
                                    let bytes = reference.compare(owner, worker)?;
                                    if owner.durability().committed != 8
                                        || owner.state().undo != 4
                                        || owner.state().redo != 1
                                        || frame.selection_overlay
                                            != reference.cpu.selection_overlay()
                                    {
                                        return Err(
                                            "native undo command overlay/history mismatch".into()
                                        );
                                    }
                                    if owner
                                        .local_command(worker, crate::CanvasCommand::Redo)?
                                        .is_some()
                                    {
                                        return Err("native redo command rejected".into());
                                    }
                                    reference
                                        .cpu
                                        .local_command(crate::CanvasCommand::Redo)
                                        .map_err(|e| format!("{e:?}"))?;
                                    phase = Phase::SelectionRedo;
                                    println!("PASS hidden owner local undo rev8 restores selection, exact document bytes={}",bytes.len());
                                }
                                Phase::SelectionRedo
                                    if frame.revision == 9
                                        && frame.selection_overlay.is_none()
                                        && frame.preview.is_none()
                                        && owner.display_idle() =>
                                {
                                    let bytes = reference.compare(owner, worker)?;
                                    if owner.durability().committed != 9
                                        || owner.state().undo != 5
                                        || owner.state().redo != 0
                                        || owner.state().has_pixel_selection
                                    {
                                        return Err("native redo command history mismatch".into());
                                    }
                                    if owner
                                        .local_command(worker, crate::CanvasCommand::Brush)?
                                        .is_some()
                                    {
                                        return Err("native brush command rejected".into());
                                    }
                                    if owner.state().tool != sutu_native_protocol::CanvasTool::Brush
                                        || owner.state().doc_revision != 9
                                    {
                                        return Err("native brush command changed document".into());
                                    }
                                    println!("PASS hidden owner local redo rev9 and brush tool, exact document bytes={}, no selection clear is no-op; synthetic command/input only",bytes.len());
                                    if owner
                                        .local_command(worker, crate::CanvasCommand::Transform)?
                                        .is_some()
                                    {
                                        return Err("transform begin rejected".into());
                                    }
                                    reference
                                        .cpu
                                        .local_command(crate::CanvasCommand::Transform)
                                        .map_err(|e| format!("{e:?}"))?;
                                    phase = Phase::TransformGuide;
                                }
                                Phase::TransformGuide
                                    if frame.revision == 9
                                        && frame.preview.is_none()
                                        && frame.transform_guide
                                        && owner.display_idle() =>
                                {
                                    let a = owner.state();
                                    let b = reference.cpu.state();
                                    let tx = a.transform.ok_or("missing GPU transform")?;
                                    let ty = b.transform.ok_or("missing CPU transform")?;
                                    check_bounds::exact(tx, &reference.cpu.snapshot())?;
                                    let settings = sutu_native_protocol::TransformSettings {
                                        dx: 28,
                                        dy: 20,
                                        ..Default::default()
                                    };
                                    let req=|s:&crate::HostState,t:sutu_native_protocol::TransformState|PanelRequest{document:s.document,panel_lease:s.panel_lease,request_id:100,action:PanelAction::UpdateTransform{session:t.session,expected_sequence:t.sequence,settings}};
                                    if !matches!(
                                        owner.panel(worker, req(&a, tx))?,
                                        PanelReply::Accepted { .. }
                                    ) || !matches!(
                                        reference.cpu.panel(req(&b, ty)),
                                        PanelReply::Accepted { .. }
                                    ) {
                                        return Err("transform update rejected".into());
                                    }
                                    phase = Phase::TransformPreview;
                                }
                                Phase::TransformPreview
                                    if frame.revision == 9
                                        && frame.transform_guide
                                        && frame.preview.is_some_and(|k| {
                                            k.domain == sutu_native_engine::PreviewDomain::Transform
                                        })
                                        && owner.display_idle() =>
                                {
                                    let bytes = reference.compare(owner, worker)?;
                                    if owner.durability().committed != 9 {
                                        return Err("transform preview mutated document".into());
                                    }
                                    let a = owner.state();
                                    let b = reference.cpu.state();
                                    let tx = a.transform.ok_or("missing GPU transform")?;
                                    let ty = b.transform.ok_or("missing CPU transform")?;
                                    let req=|s:&crate::HostState,t:sutu_native_protocol::TransformState|PanelRequest{document:s.document,panel_lease:s.panel_lease,request_id:101,action:PanelAction::FinishTransform{session:t.session,expected_sequence:t.sequence,apply:true}};
                                    if !matches!(
                                        owner.panel(worker, req(&a, tx))?,
                                        PanelReply::Accepted { .. }
                                    ) || !matches!(
                                        reference.cpu.panel(req(&b, ty)),
                                        PanelReply::Accepted { .. }
                                    ) {
                                        return Err("transform apply rejected".into());
                                    }
                                    if !owner.display_idle() {
                                        return Err("transform Apply queued an old committed-root frame behind the authoritative edit".into());
                                    }
                                    let job = reference
                                        .cpu
                                        .dispatch_next()
                                        .map_err(|e| format!("{e:?}"))?
                                        .ok_or("missing CPU transform job")?;
                                    if !matches!(
                                        reference
                                            .cpu
                                            .complete_job(job.ticket(), rasterize_cpu(&job))
                                            .map_err(|e| format!("{e:?}"))?,
                                        Complete::Published(10)
                                    ) {
                                        return Err("CPU transform edit failed".into());
                                    }
                                    println!("PASS transform preview frame and guide, document unchanged: {} bytes",bytes.len());
                                    phase = Phase::TransformCommit;
                                }
                                Phase::TransformCommit
                                    if frame.revision == 10
                                        && !frame.transform_guide
                                        && frame.preview.is_none()
                                        && owner.display_idle() =>
                                {
                                    let bytes = reference.compare(owner, worker)?;
                                    if owner.state().transform.is_some()
                                        || owner.state().undo != 6
                                        || owner.durability().committed != 10
                                    {
                                        return Err("transform commit state mismatch".into());
                                    }
                                    println!("PASS hidden LiveCanvas transform guide/preview/one edit, exact CPU/GPU {} bytes",bytes.len());
                                    return super::check_feather::run(hwnd,ctx,rx,owner,worker,&bytes);
                                }
                                _ => {}
                            }
                        }
                    }
                }
                Event::Fence(epoch) => {
                    reference.fence(epoch)?;
                    if let Some(owner) = live.as_mut() {
                        owner.fence(worker, epoch)?;
                    }
                }
                Event::Timeout => {
                    return Err(format!(
                        "live owner probe watchdog phase {phase:?} state {:?}",
                        live.as_ref()
                            .map(|o| (o.state(), o.submitted(), o.warning()))
                    )
                    .into())
                }
                Event::Pen { .. } | Event::Fault { .. } | Event::Probe => {
                    return Err("unexpected hidden live owner input".into())
                }
            }
        }
    }
}
pub fn run_hidden_live_owner_probe() -> Result<()> {
    run_hidden_with_pump(|hwnd, ctx, rx, worker| pump(hwnd, ctx, rx, worker, false, false))
}
#[cfg(feature = "gpu-recovery")]
pub fn run_hidden_live_recovery_probe() -> Result<()> {
    run_hidden_with_pump(|hwnd, ctx, rx, worker| pump(hwnd, ctx, rx, worker, true, false))
}

#[cfg(feature = "gpu-psd-copy")]
pub fn run_hidden_live_psd_copy_probe() -> Result<()> {
    run_hidden_with_pump(|hwnd, ctx, rx, worker| pump(hwnd, ctx, rx, worker, true, true))
}
