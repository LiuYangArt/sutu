//! PSD file reads and pixel conversion are not window-thread work.
use super::{Context, Event, PathBuf, Result};
use std::{
    sync::mpsc::{self, Receiver},
    thread,
    time::Duration,
};
use sutu_native_storage::{
    open_native_raster_psd,
    recovery::{RecoveryBudget, RecoveryImage},
    PsdSource,
};
use windows::Win32::UI::WindowsAndMessaging::*;
#[derive(Clone)]
pub(super) struct OpenedMeta {
    pub source: PsdSource,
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
                use sutu_native_engine::{LayerId, LayerInfo, LayerManifest};
                let opened = open_native_raster_psd(&path, 128 * 1024 * 1024, 128 * 1024 * 1024)?;
                let infos = opened
                    .layers
                    .iter()
                    .enumerate()
                    .map(|(i, v)| {
                        Ok(LayerInfo {
                            id: LayerId::from_raw((i + 1) as u64)?,
                            name: v.name.clone(),
                            opacity: v.opacity,
                            visible: v.visible,
                            locked: false,
                        })
                    })
                    .collect::<std::result::Result<Vec<_>, sutu_native_engine::EngineError>>()?;
                let active = infos
                    .iter()
                    .rev()
                    .find(|v| v.visible)
                    .or_else(|| infos.last())
                    .ok_or("no editable raster layer")?
                    .id;
                let manifest = LayerManifest {
                    next_layer: infos.len() as u64 + 1,
                    active,
                    layers: infos,
                };
                let pixels = opened
                    .layers
                    .iter()
                    .map(|v| v.rgba8.as_slice())
                    .collect::<Vec<_>>();
                let image = sutu_native_gpu::import_rgba8_layered(
                    0,
                    opened.size,
                    sutu_native_engine::DocumentProfile::psd8(opened.dpi)?,
                    manifest,
                    &pixels,
                    RecoveryBudget::default(),
                    128 * 1024 * 1024,
                )?;
                Ok(Loaded {
                    meta: OpenedMeta {
                        source: opened.source,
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
