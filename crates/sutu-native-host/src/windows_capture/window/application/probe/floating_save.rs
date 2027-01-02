//! Hidden production application Save key proof. Synthetic input only.
use super::{
    super::{lifetime::PICK_SAVE_AS_PROBE, save_picker::SaveFlow, startup::StartupSource, Event},
    save_proof::{self, Expected},
    *,
};
use crate::CanvasCommand;
use std::path::Path;
use sutu_native_storage::recovery::{read_recovery, RecoveryBudget};
use windows::Win32::UI::Input::Pointer::{
    POINTER_FLAG_DOWN, POINTER_FLAG_INCONTACT, POINTER_FLAG_UP, POINTER_FLAG_UPDATE,
};

#[derive(Default)]
pub(in crate::windows_capture::window::application) struct FloatingSaveProof {
    stage: u8,
    expected: Vec<u8>,
    first_file: Vec<u8>,
}

fn command(owner: &mut Application, gpu: &GpuWorker, command: CanvasCommand) -> Result<()> {
    if let Some(error) = owner.live.local_command(gpu, command)? {
        return Err(format!("floating Save command rejected: {error:?}").into());
    }
    Ok(())
}

fn ready(owner: &Application, gpu: &GpuWorker, rev: u64) -> bool {
    owner.live.durability().committed == rev
        && !owner.live.state().drawing
        && owner.live.display_idle()
        && !owner.recovery.is_pending()
        && !gpu.capture_pending()
}

fn drag(
    owner: &mut Application,
    gpu: &GpuWorker,
    ctx: &Context,
    frame: u32,
    from: [f32; 2],
    to: [f32; 2],
) -> Result<[i32; 2]> {
    let view = owner.live.geometry().input_viewport();
    let screen = |p: [f32; 2]| {
        [
            (view.physical_origin_x + p[0] * view.physical_per_document_pixel).round() as i32,
            (view.physical_origin_y + p[1] * view.physical_per_document_pixel).round() as i32,
        ]
    };
    for (index, message, flags, pos, pressure) in [
        (
            0,
            WM_POINTERDOWN,
            POINTER_FLAG_DOWN.0 | POINTER_FLAG_INCONTACT.0,
            from,
            Some(1024),
        ),
        (
            1,
            WM_POINTERUPDATE,
            POINTER_FLAG_UPDATE.0 | POINTER_FLAG_INCONTACT.0,
            to,
            Some(1024),
        ),
        (2, WM_POINTERUP, POINTER_FLAG_UP.0, to, None),
    ] {
        let mut p = fixture()[0].1[0];
        p.frame = frame + index;
        p.time_ms = p.frame;
        p.performance_ticks = u64::from(p.frame) * 1000;
        p.flags = flags;
        p.pressure = pressure;
        let [x, y] = screen(pos);
        p.screen_x = x;
        p.raw_screen_x = x;
        p.screen_y = y;
        p.raw_screen_y = y;
        if owner
            .live
            .accept(gpu, ctx.epoch.get(), batch(message, vec![p]))?
            == 0
        {
            return Err("floating Save fixture point not admitted".into());
        }
    }
    let t = owner.live.state().transform.ok_or("floating Move absent")?;
    if !t.move_only || t.dragging {
        return Err("floating Move not ready for Save".into());
    }
    let [a, b] = [screen(from), screen(to)];
    let expected = std::array::from_fn(|i| {
        ((f64::from(b[i] - a[i]) / f64::from(view.physical_per_document_pixel)) + 0.5).floor()
            as i32
    });
    if [t.settings.dx, t.settings.dy] != expected || expected == [0, 0] {
        return Err("floating Save fixture offset differs".into());
    }
    Ok(expected)
}
fn shifted(before: &[u8], size: sutu_native_engine::CanvasSize, [dx, dy]: [i32; 2]) -> Vec<u8> {
    let (w, h) = (size.width() as i32, size.height() as i32);
    let mut result = vec![0; before.len()];
    for y in 0..h {
        for x in 0..w {
            if (0..w).contains(&(x + dx)) && (0..h).contains(&(y + dy)) {
                let a = ((y * w + x) * 4) as usize;
                let b = (((y + dy) * w + x + dx) * 4) as usize;
                result[b..b + 4].copy_from_slice(&before[a..a + 4]);
            }
        }
    }
    result
}
impl FloatingSaveProof {
    pub(in crate::windows_capture::window::application) fn for_target(path: &Path) -> Option<Self> {
        path.file_name()
            .is_some_and(|v| v == "floating-move.sutr")
            .then(Self::default)
    }

