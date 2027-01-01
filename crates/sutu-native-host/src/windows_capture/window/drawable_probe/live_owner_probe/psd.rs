//! Hidden owner compatibility-file proof and scratch-scoped assertions.
use super::{CanvasSize, GpuWorker, LiveCanvas, Reference, Result, HWND};
use windows::Win32::UI::WindowsAndMessaging::PostMessageW;
pub(super) struct PsdHarness {
    pub(super) copy: crate::LivePsdCopy,
    path: std::path::PathBuf,
    expected: Option<Vec<u8>>,
    first_verified: bool,
    collision_requested: bool,
    collision_verified: bool,
    newer_edit_while_pending: bool,
    deferred_for_recovery: bool,
}
impl PsdHarness {
    pub(super) fn create(hwnd: HWND, path: std::path::PathBuf) -> Result<Self> {
        use windows::Win32::Foundation::{LPARAM, WPARAM};
        let hwnd_value = hwnd.0;
        let copy = crate::LivePsdCopy::start(
            sutu_native_storage::recovery::RecoveryBudget::default(),
            16 * 1024 * 1024,
            move || {
                unsafe {
                    PostMessageW(
                        HWND(hwnd_value),
                        super::super::GPU_WAKE_MESSAGE,
                        WPARAM(0),
                        LPARAM(0),
                    )
                }
                .is_ok()
            },
        )?;
        Ok(Self {
            copy,
            path,
            expected: None,
            first_verified: false,
            collision_requested: false,
            collision_verified: false,
            newer_edit_while_pending: false,
            deferred_for_recovery: false,
        })
    }
    pub(super) fn start_first(
        &mut self,
        owner: &LiveCanvas,
        reference: &Reference,
        worker: &GpuWorker,
    ) -> Result<()> {
        if owner.state().doc_revision != 1 {
            return Err("copy fixture must pin committed rev1".into());
        }
        self.expected = Some(reference.cpu.snapshot().rgba8(520 * 260 * 4)?);
        let token = self.copy.request(owner.snapshot(), self.path.clone())?;
        if token.document != 7 || token.revision != 1 || token.request != 1 {
            return Err("wrong copy request identity".into());
        }
        self.copy.refresh(worker)?;
        Ok(())
    }
    pub(super) fn poll(&mut self, owner: &LiveCanvas, worker: &GpuWorker) -> Result<()> {
        if owner.state().doc_revision >= 2 && self.copy.is_pending() && !self.first_verified {
            self.newer_edit_while_pending = true;
        }
        self.copy.poll(worker)?;
        Ok(())
    }
    pub(super) fn refresh(&mut self, owner: &LiveCanvas, worker: &GpuWorker) -> Result<()> {
        if !self.first_verified {
            if let Some(receipt) = self.copy.last_receipt() {
                if receipt.token.document != 7
                    || receipt.token.revision != 1
                    || receipt.token.target != self.path
                    || receipt.result.is_err()
                {
                    return Err(format!("first PSD receipt: {receipt:?}").into());
                }
                self.verify_file()?;
                self.first_verified = true;
                if owner.durability().saved.is_some() {
                    return Err("compatibility copy marked document saved".into());
                }
            }
        }
        if self.first_verified && !self.collision_requested && owner.state().doc_revision == 2 {
            self.deferred_for_recovery = worker.capture_pending();
            let token = self.copy.request(owner.snapshot(), self.path.clone())?;
            if token.revision != 2 || token.request != 2 {
                return Err("wrong collision request identity".into());
            }
            self.collision_requested = true;
        }
        self.copy.refresh(worker)?;
        if self.collision_requested && !self.collision_verified {
            if let Some(receipt) = self.copy.last_receipt() {
                if receipt.token.revision != 2
                    || receipt.token.request != 2
                    || receipt.result.is_ok()
                {
                    return Err("existing PSD must not be overwritten".into());
                }
                self.verify_file()?;
                self.collision_verified = true;
            }
        }
        Ok(())
    }
    fn verify_file(&self) -> Result<()> {
        sutu_native_storage::verify_generated_psd_copy(
            &self.path,
            CanvasSize::new(520, 260)?,
            self.expected.as_deref().ok_or("missing reference")?,
            16 * 1024 * 1024,
        )?;
        Ok(())
    }
    pub(super) fn finished(&self) -> bool {
        self.collision_verified && !self.copy.is_pending()
    }
    pub(super) fn verify(mut self, owner: &LiveCanvas) -> Result<()> {
        if !self.finished()
            || !self.newer_edit_while_pending
            || owner.durability().saved.is_some()
            || owner.durability().recoverable != Some(4)
        {
            return Err("wrong copy/recovery final state".into());
        }
        self.verify_file()?;
        self.copy.begin_shutdown();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while !self.copy.is_finished() {
            if std::time::Instant::now() > deadline {
                return Err("copy writer shutdown timeout".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(1));
        }
        println!("PASS live PSD copy: exported_rev=1 committed=4 recoverable=4 saved=None edit_advanced_while_copy_pending=true collision_rev2_rejected=true old_file_exact_rgba8=540800 second_request_deferred_for_recovery={} no_visible_window=true",self.deferred_for_recovery);
        Ok(())
    }
}
