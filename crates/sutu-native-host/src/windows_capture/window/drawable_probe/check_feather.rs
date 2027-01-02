//! Continue the existing hidden LiveCanvas probe through actual cold worker
//! wake, selection-only publication and frame. No visible window or pen.
use super::{Context, Event, GpuWorker, Result, GPU_WAKE_MESSAGE, HWND};
use crate::{CanvasCommand, LiveCanvas, PanelAction, PanelReply, PanelRequest};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    mpsc::Receiver,
    Arc,
};
use windows::Win32::{
    Foundation::{LPARAM, WPARAM},
    UI::WindowsAndMessaging::*,
};

pub(super) fn run(
    hwnd: HWND,
    ctx: &Context,
    rx: &Receiver<Event>,
    owner: &mut LiveCanvas,
    worker: &GpuWorker,
    before: &[u8],
) -> Result<()> {
    let signalled = Arc::new(AtomicBool::new(false));
    let wake = signalled.clone();
    let hwnd_value = hwnd.0;
    owner.set_selection_wakeup(move || {
        wake.store(true, Ordering::Release);
        let _ = unsafe { PostMessageW(HWND(hwnd_value), GPU_WAKE_MESSAGE, WPARAM(0), LPARAM(0)) };
    });
    if owner
        .local_command(worker, CanvasCommand::SelectAll)?
        .is_some()
    {
        return Err("select all before feather rejected".into());
    }
    let state = owner.attach_panel()?;
    let expected =
        owner
            .snapshot()
            .pixel_selection()
            .shape
            .feathered(owner.snapshot().size(), 8, || false)?;
    let request = PanelRequest {
        panel_lease: state.panel_lease,
        document: state.document,
        request_id: 1,
        action: PanelAction::FeatherSelection {
            expected_doc_revision: state.doc_revision,
            expected_selection_revision: state.pixel_selection_revision,
            radius: 8,
        },
    };
    if !matches!(owner.panel(worker,request)?,PanelReply::Accepted{state:s} if s.selection_feather_pending && s.doc_revision==state.doc_revision)
    {
        return Err("feather failed to enter pending owner session".into());
    }
    let revision = state.doc_revision + 1;
    loop {
        if owner.state().doc_revision == revision
            && owner.display_idle()
            && owner.submitted().is_some_and(|f| f.revision == revision)
        {
            if !signalled.load(Ordering::Acquire)
                || owner.state().selection_feather_pending
                || owner.state().selection_feather_error.is_some()
                || owner.snapshot().pixel_selection().shape != expected
                || owner.durability().committed != revision
                || worker.readback_for_validation(owner.snapshot())? != before
            {
                return Err(
                    "feather wake/publication/frame or unchanged document pixels differ".into(),
                );
            }
            println!("PASS hidden LiveCanvas feather CPU worker WM wake, single selected-mask commit rev {revision}, unchanged {} raster bytes, submitted hidden frame",before.len());
            return super::check_move::run(hwnd, ctx, rx, owner, worker, before);
        }
        let mut msg = MSG::default();
        if unsafe { GetMessageW(&mut msg, None, 0, 0) }.0 <= 0 {
            return Err("feather hidden message loop stopped".into());
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        if ctx.overflow.load(Ordering::Acquire) {
            return Err("feather hidden event overflow".into());
        }
        while let Ok(event) = rx.try_recv() {
            match event {
                Event::GpuWake => owner.gpu_wake(worker)?,
                Event::Fence(epoch) => owner.fence(worker, epoch)?,
                Event::Timeout => {
                    return Err(format!("feather hidden watchdog {:?}", owner.state()).into())
                }
                _ => return Err("unexpected event during hidden feather proof".into()),
            }
        }
    }
}