    pub(super) fn advance(
        &mut self,
        owner: &mut Application,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
    ) -> Result<()> {
        let target = owner
            .save_as
            .as_ref()
            .ok_or("missing floating Save fixture target")?
            .target
            .clone();
        match self.stage {
            0 if owner.started && ready(owner, gpu, 0) => {
                admit_fixture(&mut owner.live, gpu, ctx, 0..3)?;
                self.stage = 1;
            }
            1 if ready(owner, gpu, 1) => {
                command(owner, gpu, CanvasCommand::SelectAll)?;
                command(owner, gpu, CanvasCommand::Move)?;
                self.stage = 2;
            }
            2 if ready(owner, gpu, 2) => {
                let before = gpu.readback_for_validation(owner.live.snapshot())?;
                if before.iter().all(|&b| b == 0) {
                    return Err("missing stroke fixture".into());
                }
                let delta = drag(owner, gpu, ctx, 30, [100., 80.], [112., 85.])?;
                self.expected = shifted(&before, owner.live.snapshot().size(), delta);
                // Exercise the production event, then cancel before any GPU
                // result can be consumed. The Move still must publish once.
                owner.event(Event::PickSaveAs(ctx.epoch.get(), false), hwnd, ctx, gpu)?;
                if !matches!(owner.save_picker, Some(SaveFlow::Anchoring(_)))
                    || ctx.input.get()
                    || owner.live.durability().committed != 2
                    || target.exists()
                {
                    return Err("Save key opened chooser or wrote pre-anchor root".into());
                }
                owner.event(Event::Cancel, hwnd, ctx, gpu)?;
                if owner.file_picker_pending() || !ctx.input.get() || target.exists() {
                    return Err("cancelled pending Save was not retired".into());
                }
                self.stage = 3;
            }
            3 if ready(owner, gpu, 3) => {
                let actual = gpu.readback_for_validation(owner.live.snapshot())?;
                if actual != self.expected || target.exists() || owner.live.state().undo != 3 {
                    return Err("cancelled Save lost or duplicated accepted Move".into());
                }
                println!("PASS floating Move save cancellation: committed=3, original Save target absent, move pixels exact, input restored");
                let delta = drag(owner, gpu, ctx, 40, [160., 90.], [167., 101.])?;
                self.expected = shifted(&actual, owner.live.snapshot().size(), delta);
                // Actual hidden HWND translates the same PickSaveAs event the
                // Ctrl+S shortcut uses; repeated requests must not duplicate.
                post(hwnd, PICK_SAVE_AS_PROBE, 1)?;
                post(hwnd, PICK_SAVE_AS_PROBE, 1)?;
                self.stage = 4;
            }
            4 if ready(owner, gpu, 4)
                && !owner.file_picker_pending()
                && !owner.copy_pending()
                && !owner.live.durability().save_pending =>
            {
                if owner.live.durability().saved != Some(4)
                    || owner.live.state().undo != 4
                    || gpu.readback_for_validation(owner.live.snapshot())? != self.expected
                {
                    return Err(format!(
                        "floating Move was not saved from anchored revision: {:?}",
                        owner.copy_status
                    )
                    .into());
                }
                let Expected::Native(expected) = save_proof::capture(owner, gpu)? else {
                    return Err("expected native finite precision snapshot".into());
                };
                let image =
                    read_recovery(&target, owner.recovery.budget())?.ok_or("saved image absent")?;
                if image != *expected || image.head.revision != 4 {
                    return Err(
                        "saved F16 and selection state differ from pinned post-Move root".into(),
                    );
                }
                println!("PASS Ctrl+S floating Move: saved=4, undo=4, {} RGBA bytes exact against translation, {} F16 tiles and selection exact after save/reopen; repeated Save suppressed",self.expected.len(),image.tiles.len());
                // This time the committed root is already clean, but the
                // next floating Move is dirty even before publication. A
                // normal Ctrl+S must not take the no-new-edits early exit.
                self.first_file = std::fs::read(&target)?;
                let new = target.with_file_name("floating-move-clean.sutr");
                owner.save_as = Some(super::super::save_as::SaveAs::new(new));
                let delta = drag(owner, gpu, ctx, 50, [160., 90.], [175., 96.])?;
                self.expected = shifted(&self.expected, owner.live.snapshot().size(), delta);
                if owner.live.durability().has_unsaved_changes() {
                    return Err("clean-root Move fixture unexpectedly dirty before anchor".into());
                }
                post(hwnd, PICK_SAVE_AS_PROBE, 1)?;
                self.stage = 5;
            }
            5 if ready(owner, gpu, 5)
                && !owner.file_picker_pending()
                && !owner.copy_pending()
                && !owner.live.durability().save_pending =>
            {
                if owner.live.durability().saved != Some(5)
                    || owner.live.state().undo != 5
                    || gpu.readback_for_validation(owner.live.snapshot())? != self.expected
                    || std::fs::read(target.with_file_name("floating-move.sutr"))?
                        != self.first_file
                {
                    return Err(
                        "clean-root floating Save lost edits or modified original file".into(),
                    );
                }
                let Expected::Native(expected) = save_proof::capture(owner, gpu)? else {
                    return Err("expected native finite precision snapshot".into());
                };
                let image = read_recovery(&target, owner.recovery.budget())?
                    .ok_or("second saved image absent")?;
                if image != *expected || image.head.revision != 5 {
                    return Err("clean-root post-Move Save differs from pinned root".into());
                }
                println!("PASS Ctrl+S on clean committed root with a floating Move: new revision 5 saved, first native target byte exact, second snapshot/selection exact");
                post(hwnd, WM_CLOSE, 0)?;
                self.stage = 6;
            }
            _ => {}
        }
        Ok(())
    }

