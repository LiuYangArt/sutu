//! PSD file reads and pixel conversion are not window-thread work.
use super::{Context, Event, PathBuf, Result};
use std::{
    sync::mpsc::{self, Receiver},
    thread,
    time::Duration,
};
use sutu_native_storage::{
    open_native_single_layer_psd,
    recovery::{RecoveryBudget, RecoveryImage},
    PsdSource,
};
use windows::Win32::UI::WindowsAndMessaging::*;
#[derive(Clone)]
pub(super) struct OpenedMeta {
    pub source: PsdSource,
    pub dpi: u32,
    pub layer_name: String,
}
pub(super) struct Loaded {
    pub meta: OpenedMeta,
    pub image: RecoveryImage,
}
pub(super) fn prepare(path: PathBuf, ctx: &Context, events: &Receiver<Event>) -> Result<Loaded> {
    let (tx, rx) = mpsc::sync_channel(1);
    let handle = thread::Builder::new()
        .name("sutu-psd-open".into())
        .spawn(move || {
            let result = (|| -> Result<Loaded> {
                let opened =
                    open_native_single_layer_psd(&path, 128 * 1024 * 1024, 128 * 1024 * 1024)?;
                let image = sutu_native_gpu::import_rgba8_image(
                    0,
                    opened.size,
                    &opened.rgba8,
                    RecoveryBudget::default(),
                    128 * 1024 * 1024,
                )?;
                Ok(Loaded {
                    meta: OpenedMeta {
                        source: opened.source,
                        dpi: opened.dpi,
                        layer_name: opened.layer_name,
                    },
                    image,
                })
            })()
            .map_err(|e| e.to_string());
            let _ = tx.send(result);
        })?;
    // Worker owns no HWND and makes no writes; the owner can cancel while
    // waiting, without tearing down a window still used by the worker.
    loop {
        match rx.try_recv() {
            Ok(result) => {
                handle.join().map_err(|_| "PSD import worker panic")?;
                return result.map_err(Into::into);
            }
            Err(mpsc::TryRecvError::Disconnected) => {
                return Err("PSD import worker disconnected".into())
            }
            Err(mpsc::TryRecvError::Empty) => {}
        }
        let mut msg = MSG::default();
        while unsafe { PeekMessageW(&mut msg, None, 0, 0, PM_REMOVE) }.as_bool() {
            unsafe {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
            }
        }
        if ctx.overflow.load(std::sync::atomic::Ordering::Acquire) {
            return Err("PSD startup event overflow".into());
        }
        while let Ok(event) = events.try_recv() {
            match event {
                Event::Close => return Err("PSD startup cancelled".into()),
                Event::Timeout => return Err("PSD startup watchdog".into()),
                _ => {}
            }
        }
        thread::sleep(Duration::from_millis(2));
    }
}
