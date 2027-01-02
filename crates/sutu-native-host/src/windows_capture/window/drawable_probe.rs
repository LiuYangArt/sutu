//! Hidden drawable HWND owner with the same GPU worker for preview, publication,
//! and swap-chain output. No system pen injection and no visible window.
use super::worker_probe::{batch, fixture};
use super::{window_proc, Context, Event, GPU_WAKE_MESSAGE};
use crate::LivePreviewGate;
use crate::{CanvasGeometry, CanvasPlacement};
use std::sync::{atomic::Ordering, mpsc::Receiver};

use sutu_native_engine::Complete;
use sutu_native_gpu::{FrameContent, FrameOutcome, FrameRequest, GpuWorker, RenderView};
use windows::Win32::{
    Foundation::{HWND, POINT, RECT},
    Graphics::Gdi::ClientToScreen,
    UI::WindowsAndMessaging::*,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Stage {
    Starting,
    Preview,
    PreviewFrame,
    LatestPrefix,
    LatestPrefixFrame,
    FirstCommit,
    OldPreview,
    SecondPreview,
    SecondFrame,
    Commit,
    CommitFrame,
    ResizeFrame,
    StaleFrame,
}

fn placement(hwnd: HWND, origin: [f32; 2], zoom: f32) -> Result<CanvasPlacement> {
    let mut rect = RECT::default();
    let mut screen = POINT::default();
    unsafe {
        GetClientRect(hwnd, &mut rect)?;
        if !ClientToScreen(hwnd, &mut screen).as_bool() {
            return Err("ClientToScreen failed".into());
        }
        if IsWindowVisible(hwnd).as_bool() {
            return Err("probe window must remain hidden".into());
        }
    }
    Ok(CanvasPlacement {
        screen_origin: [screen.x as f32, screen.y as f32],
        physical_extent: [
            (rect.right - rect.left) as u32,
            (rect.bottom - rect.top) as u32,
        ],
        document_origin: origin,
        logical_zoom: zoom,
        dpi_scale: 1.,
    })
}
fn render_view(geometry: CanvasGeometry) -> RenderView {
    let (extent, document_origin, zoom) = geometry.render_parameters();
    RenderView {
        geometry_revision: geometry.revision(),
        extent,
        document_origin,
        zoom,
    }
}
fn submit_frame(
    worker: &GpuWorker,
    geometry: CanvasGeometry,
    content: FrameContent,
) -> Result<u64> {
    let epoch = worker.reserve_frame_epoch()?;
    worker.dispatch_frame(FrameRequest {
        epoch,
        view: render_view(geometry),
        selection_overlay: None,
        retain_selection: false,
        lasso_draft: None,
        cursor_ring: None,
        content,
    })?;
    Ok(epoch)
}
fn check_present(worker: &GpuWorker, epoch: u64) -> Result<FrameOutcome> {
    let completion = worker
        .poll_frame()?
        .ok_or("frame wake without completion")?;
    if completion.epoch != epoch {
        return Err("wrong frame epoch".into());
    }
    let outcome = completion.result?;
    if !matches!(outcome, FrameOutcome::Submitted { draws: 1.., .. }) {
        return Err(format!("drawable frame was not submitted: {outcome:?}").into());
    }
    Ok(outcome)
}

fn pump(hwnd: HWND, ctx: &Context, rx: &Receiver<Event>, worker: &mut GpuWorker) -> Result<()> {
    let mut owner = ProbeOwner::new(hwnd)?;
    let mut stage = Stage::Starting;
    let mut progressive = LivePreviewGate::default();
    let mut frame_epoch = 0;
    let mut held_frame = None;
    let mut latest_frame = None;
    let mut second_held_frame = None;
    let mut committed_frame = None;
    let mut resized_frame = None;
    let initial_geometry = owner.geometry;
    loop {
        let mut msg = MSG::default();
        if unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 <= 0 {
            return Err("drawable message loop stopped".into());
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if ctx.overflow.load(Ordering::Acquire) {
            return Err("drawable event channel overflow".into());
        }
        while let Ok(event) = rx.try_recv() {
            match event {
                Event::Fence(epoch) => owner.fence(epoch)?,
                Event::GpuWake => match stage {
                    Stage::Starting => {
                        if worker.poll_ready()?.is_none() {
                            return Err("startup wake without result".into());
                        }
                        owner.admit(ctx.epoch.get(), 0..1)?;
                        let prefix = owner
                            .gpu
                            .preview_work()
                            .map_err(|e| format!("{e:?}"))?
                            .ok_or("held prefix absent")?;
                        worker.dispatch_preview(prefix)?;
                        owner.admit(ctx.epoch.get(), 1..2)?;
                        stage = Stage::Preview;
                    }
                    Stage::Preview => {
                        let result = worker
                            .poll_preview()?
                            .ok_or("preview wake without result")?;
                        if owner.gpu.admits_preview(result.key)
                            || !progressive.accept(owner.gpu.preview_key(), result.key)
                            || owner.gpu.state().undo != 0
                        {
                            return Err("held preview rejected or authoritative".into());
                        }
                        let content = FrameContent::Preview {
                            frame: result.result?,
                            expected: result.key,
                        };
                        frame_epoch = submit_frame(worker, owner.geometry, content)?;
                        stage = Stage::PreviewFrame;
                    }
                    Stage::PreviewFrame => {
                        held_frame = Some(check_present(worker, frame_epoch)?);
                        if owner.gpu.state().doc_revision != 0
                            || owner.gpu.state().undo != 0
                            || !owner.gpu.state().drawing
                        {
                            return Err("held frame incorrectly committed".into());
                        }
                        // The first (Down) preview was accepted while a newer Move
                        // was already buffered. Coalesce to its latest prefix now.
                        let latest = owner
                            .gpu
                            .preview_work()
                            .map_err(|e| format!("{e:?}"))?
                            .ok_or("latest held prefix absent")?;
                        worker.dispatch_preview(latest)?;
                        stage = Stage::LatestPrefix;
                    }
                    Stage::LatestPrefix => {
                        let result = worker.poll_preview()?.ok_or("latest prefix wake missing")?;
                        if !owner.gpu.admits_preview(result.key)
                            || !progressive.accept(owner.gpu.preview_key(), result.key)
                        {
                            return Err("latest held prefix did not advance".into());
                        }
                        frame_epoch = submit_frame(
                            worker,
                            owner.geometry,
                            FrameContent::Preview {
                                frame: result.result?,
                                expected: result.key,
                            },
                        )?;
                        stage = Stage::LatestPrefixFrame;
                    }
                    Stage::LatestPrefixFrame => {
                        latest_frame = Some(check_present(worker, frame_epoch)?);
                        owner.admit(ctx.epoch.get(), 2..3)?;
                        let job = owner
                            .gpu
                            .dispatch_next()
                            .map_err(|e| format!("{e:?}"))?
                            .ok_or("Up did not produce job")?;
                        worker.dispatch(job)?;
                        // Admit B while A is still in flight; its preview includes pending A.
                        owner.admit(ctx.epoch.get(), 3..5)?;
                        let combined = owner
                            .gpu
                            .preview_work()
                            .map_err(|e| format!("{e:?}"))?
                            .ok_or("overlap prefix absent")?;
                        if combined.strokes().len() != 2 || owner.gpu.snapshot().revision() != 0 {
                            return Err("pending A not included with B".into());
                        }
                        worker.dispatch_preview(combined)?;
                        stage = Stage::FirstCommit;
                    }
                    Stage::FirstCommit => {
                        let completion =
                            worker.poll()?.ok_or("first edit wake without completion")?;
                        if owner
                            .gpu
                            .complete_job(completion.ticket, completion.result)
                            .map_err(|e| format!("{e:?}"))?
                            != Complete::Published(1)
                        {
                            return Err("first commit did not publish".into());
                        }
                        stage = Stage::OldPreview;
                    }
                    Stage::OldPreview => {
                        let completion = worker
                            .poll_preview()?
                            .ok_or("old preview wake without completion")?;
                        let _frame = completion.result?;
                        if owner.gpu.admits_preview(completion.key) {
                            return Err("pre-publication overlap preview admitted late".into());
                        }
                        let rebased = owner
                            .gpu
                            .preview_work()
                            .map_err(|e| format!("{e:?}"))?
                            .ok_or("B prefix absent after A")?;
                        if rebased.strokes().len() != 1 || rebased.key().revision != 1 {
                            return Err("B not rebuilt from A".into());
                        }
                        worker.dispatch_preview(rebased)?;
                        stage = Stage::SecondPreview;
                    }
                    Stage::SecondPreview => {
                        let result = worker.poll_preview()?.ok_or("second held preview absent")?;
                        if !owner.gpu.admits_preview(result.key) || owner.gpu.state().undo != 1 {
                            return Err("rebased B not current".into());
                        }
                        frame_epoch = submit_frame(
                            worker,
                            owner.geometry,
                            FrameContent::Preview {
                                frame: result.result?,
                                expected: result.key,
                            },
                        )?;
                        stage = Stage::SecondFrame;
                    }
                    Stage::SecondFrame => {
                        second_held_frame = Some(check_present(worker, frame_epoch)?);
                        if owner.gpu.state().doc_revision != 1
                            || owner.gpu.state().undo != 1
                            || !owner.gpu.state().drawing
                        {
                            return Err("second held frame became authoritative".into());
                        }
                        owner.admit(ctx.epoch.get(), 5..6)?;
                        let job = owner
                            .gpu
                            .dispatch_next()
                            .map_err(|e| format!("{e:?}"))?
                            .ok_or("second Up did not produce job")?;
                        worker.dispatch(job)?;
                        stage = Stage::Commit;
                    }
                    Stage::Commit => {
                        let completion = worker.poll()?.ok_or("edit wake without completion")?;
                        if owner
                            .gpu
                            .complete_job(completion.ticket, completion.result)
                            .map_err(|e| format!("{e:?}"))?
                            != Complete::Published(2)
                        {
                            return Err("commit did not publish".into());
                        }
                        if owner
                            .gpu
                            .preview_work()
                            .map_err(|e| format!("{e:?}"))?
                            .is_some()
                        {
                            return Err("Up did not retire preview".into());
                        }
                        frame_epoch = submit_frame(
                            worker,
                            owner.geometry,
                            FrameContent::Committed(owner.gpu.snapshot()),
                        )?;
                        stage = Stage::CommitFrame;
                    }
                    Stage::CommitFrame => {
                        committed_frame = Some(check_present(worker, frame_epoch)?);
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
                        owner.geometry = owner
                            .geometry
                            .update(placement(hwnd, [240., 115.], 2.)?)
                            .map_err(|e| format!("{e:?}"))?;
                        owner.fence(ctx.advance_epoch())?;
                        frame_epoch = submit_frame(
                            worker,
                            owner.geometry,
                            FrameContent::Committed(owner.gpu.snapshot()),
                        )?;
                        stage = Stage::ResizeFrame;
                    }
                    Stage::ResizeFrame => {
                        resized_frame = Some(check_present(worker, frame_epoch)?);
                        // Reserved newer epoch makes an old queued frame stale before acquire.
                        let old = worker.reserve_frame_epoch()?;
                        let _new = worker.reserve_frame_epoch()?;
                        worker.dispatch_frame(FrameRequest {
                            epoch: old,
                            view: render_view(initial_geometry),
                            selection_overlay: None,
                            retain_selection: false,
                            lasso_draft: None,
                            cursor_ring: None,
                            content: FrameContent::Committed(owner.gpu.snapshot()),
                        })?;
                        frame_epoch = old;
                        stage = Stage::StaleFrame;
                    }
                    Stage::StaleFrame => {
                        let frame = worker
                            .poll_frame()?
                            .ok_or("stale frame wake without completion")?;
                        if frame.epoch != frame_epoch || frame.result? != FrameOutcome::Stale {
                            return Err("old frame submitted".into());
                        }
                        if owner.admitted != 8
                            || owner.gpu.state().undo != 2
                            || owner.gpu.state().doc_revision != 2
                        {
                            return Err("unexpected input/history".into());
                        }
                        // Deliberate cold validation after all render/present/preview slots drain.
                        let actual = worker.readback_for_validation(owner.gpu.snapshot())?;
                        if actual != owner.cpu.snapshot().rgba8(520 * 260 * 4)? {
                            return Err("drawable GPU/CPU mismatch".into());
                        }
                        println!("PASS drawable Win32 worker: preview_before_up={held_frame:?} latest_prefix={latest_frame:?} second_preview_before_up={second_held_frame:?} pending_rebase_stale_rejected=true committed={committed_frame:?} resized={resized_frame:?} stale_frame_rejected=true points={} exact_bytes={} synthetic_input=true physical_pen=false visible_present=false",owner.admitted,actual.len());
                        return Ok(());
                    }
                },
                Event::Timeout => return Err("drawable probe watchdog or close".into()),
                Event::Pen { .. } | Event::Fault { .. } | Event::Probe => {
                    return Err("unexpected event in hidden drawable probe".into())
                }
            }
        }
    }
}

mod probe_owner;
use probe_owner::ProbeOwner;
mod lifetime;
pub use lifetime::run_hidden_drawable_worker_probe;

mod check_feather;
mod check_move;
mod live_owner_probe;
pub use live_owner_probe::run_hidden_live_owner_probe;
#[cfg(all(windows, feature = "gpu-recovery"))]
pub use live_owner_probe::run_hidden_live_recovery_probe;

#[cfg(feature = "gpu-psd-copy")]
pub use live_owner_probe::run_hidden_live_psd_copy_probe;

#[cfg(feature = "gpu-recovery")]
mod gradient_probe;
#[cfg(feature = "gpu-recovery")]
pub use gradient_probe::run_hidden_gradient_owner_probe;