    pub(super) fn verify(&self, owner: &Application, hwnd: HWND) -> Result<()> {
        if self.stage != 6
            || owner.live.durability().saved != Some(5)
            || owner.live.durability().recoverable != Some(5)
            || unsafe { IsWindowVisible(hwnd).as_bool() }
        {
            return Err("floating Move Save/Close final state mismatch".into());
        }
        Ok(())
    }
}

#[test]
#[ignore = "actual hidden HWND and GPU; synthetic input, no physical pen"]
fn actual_floating_move_save_key_anchors_and_reopens_exact() -> Result<()> {
    let dir = std::env::temp_dir().join(format!(
        "sutu-native-floating-save-{}-{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)?
            .as_nanos()
    ));
    std::fs::create_dir(&dir)?;
    let recovery = dir.join("canvas.sqlite");
    let target = dir.join("floating-move.sutr");
    let outcome = run(
        recovery.clone(),
        true,
        None,
        None,
        Some(StartupSource::NewNative(
            sutu_native_protocol::NewNativeSpec {
                width: 520,
                height: 260,
                dpi: 72,
            },
        )),
        Some(target.clone()),
        NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        },
    )
    .and_then(|()| {
        let saved = read_recovery(
            &dir.join("floating-move-clean.sutr"),
            RecoveryBudget::default(),
        )?
        .ok_or("second save target did not reopen after shutdown")?;
        let journal = read_recovery(&recovery, RecoveryBudget::default())?
            .ok_or("recovery did not reopen after shutdown")?;
        if saved != journal || saved.head.revision != 5 {
            return Err("post-shutdown Saved/Recovery differ".into());
        }
        println!("PASS floating Move saved target and recovery exact after both workers shutdown");
        Ok(())
    });
    for name in [
        "canvas.sqlite",
        "canvas.sqlite-wal",
        "canvas.sqlite-shm",
        "canvas.sqlite-journal",
        "floating-move.sutr",
        "floating-move.sutr-wal",
        "floating-move.sutr-shm",
        "floating-move.sutr-journal",
        "floating-move-clean.sutr",
        "floating-move-clean.sutr-wal",
        "floating-move-clean.sutr-shm",
        "floating-move-clean.sutr-journal",
    ] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    let _ = std::fs::remove_dir(&dir);
    outcome
}
