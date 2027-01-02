//! Hidden validation only; the product uses the asynchronous file worker.
//! The native oracle captures exact pinned F16 root rather than RGBA8.
use super::super::save_as::SaveAs;
use super::{Application, GpuWorker, HiddenProbe, Result};
use sutu_native_storage::recovery::{read_recovery, RecoveryImage};
pub(super) enum Expected {
    Psd(Vec<sutu_native_storage::NativeRasterLayer>),
    Native(Box<RecoveryImage>),
}
pub(super) fn capture(owner: &Application, gpu: &GpuWorker) -> Result<Expected> {
    let root = owner.live.snapshot();
    let target = &owner.save_as.as_ref().ok_or("missing save target")?.target;
    if !crate::live_psd_copy::is_native_snapshot_target(target) {
        return Ok(Expected::Psd(super::super::probe_input::readback_layers(
            gpu, &root,
        )?));
    }
    let id = gpu.next_capture_id()?;
    gpu.dispatch_capture(sutu_native_gpu::RecoveryCaptureRequest {
        id,
        root: root.clone(),
        budget: owner.recovery.budget(),
    })?;
    let deadline = std::time::Instant::now()
        + std::time::Duration::from_secs(
            if owner.recovery.budget().max_raw_bytes > 128 * 1024 * 1024 {
                120
            } else {
                20
            },
        );
    loop {
        if let Some(completion) = gpu.poll_capture()? {
            if completion.key.id != id
                || completion.key.document != root.document()
                || completion.key.revision != root.revision()
            {
                return Err("native diagnostic expected capture identity mismatch".into());
            }
            return Ok(Expected::Native(Box::new(completion.result?)));
        }
        if std::time::Instant::now() > deadline {
            return Err("native diagnostic capture timeout".into());
        }
        std::thread::sleep(std::time::Duration::from_millis(1));
    }
}
pub(super) fn expected_saved(
    probe: &HiddenProbe,
    owner: &Application,
    baseline: u64,
) -> Result<Option<u64>> {
    if owner.native_saved_target.is_some() {
        return Ok(Some(baseline + 1));
    }
    let expected = if owner.opened.is_some() {
        if !probe.open_verified && !probe.new_verified {
            return Err("missing initial imported/new frame certificate".into());
        }
        Some(
            if owner
                .save_as
                .as_ref()
                .is_some_and(|s| s.target.file_name().is_some_and(|n| n != "collision.psd"))
            {
                1
            } else {
                0
            },
        )
    } else {
        None
    };
    Ok(expected)
}
fn verify_native(
    probe: &HiddenProbe,
    owner: &Application,
    save: &SaveAs,
    receipt: &crate::CopyReceipt,
    baseline: u64,
) -> Result<()> {
    let Some(Expected::Native(expected)) = probe.save_expected.as_ref() else {
        return Err("missing native pinned root oracle".into());
    };
    if receipt.token.document != expected.head.document
        || receipt.token.revision != baseline + 1
        || receipt.result.is_err()
        || receipt.written_source.is_some()
        || receipt
            .written_native
            .as_ref()
            .is_none_or(|native| native.head != expected.head)
        || owner.native_saved_target.as_ref() != Some(&save.target)
        || owner.opened.is_some()
        || owner.live.durability().saved != Some(baseline + 1)
        || owner.live.durability().committed != baseline + 2
    {
        return Err(format!("native Save As receipt/owner mismatch: {receipt:?}").into());
    }
    let reopened = read_recovery(&save.target, owner.recovery.budget())?
        .ok_or("missing saved native snapshot")?;
    if reopened != **expected {
        return Err("native target differs from pinned exact GPU oracle".into());
    }
    println!("PASS actual application native Save As: saved={} committed={} exact {} F16 tiles, {}dpi, later stroke unsaved",baseline+1,baseline+2,reopened.tiles.len(),reopened.head.profile.dpi());
    Ok(())
}

pub(super) fn verify(
    probe: &HiddenProbe,
    owner: &Application,
    baseline: u64,
    expected_saved: Option<u64>,
) -> Result<()> {
    if let Some(save) = owner.save_as.as_ref() {
        let receipt = owner
            .copy
            .as_ref()
            .and_then(|copy| copy.last_receipt())
            .ok_or("missing Save As receipt")?;
        if crate::live_psd_copy::is_native_snapshot_target(&save.target) {
            verify_native(probe, owner, save, receipt, baseline)?;
        } else if save
            .target
            .file_name()
            .is_some_and(|n| n == "collision.psd")
        {
            let target_retained = if probe.new_verified {
                owner.opened.is_none() && expected_saved.is_none()
            } else {
                owner.opened.as_ref().is_some_and(|opened| {
                    opened
                        .source
                        .path()
                        .file_name()
                        .is_some_and(|n| n == "source.psd")
                }) && expected_saved == Some(0)
            };
            if receipt.token.revision != 1
                || receipt.result.is_ok()
                || receipt.written_source.is_some()
                || !target_retained
                || owner.live.durability().saved != expected_saved
                || std::fs::read(&save.target)? != b"external target"
            {
                return Err("failed Save As changed saved target, source or existing file".into());
            }
            println!("PASS Save As collision: prior target unchanged; saved={expected_saved:?}, committed=2, existing destination untouched");
        } else {
            if receipt.token.revision != 1
                || receipt.token.document != 7
                || receipt.token.save_as_profile.is_none()
                || receipt.result.is_err()
                || receipt
                    .written_source
                    .as_ref()
                    .is_none_or(|source| source.path() != save.target)
                || owner
                    .opened
                    .as_ref()
                    .is_none_or(|opened| opened.source.path() != save.target)
                || owner.live.durability().saved != Some(1)
                || owner.live.durability().committed != 2
            {
                return Err(
                    format!("Save As did not establish expected new target: {receipt:?}").into(),
                );
            }
            let Some(Expected::Psd(expected)) = probe.save_expected.as_ref() else {
                return Err("missing pinned PSD Save As reference".into());
            };
            let expected = expected.as_slice();
            let target = sutu_native_storage::open_native_raster_psd(
                &save.target,
                32 * 1024 * 1024,
                32 * 1024 * 1024,
            )?;
            if target.layers != expected
                || target.size != owner.live.snapshot().size()
                || Some(target.dpi) != receipt.token.save_as_profile.map(|p| p.dpi())
            {
                return Err("saved target did not match pinned ordered layer oracle".into());
            }
            println!("PASS actual application Save As: saved=1 committed=2 recoverable=2 target_changed=true full_rev1_rgba8_exact={} layers={} newer_edit_still_unsaved=true",expected.iter().map(|v|v.rgba8.len()).sum::<usize>(),expected.len());
        }
    }

    Ok(())
}
