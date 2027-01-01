//! Explicit compatibility export or declared 8-bit SaveAs file write from a pinned committed root. The capture
//! shares the GPU worker's idle staging slot; CPU encoding and file I/O live
//! on their own worker. Never writes Durability::saved or ::recoverable.
use std::{
    path::PathBuf,
    sync::mpsc::{self, Receiver, SyncSender, TryRecvError},
    thread::{self, JoinHandle},
};
use sutu_native_engine::{DocumentFormat, DocumentProfile, EngineError, Snapshot};
use sutu_native_gpu::{
    compatibility_rgba8, declared_psd8_layers_rgba8, GpuTile, GpuWorker, RecoveryCaptureRequest,
};
use sutu_native_storage::{
    recovery::{RecoveryBudget, RecoveryImage},
    write_new_psd8_raster_document, write_new_psd_rgba8_copy, NativeRasterLayer, PsdCopyReceipt,
    PsdSource,
};
pub(crate) fn is_ora_target(path: &std::path::Path) -> bool {
    cfg!(feature = "gpu-ora-copy")
        && path
            .extension()
            .and_then(|v| v.to_str())
            .is_some_and(|v| v.eq_ignore_ascii_case("ora"))
}
pub(crate) fn compatibility_target(path: &std::path::Path) -> bool {
    path.is_absolute()
        && (is_ora_target(path)
            || path
                .extension()
                .and_then(|v| v.to_str())
                .is_some_and(|v| v.eq_ignore_ascii_case("psd")))
}
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct CopyToken {
    pub request: u64,
    pub document: u64,
    pub revision: u64,
    pub target: PathBuf,
    pub save_as_profile: Option<DocumentProfile>,
}
#[derive(Debug)]
pub struct CopyReceipt {
    pub token: CopyToken,
    pub result: std::result::Result<PsdCopyReceipt, String>,
    pub written_source: Option<PsdSource>,
}
struct WriteRequest {
    token: CopyToken,
    image: RecoveryImage,
}
enum CopyPending {
    Queued {
        token: CopyToken,
        root: Snapshot<GpuTile>,
    },
    Capture {
        token: CopyToken,
        capture_id: u64,
    },
    Write {
        token: CopyToken,
    },
}
pub struct LivePsdCopy {
    tx: Option<SyncSender<WriteRequest>>,
    rx: Receiver<CopyReceipt>,
    handle: Option<JoinHandle<()>>,
    pending: Option<CopyPending>,
    next_id: u64,
    budget: RecoveryBudget,
    last: Option<CopyReceipt>,
}
impl LivePsdCopy {
    pub fn start(
        budget: RecoveryBudget,
        byte_budget: usize,
        wake: impl Fn() -> bool + Send + 'static,
    ) -> std::io::Result<Self> {
        let (tx, requests) = mpsc::sync_channel::<WriteRequest>(1);
        let (responses, rx) = mpsc::sync_channel(1);
        let handle = thread::Builder::new()
            .name("sutu-psd-copy-writer".into())
            .spawn(move || {
                // A file/codec panic is a product-boundary failure: drop the
                // receipt sender and wake the owner so it never waits forever.
                let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                    while let Ok(request) = requests.recv() {
                        let WriteRequest { token, image } = request;
                        let mut written_source = None;
                        let result = (|| -> Result<PsdCopyReceipt> {
                            if image.head.document != token.document
                                || image.head.revision != token.revision
                            {
                                return Err("PSD copy image identity mismatch".into());
                            }
                            let size = image.head.size;
                            if let Some(profile) = token.save_as_profile {
                                if image.head.profile != profile
                                    || profile.format() != DocumentFormat::Psd8
                                {
                                    return Err(
                                        "captured document declaration differs from Save As intent"
                                            .into(),
                                    );
                                }
                                let dpi = profile.dpi();
                                let layers =
                                    declared_psd8_layers_rgba8(&image, budget, byte_budget)?
                                        .into_iter()
                                        .map(|(info, rgba8)| NativeRasterLayer {
                                            blend: info.blend,
                                            name: info.name,
                                            opacity: info.opacity,
                                            visible: info.visible,
                                            rgba8,
                                        })
                                        .collect::<Vec<_>>();
                                drop(image);
                                let written = write_new_psd8_raster_document(
                                    &token.target,
                                    size,
                                    dpi,
                                    &layers,
                                    byte_budget,
                                )?;
                                written_source = Some(written.source);
                                Ok(written.file)
                            } else {
                                #[cfg(feature = "gpu-ora-copy")]
                                if is_ora_target(&token.target) {
                                    let ora = sutu_native_storage::NativeRasterOra {
                                        width: size.width(),
                                        height: size.height(),
                                        dpi: image.head.profile.dpi(),
                                        layers: sutu_native_gpu::compatibility_layers_rgba8(
                                            &image,
                                            budget,
                                            byte_budget,
                                        )?
                                        .into_iter()
                                        .map(|(info, rgba8)| sutu_native_storage::NativeOraLayer {
                                            blend: info.blend,
                                            name: info.name,
                                            opacity: info.opacity,
                                            visible: info.visible,
                                            locked: info.locked,
                                            rgba8,
                                        })
                                        .collect(),
                                    };
                                    drop(image);
                                    return Ok(sutu_native_storage::write_new_ora_raster_copy(
                                        &token.target,
                                        &ora,
                                        byte_budget,
                                        byte_budget,
                                    )?);
                                }
                                let rgba = compatibility_rgba8(&image, budget, byte_budget)?;
                                drop(image);
                                Ok(write_new_psd_rgba8_copy(
                                    &token.target,
                                    size,
                                    &rgba,
                                    byte_budget,
                                )?)
                            }
                        })()
                        .map_err(|error| error.to_string());
                        if responses
                            .try_send(CopyReceipt {
                                token,
                                result,
                                written_source,
                            })
                            .is_err()
                            || !wake()
                        {
                            break;
                        }
                    }
                }));
                drop(responses);
                let _ = wake();
            })?;
        Ok(Self {
            tx: Some(tx),
            rx,
            handle: Some(handle),
            pending: None,
            next_id: 1,
            budget,
            last: None,
        })
    }
    /// The owner's currently published snapshot is pinned at request time;
    /// a later edit or recovery receipt cannot retarget this copy.
    pub fn request(&mut self, root: Snapshot<GpuTile>, target: PathBuf) -> Result<CopyToken> {
        self.request_kind(root, target, None)
    }
    pub fn request_save_as(
        &mut self,
        root: Snapshot<GpuTile>,
        target: PathBuf,
    ) -> Result<CopyToken> {
        let profile = root.profile();
        if profile.format() != DocumentFormat::Psd8 {
            return Err("undeclared native F16 document cannot be marked saved as PSD8".into());
        }
        self.request_kind(root, target, Some(profile))
    }
    fn request_kind(
        &mut self,
        root: Snapshot<GpuTile>,
        target: PathBuf,
        save_as_profile: Option<DocumentProfile>,
    ) -> Result<CopyToken> {
        if self.pending.is_some()
            || self.tx.is_none()
            || self.handle.as_ref().is_none_or(JoinHandle::is_finished)
        {
            return Err("PSD compatibility copy is busy or unavailable".into());
        }
        if !compatibility_target(&target) || (save_as_profile.is_some() && is_ora_target(&target)) {
            return Err("copy requires an explicit absolute supported target (PSD or enabled ORA); Save As requires PSD".into());
        }
        let request = self.next_id;
        self.next_id = request.checked_add(1).ok_or("PSD copy request exhausted")?;
        let token = CopyToken {
            request,
            document: root.document(),
            revision: root.revision(),
            target,
            save_as_profile,
        };
        self.pending = Some(CopyPending::Queued {
            token: token.clone(),
            root,
        });
        self.last = None;
        Ok(token)
    }
    pub fn cancel_queued(&mut self, token: &CopyToken) -> bool {
        if matches!(&self.pending,Some(CopyPending::Queued{token:queued,..}) if queued==token) {
            self.pending = None;
            true
        } else {
            false
        }
    }
    fn fail(&mut self, token: CopyToken, error: String) {
        self.pending = None;
        self.last = Some(CopyReceipt {
            token,
            result: Err(error),
            written_source: None,
        });
    }
    pub fn refresh(&mut self, worker: &GpuWorker) -> Result<()> {
        if worker.capture_pending() || !matches!(self.pending, Some(CopyPending::Queued { .. })) {
            return Ok(());
        }
        let Some(CopyPending::Queued { token, root }) = self.pending.take() else {
            return Ok(());
        };
        let capture_id = worker.next_capture_id()?;
        match worker.dispatch_capture(RecoveryCaptureRequest {
            id: capture_id,
            root: root.clone(),
            budget: self.budget,
        }) {
            Ok(()) => self.pending = Some(CopyPending::Capture { token, capture_id }),
            Err(EngineError::Busy) => self.pending = Some(CopyPending::Queued { token, root }),
            Err(error) => self.fail(token, format!("PSD copy capture dispatch: {error:?}")),
        }
        Ok(())
    }
    pub fn poll(&mut self, worker: &GpuWorker) -> Result<()> {
        if matches!(self.pending, Some(CopyPending::Capture { .. })) {
            if let Some(completion) = worker.poll_capture()? {
                let Some(CopyPending::Capture { token, capture_id }) = self.pending.take() else {
                    return Err("wrong PSD copy capture state".into());
                };
                if completion.key.id != capture_id
                    || completion.key.document != token.document
                    || completion.key.revision != token.revision
                {
                    self.fail(token, "PSD copy capture receipt mismatch".into());
                } else {
                    match completion.result {
                        Ok(image)
                            if image.head.document == token.document
                                && image.head.revision == token.revision =>
                        {
                            if self.tx.as_ref().is_none_or(|tx| {
                                tx.try_send(WriteRequest {
                                    token: token.clone(),
                                    image,
                                })
                                .is_err()
                            }) {
                                self.fail(token, "PSD copy writer unavailable".into());
                            } else {
                                self.pending = Some(CopyPending::Write { token });
                            }
                        }
                        Ok(_) => self.fail(token, "PSD copy image identity mismatch".into()),
                        Err(error) => self.fail(token, error),
                    }
                }
            }
        }
        match self.rx.try_recv() {
            Ok(receipt) => {
                let Some(CopyPending::Write { token }) = self.pending.take() else {
                    return Err("unexpected PSD copy receipt".into());
                };
                if token != receipt.token {
                    self.fail(token, "PSD copy writer receipt mismatch".into());
                } else {
                    self.last = Some(receipt);
                }
            }
            Err(TryRecvError::Empty) => {}
            Err(TryRecvError::Disconnected) => {
                // Still drain an owned GPU capture before releasing its token.
                // Otherwise recovery could wait forever on the occupied slot.
                if matches!(self.pending, Some(CopyPending::Capture { .. })) {
                    return Ok(());
                }
                if let Some(pending) = self.pending.take() {
                    let token = match pending {
                        CopyPending::Queued { token, .. }
                        | CopyPending::Capture { token, .. }
                        | CopyPending::Write { token } => token,
                    };
                    self.fail(token, "PSD copy writer disconnected".into());
                }
            }
        }
        Ok(())
    }
    pub fn is_pending(&self) -> bool {
        self.pending.is_some()
    }
    pub fn last_receipt(&self) -> Option<&CopyReceipt> {
        self.last.as_ref()
    }
    pub fn begin_shutdown(&mut self) {
        self.tx.take();
    }
    pub fn is_finished(&self) -> bool {
        self.handle.as_ref().is_none_or(JoinHandle::is_finished)
    }
}
impl Drop for LivePsdCopy {
    fn drop(&mut self) {
        self.begin_shutdown();
        if let Some(handle) = self.handle.take() {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
mod declared_save_tests {
    use super::*;
    use sutu_native_engine::{CanvasSize, DocumentProfile, Engine, Limits};
    #[test]
    fn only_declared_psd8_enters_save_as_queue() {
        let mut worker = LivePsdCopy::start(RecoveryBudget::default(), 65536, || true).unwrap();
        let size = CanvasSize::new(16, 16).unwrap();
        let root = Engine::<GpuTile>::new_with_tiles(7, size, Limits::default()).snapshot();
        let target = std::env::temp_dir().join(format!(
            "sutu-undeclared-{}-{}.psd",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        assert!(worker.request_save_as(root, target.clone()).is_err());
        assert!(!worker.is_pending());
        let profile = DocumentProfile::psd8(180).unwrap();
        let declared =
            Engine::<GpuTile>::new_with_profile(8, size, Limits::default(), profile).snapshot();
        let token = worker.request_save_as(declared, target.clone()).unwrap();
        assert_eq!(token.save_as_profile, Some(profile));
        assert!(worker.cancel_queued(&token));
        assert!(!target.exists());
    }
}
