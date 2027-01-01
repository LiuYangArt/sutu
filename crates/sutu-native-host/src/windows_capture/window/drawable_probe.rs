//! Hidden drawable HWND owner with the same GPU worker for preview, publication,
//! and swap-chain output. No system pen injection and no visible window.
use super::worker_probe::{batch, fixture};
use super::{window_proc, Context, Event, GPU_WAKE_MESSAGE};
use crate::{windows_capture::PointerOwner, CanvasGeometry, CanvasPlacement, HostSession};
use std::sync::{atomic::Ordering, mpsc::Receiver};
use sutu_input::types::InputSourceV3;
use sutu_native_engine::{rasterize_cpu, CanvasSize, Complete, Engine, Limits};
use sutu_native_gpu::{FrameContent, FrameOutcome, FrameRequest, GpuTile, GpuWorker, RenderView};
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

struct ProbeOwner {
    gpu: HostSession<GpuTile>,
    cpu: HostSession,
    input: PointerOwner,
    reference: PointerOwner,
    geometry: CanvasGeometry,
    admitted: usize,
}
impl ProbeOwner {
    fn new(hwnd: HWND) -> Result<Self> {
        let size = CanvasSize::new(520, 260)?;
        let gpu = HostSession::new(
            Engine::new_with_tiles(7, size, Limits::default()),
            InputSourceV3::PointerEvent,
        );
        let cpu = HostSession::new(
            Engine::new(7, size, Limits::default()),
            InputSourceV3::PointerEvent,
        );
        let geometry =
            CanvasGeometry::new(1, placement(hwnd, [0.; 2], 1.)?).map_err(|e| format!("{e:?}"))?;
        if geometry.placement().physical_extent != [520, 260] {
            return Err("unexpected initial extent".into());
        }
        Ok(Self {
            input: PointerOwner::new(gpu.generation()),
            reference: PointerOwner::new(cpu.generation()),
            gpu,
            cpu,
            geometry,
            admitted: 0,
        })
    }
    fn admit(&mut self, epoch: u64, range: std::ops::Range<usize>) -> Result<()> {
        let view = self.geometry.input_viewport();
        let origin = self.geometry.placement().screen_origin;
        for (message, mut points) in fixture().into_iter().skip(range.start).take(range.len()) {
            for p in &mut points {
                p.screen_x += origin[0] as i32;
                p.screen_y += origin[1] as i32;
                p.raw_screen_x += origin[0] as i32;
                p.raw_screen_y += origin[1] as i32;
            }
            let a = self
                .input
                .accept(&mut self.gpu, epoch, batch(message, points.clone()), view)
                .map_err(|e| format!("{e:?}"))?;
            let b = self
                .reference
                .accept(&mut self.cpu, epoch, batch(message, points), view)
                .map_err(|e| format!("{e:?}"))?;
            if a != b {
                return Err("different GPU/CPU point admission".into());
            }
            self.admitted += a;
            if let Some(job) = self.cpu.dispatch_next().map_err(|e| format!("{e:?}"))? {
                if !matches!(
                    self.cpu
                        .complete_job(job.ticket(), rasterize_cpu(&job))
                        .map_err(|e| format!("{e:?}"))?,
                    Complete::Published(_)
                ) {
                    return Err("CPU reference commit failed".into());
                }
            }
        }
        Ok(())
    }
    fn fence(&mut self, epoch: u64) -> Result<()> {
        self.input
            .fence_to(&mut self.gpu, epoch)
            .map_err(|e| format!("{e:?}"))?;
        self.reference
            .fence_to(&mut self.cpu, epoch)
            .map_err(|e| format!("{e:?}"))?;
        Ok(())
    }
}

fn pump(hwnd: HWND, ctx: &Context, rx: &Receiver<Event>, worker: &mut GpuWorker) -> Result<()> {
    let mut owner = ProbeOwner::new(hwnd)?;
    let mut stage = Stage::Starting;
    let mut frame_epoch = 0;
    let mut held_frame = None;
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
                        owner.admit(ctx.epoch.get(), 0..2)?;
                        let prefix = owner
                            .gpu
                            .preview_work()
                            .map_err(|e| format!("{e:?}"))?
                            .ok_or("held prefix absent")?;
                        worker.dispatch_preview(prefix)?;
                        stage = Stage::Preview;
                    }
                    Stage::Preview => {
                        let result = worker
                            .poll_preview()?
                            .ok_or("preview wake without result")?;
                        if !owner.gpu.admits_preview(result.key) || owner.gpu.state().undo != 0 {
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
                        owner.admit(ctx.epoch.get(), 2..3)?;
                        let job = owner
                            .gpu
                            .dispatch_next()
                            .map_err(|e| format!("{e:?}"))?
                            .ok_or("Up did not produce job")?;
                        worker.dispatch(job)?;
                        stage = Stage::Commit;
                    }
                    Stage::Commit => {
                        let completion = worker.poll()?.ok_or("edit wake without completion")?;
                        if owner
                            .gpu
                            .complete_job(completion.ticket, completion.result)
                            .map_err(|e| format!("{e:?}"))?
                            != Complete::Published(1)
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
                        if owner.admitted != 4
                            || owner.gpu.state().undo != 1
                            || owner.gpu.state().doc_revision != 1
                        {
                            return Err("unexpected input/history".into());
                        }
                        // Deliberate cold validation after all render/present/preview slots drain.
                        let actual = worker.readback_for_validation(owner.gpu.snapshot())?;
                        if actual != owner.cpu.snapshot().rgba8(520 * 260 * 4)? {
                            return Err("drawable GPU/CPU mismatch".into());
                        }
                        println!("PASS drawable Win32 worker: preview_before_up={held_frame:?} committed={committed_frame:?} resized={resized_frame:?} stale_frame_rejected=true points={} exact_bytes={} synthetic_input=true physical_pen=false visible_present=false",owner.admitted,actual.len());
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

mod lifetime;
pub use lifetime::run_hidden_drawable_worker_probe;
