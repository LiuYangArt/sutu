//! Hidden fixture and assertions, separate from native application scheduling.
use super::super::worker_probe::{batch, fixture};
use super::lifetime::{post, run, CANCEL, CONFIRM};
use super::probe_input::{
    admit_fixture, panel_brush_ready, panel_brush_ready_mode, EraseWindowProof,
};
use super::{
    Application, CloseState, Context, GpuWorker, PanelLaunch, RecoveryBudget, Result, HWND,
};
use crate::windows_capture::{
    NativeBrushMode, NativeInputBackend, NativePaintMode, PointerAdapter,
};
use sutu_input::types::{InputPhaseV3, InputSourceV3};
use windows::Win32::UI::WindowsAndMessaging::*;
mod camera;
#[cfg(feature = "gpu-psd-copy")]
mod psd_fixture;
mod shortcut;
mod wintab_pan;
#[cfg(feature = "gpu-psd-copy")]
use psd_fixture::{open_fixture_layers, open_fixture_pixels};
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Probe {
    Start,
    WinTabHeld,
    WinTabCancelled,
    First,
    Cancelled,
    CopyRequested,
    Resizing,
    Second,
    Finished,
}
pub(super) struct HiddenProbe {
    pub(super) layer_probe: bool,
    phase: Probe,
    erase: EraseWindowProof,
    retired_wintab: Option<u64>,
    shortcut_stage: u8,
    camera: camera::CameraProof,
    wintab_pan: wintab_pan::WinTabPanProof,
    #[cfg(feature = "gpu-psd-copy")]
    open_verified: bool,
    #[cfg(feature = "gpu-psd-copy")]
    save_expected: Option<Vec<sutu_native_storage::NativeRasterLayer>>,
    #[cfg(feature = "gpu-ora-copy")]
    ora_expected: Option<sutu_native_storage::NativeRasterOra>,
    #[cfg(feature = "gpu-psd-copy")]
    new_verified: bool,
}
impl Default for HiddenProbe {
    fn default() -> Self {
        Self {
            phase: Probe::Start,
            erase: Default::default(),
            retired_wintab: None,
            shortcut_stage: 0,
            camera: Default::default(),
            wintab_pan: Default::default(),
            layer_probe: false,
            #[cfg(feature = "gpu-psd-copy")]
            open_verified: false,
            #[cfg(feature = "gpu-psd-copy")]
            save_expected: None,
            #[cfg(feature = "gpu-ora-copy")]
            ora_expected: None,
            #[cfg(feature = "gpu-psd-copy")]
            new_verified: false,
        }
    }
}
impl HiddenProbe {
    pub(super) fn advance(
        &mut self,
        owner: &mut Application,
        hwnd: HWND,
        ctx: &Context,
        gpu: &GpuWorker,
        has_panel: bool,
        has_export: bool,
    ) -> Result<()> {
        let baseline = owner
            .restored
            .as_ref()
            .map_or(0, |origin| origin.head.revision);
        if self.phase == Probe::Start && owner.started {
            if let Some(origin) = &owner.restored {
                origin.validate_root(&owner.live.snapshot())?;
                if owner.live.state().undo != 0
                    || owner.live.state().redo != 0
                    || owner.live.durability().saved.is_some()
                    || owner.live.durability().recoverable != Some(baseline)
                {
                    return Err("Restored startup created history, a saved receipt, or enabled input before baseline recovery".into());
                }
                println!("PASS restored/imported baseline: fresh document, source rev{baseline}, profile/layers/watermark preserved, zero history, saved=None, new exact recovery baseline before input");
            }
        }
        #[cfg(feature = "gpu-psd-copy")]
        if self.phase == Probe::Start && owner.opened.is_some() && !self.open_verified {
            if !owner.started
                || owner.recovery.is_pending()
                || !owner.live.display_idle()
                || gpu.capture_pending()
            {
                return Ok(());
            }
            let frame = owner
                .live
                .submitted()
                .ok_or("imported root not submitted")?;
            if frame.revision != 0
                || frame.preview.is_some()
                || frame.draws == 0
                || owner.live.durability().saved != Some(0)
                || owner.live.state().undo != 0
            {
                return Err("imported root did not reach clean editable initial frame".into());
            }
            let actual = super::probe_input::readback_layers(gpu, &owner.live.snapshot())?;
            let expected = if actual.len() > 1 {
                open_fixture_layers()
            } else {
                vec![sutu_native_storage::NativeRasterLayer {
                    blend: sutu_native_engine::LayerBlend::Normal,
                    name: "Brush 画稿".into(),
                    opacity: 255,
                    visible: true,
                    rgba8: open_fixture_pixels(),
                }]
            };
            if actual != expected {
                return Err("opened GPU source layers differ".into());
            }
            self.open_verified = true;
            println!("PASS native PSD open: first committed root rev0; saved=Some(0); exact RGBA8 bytes={} across {} layers; no history",actual.iter().map(|v|v.rgba8.len()).sum::<usize>(),actual.len());
        }
        #[cfg(feature = "gpu-psd-copy")]
        if self.phase == Probe::Start
            && owner.opened.is_none()
            && owner.save_as.is_some()
            && !self.new_verified
        {
            if !owner.started
                || owner.recovery.is_pending()
                || !owner.live.display_idle()
                || gpu.capture_pending()
            {
                return Ok(());
            }
            if owner.live.durability().saved.is_some()
                || owner.live.state().undo != 0
                || gpu
                    .readback_for_validation(owner.live.snapshot())?
                    .iter()
                    .any(|&v| v != 0)
            {
                return Err("new declared PSD incorrectly saved or nonblank".into());
            }
            self.new_verified = true;
            println!(
                "PASS new declared PSD8: empty editable root rev0, no saved target or history"
            );
        }
        #[cfg(feature = "gpu-psd-copy")]
        let has_save = owner.save_as.is_some();
        #[cfg(not(feature = "gpu-psd-copy"))]
        let has_save = false;
        if !self.shortcut_ready(owner, hwnd, ctx, has_panel, has_export, has_save)? {
            return Ok(());
        }
        if self.phase == Probe::Start
            && self.shortcut_stage == 4
            && !self.camera.advance(owner, hwnd, ctx, gpu)?
        {
            return Ok(());
        }
        if self.phase == Probe::Start
            && owner.started
            && ctx.backend == NativeInputBackend::WinTab
            && matches!(ctx.brush, NativeBrushMode::Reference)
            && !has_panel
            && !has_export
            && !has_save
            && owner.restored.is_none()
            && !self.wintab_pan.advance(owner, hwnd, ctx, gpu)?
        {
            return Ok(());
        }
        if !self
            .erase
            .checkpoint(owner, gpu, self.phase, self.layer_probe)?
        {
            return Ok(());
        }
        match (self.phase, owner.close.state()) {
            (Probe::Start, CloseState::Open)
                if ctx.backend == NativeInputBackend::WinTab && owner.started =>
            {
                admit_fixture(&mut owner.live, gpu, ctx, 0..1)?;
                self.phase = Probe::WinTabHeld;
            }
            (Probe::WinTabHeld, CloseState::Open) if owner.live.state().drawing => {
                let stream = ctx.wintab.get().ok_or("missing synthetic stream")?;
                let generation = stream.generation();
                self.retired_wintab = Some(generation);
                stream.cancel(generation);
                self.phase = Probe::WinTabCancelled;
            }
            (Probe::WinTabCancelled, CloseState::Open) if !owner.live.state().drawing => {
                let stream = ctx.wintab.get().ok_or("missing synthetic stream")?;
                let retired = self.retired_wintab.ok_or("missing retired generation")?;
                if stream.generation() == retired
                    || owner.live.state().doc_revision != 0
                    || !owner
                        .capture_warning
                        .as_deref()
                        .is_some_and(|v| v.contains("discontinuity"))
                {
                    return Err("WinTab canceled prefix was not fenced".into());
                }
                // This is an explicit V3 fixture, not an OS pen injection.
                // A retired tail cannot be accepted and an outside Down may not
                // start painting when the contact moves into the canvas.
                let origin = owner.live.geometry().placement().screen_origin;
                let mut converter = PointerAdapter::default();
                let mut point = converter
                    .accept(batch(fixture()[0].0, fixture()[0].1.clone()))
                    .map_err(|e| format!("{e:?}"))?
                    .remove(0);
                point.source = InputSourceV3::WinTab;
                point.stroke_id = 90;
                point.phase = InputPhaseV3::Up;
                stream.push(retired, point.clone());
                point.stroke_id = 91;
                point.phase = InputPhaseV3::Down;
                point.x_px = origin[0] - 30.;
                point.y_px = origin[1] + 100.;
                stream.push(stream.generation(), point.clone());
                point.phase = InputPhaseV3::Move;
                point.host_time_us += 1;
                point.x_px = origin[0] + 50.;
                stream.push(stream.generation(), point.clone());
                point.phase = InputPhaseV3::Up;
                point.host_time_us += 1;
                stream.push(stream.generation(), point);
                admit_fixture(&mut owner.live, gpu, ctx, 0..3)?;
                post(hwnd, WM_CLOSE, 0)?;
                post(hwnd, WM_CLOSE, 0)?;
                self.phase = Probe::First;
            }
            (Probe::Start, CloseState::Open)
                if owner.started && (!has_panel || panel_brush_ready(&owner.live.state())) =>
            {
                if self.layer_probe
                    && (owner.live.state().doc_revision != 3
                        || owner.live.state().layer_count != 2
                        || owner.live.state().active_layer == 1)
                {
                    return Err(
                        "streamed native layer operations not established before drawing".into(),
                    );
                }
                admit_fixture(&mut owner.live, gpu, ctx, 0..3)?;
                post(hwnd, WM_CLOSE, 0)?;
                post(hwnd, WM_CLOSE, 0)?;
                self.phase = Probe::First;
            }
            (Probe::First, CloseState::Choose { revision })
                if revision == baseline + if self.layer_probe { 4 } else { 1 } =>
            {
                post(hwnd, WM_KEYDOWN, CANCEL)?;
                self.phase = Probe::Cancelled;
            }
            #[cfg(feature = "gpu-psd-copy")]
            (Probe::Cancelled, CloseState::Open) if has_save => {
                // Diagnostic-only independent readback of the exact pinned
                // rev1 before initiating SaveAs, never done by the live path.
                if !owner.live.display_idle()
                    || owner.recovery.is_pending()
                    || gpu.capture_pending()
                {
                    return Ok(());
                }
                self.save_expected = Some(super::probe_input::readback_layers(
                    gpu,
                    &owner.live.snapshot(),
                )?);
                super::save_as::post_probe_save(hwnd, owner.mode.brush.is_class_a())?;
                self.phase = Probe::CopyRequested;
            }
            (Probe::Cancelled, CloseState::Open) if has_export => {
                #[cfg(feature = "gpu-ora-copy")]
                if owner
                    .copy_target
                    .as_ref()
                    .is_some_and(|p| crate::live_psd_copy::is_ora_target(p))
                {
                    if !owner.live.display_idle()
                        || owner.recovery.is_pending()
                        || gpu.capture_pending()
                    {
                        return Ok(());
                    }
                    self.ora_expected = Some(super::ora_import::capture_export_reference(
                        gpu,
                        &owner.live.snapshot(),
                    )?);
                }

                #[cfg(feature = "gpu-psd-copy")]
                post(hwnd, WM_KEYDOWN, super::lifetime::EXPORT_COPY)?;
                self.phase = Probe::CopyRequested;
            }
            (Probe::Cancelled, CloseState::Open) | (Probe::CopyRequested, CloseState::Open)
                if !(has_export || has_save) || owner.copy_pending() =>
            {
                unsafe {
                    SetWindowPos(
                        hwnd,
                        HWND(0),
                        0,
                        0,
                        700,
                        500,
                        SWP_NOMOVE | SWP_NOZORDER | SWP_NOACTIVATE,
                    )?;
                }
                self.phase = Probe::Resizing;
            }
            (Probe::Resizing, CloseState::Open) if owner.live.geometry().revision() > 1 => {
                admit_fixture(&mut owner.live, gpu, ctx, 3..6)?;
                post(hwnd, WM_CLOSE, 0)?;
                post(hwnd, WM_CLOSE, 0)?;
                self.phase = Probe::Second;
            }
            (Probe::Second, CloseState::Choose { revision })
                if revision == baseline + if self.layer_probe { 5 } else { 2 } =>
            {
                post(hwnd, WM_KEYDOWN, CONFIRM)?;
                self.phase = Probe::Finished;
            }
            _ => {}
        }
        Ok(())
    }
    pub(super) fn verify(
        &self,
        owner: &Application,
        hwnd: HWND,
        has_panel: bool,
        has_export: bool,
    ) -> Result<()> {
        #[cfg(feature = "gpu-psd-copy")]
        let expected_saved = if owner.opened.is_some() {
            if !self.open_verified && !self.new_verified {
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
        #[cfg(not(feature = "gpu-psd-copy"))]
        let expected_saved = None;
        let baseline = owner
            .restored
            .as_ref()
            .map_or(0, |origin| origin.head.revision);
        let edit_count = if self.layer_probe { 5 } else { 2 };
        let final_revision = baseline + edit_count;
        if self.phase != Probe::Finished
            || owner.live.durability().recoverable != Some(final_revision)
            || owner.live.durability().saved != expected_saved
            || owner.live.state().undo != edit_count as usize
            || owner.live.geometry().revision() <= 1
            || (has_panel && !panel_brush_ready_mode(&owner.live.state(), self.layer_probe))
            || unsafe { IsWindowVisible(hwnd).as_bool() }
        {
            return Err("hidden native application close state mismatch".into());
        }
        #[cfg(feature = "gpu-psd-copy")]
        if let Some(save) = owner.save_as.as_ref() {
            let receipt = owner
                .copy
                .as_ref()
                .and_then(|copy| copy.last_receipt())
                .ok_or("missing Save As receipt")?;
            if save
                .target
                .file_name()
                .is_some_and(|n| n == "collision.psd")
            {
                let target_retained = if self.new_verified {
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
                    return Err(
                        "failed Save As changed saved target, source or existing file".into(),
                    );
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
                    return Err(format!(
                        "Save As did not establish expected new target: {receipt:?}"
                    )
                    .into());
                }
                let expected = self
                    .save_expected
                    .as_deref()
                    .ok_or("missing pinned Save As reference")?;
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
        #[cfg(feature = "gpu-psd-copy")]
        if has_export {
            let receipt = owner
                .copy
                .as_ref()
                .and_then(|c| c.last_receipt())
                .ok_or("missing application PSD copy receipt")?;
            if receipt.token.revision != baseline + 1
                || receipt.token.document != owner.live.snapshot().document()
                || receipt.result.is_err()
                || owner.live.durability().saved.is_some()
            {
                return Err(format!("wrong application copy receipt: {receipt:?}").into());
            }
            #[cfg(feature = "gpu-ora-copy")]
            if let Some(expected) = &self.ora_expected {
                super::ora_import::verify_export(&receipt.token.target, expected)?;
            }
            println!("PASS application copy command: copied_rev=1 final_rev=2 saved=None output_bytes={}",receipt.result.as_ref().unwrap().bytes);
        }
        if self.layer_probe {
            let root = owner.live.snapshot();
            if root.layer_count() != 2
                || root.layer_id() == sutu_native_engine::LayerId::BASE
                || root
                    .for_layer(sutu_native_engine::LayerId::BASE)?
                    .tile_count()
                    != 0
                || root.tile_count() == 0
                || !root
                    .layer_info()
                    .any(|v| super::probe_input::streamed_layer_matches(v, root.layer_id()))
            {
                return Err(
                    "native layer command target was not preserved during actual GPU strokes"
                        .into(),
                );
            }
            println!("PASS native streamed layer panel: layer addition+opacity+Dissolve via actual Slint commands, then 2 GPU strokes on selected layer; base untouched, durable rev5");
        }
        if owner.mode.brush.is_class_a() {
            if owner.live.state().round_brush.is_none_or(|v| {
                v.static_tip != matches!(owner.mode.brush, NativeBrushMode::StaticTip(_))
            }) {
                return Err("native Class A brush state disagrees with selected tip".into());
            }
            println!("PASS actual native Class A application used the selected brush path; immutable GPU owner and recovery final revision {final_revision}; synthetic input");
        }
        if self.retired_wintab.is_some() {
            println!("PASS WinTab-mode HWND: V3 stream wake, held prefix canceled, stale tail/outside contact ignored, two fresh GPU strokes; no actual tablet context");
        }
        println!("PASS native application HWND: two close intents deduplicated; Cancel resumed input; resize fence=true; exact recovery rev{final_revision}; saved={expected_saved:?}; undo={edit_count}; hidden=true");

        #[cfg(not(feature = "gpu-psd-copy"))]
        let _ = has_export;
        Ok(())
    }
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn run_hidden_layered_save_collision() -> Result<()> {
    run_hidden_inner(None, false, true, true, true, true)
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn run_hidden_layered_save_as() -> Result<()> {
    run_hidden_inner(None, false, true, true, false, true)
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn run_hidden_new_psd8_collision() -> Result<()> {
    run_hidden_inner(None, false, false, true, true, false)
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn run_hidden_new_psd8() -> Result<()> {
    run_hidden_inner(None, false, false, true, false, false)
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn run_hidden_save_collision() -> Result<()> {
    run_hidden_inner(None, false, true, true, true, false)
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn run_hidden_save_as() -> Result<()> {
    run_hidden_inner(None, false, true, true, false, false)
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn run_hidden_open() -> Result<()> {
    run_hidden_inner(None, false, true, false, false, false)
}
pub(super) fn run_hidden(launch: Option<PanelLaunch>, copy_enabled: bool) -> Result<()> {
    run_hidden_inner(launch, copy_enabled, false, false, false, false)
}
pub(super) fn run_hidden_wintab() -> Result<()> {
    run_hidden_with_mode(
        None,
        false,
        false,
        false,
        false,
        false,
        NativePaintMode {
            input: NativeInputBackend::WinTab,
            brush: NativeBrushMode::Reference,
        },
    )
}
pub(super) fn run_hidden_round(
    input: NativeInputBackend,
    launch: Option<PanelLaunch>,
) -> Result<()> {
    run_hidden_with_mode(
        launch,
        false,
        false,
        false,
        false,
        false,
        NativePaintMode {
            input,
            brush: NativeBrushMode::Round,
        },
    )
}
#[cfg(feature = "gpu-brush-assets")]
pub(super) fn run_hidden_static_tip(
    tip: sutu_native_engine::brush::StaticTip,
    launch: Option<PanelLaunch>,
    input: NativeInputBackend,
) -> Result<()> {
    run_hidden_with_mode(
        launch,
        false,
        false,
        false,
        false,
        false,
        NativePaintMode {
            input,
            brush: NativeBrushMode::StaticTip(tip),
        },
    )
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn run_hidden_round_psd8(layered: bool) -> Result<()> {
    run_hidden_with_mode(
        None,
        false,
        layered,
        true,
        false,
        layered,
        NativePaintMode {
            input: NativeInputBackend::Pointer,
            brush: NativeBrushMode::Round,
        },
    )
}
fn run_hidden_inner(
    launch: Option<PanelLaunch>,
    copy_enabled: bool,
    open_enabled: bool,
    save_enabled: bool,
    save_collision: bool,
    layered: bool,
) -> Result<()> {
    run_hidden_with_mode(
        launch,
        copy_enabled,
        open_enabled,
        save_enabled,
        save_collision,
        layered,
        NativePaintMode::default(),
    )
}
fn run_hidden_with_mode(
    launch: Option<PanelLaunch>,
    copy_enabled: bool,
    open_enabled: bool,
    save_enabled: bool,
    save_collision: bool,
    layered: bool,
    mode: NativePaintMode,
) -> Result<()> {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now().duration_since(UNIX_EPOCH)?.as_nanos();
    let dir = std::env::temp_dir().join(format!(
        "sutu-native-window-proof-{}-{n}",
        std::process::id()
    ));
    std::fs::create_dir(&dir)?;
    let path = dir.join("canvas.sqlite");
    let export = copy_enabled.then(|| dir.join("copy.psd"));
    #[cfg(feature = "gpu-psd-copy")]
    let source = if open_enabled {
        let source = dir.join("source.psd");
        if layered {
            sutu_native_storage::write_new_psd8_raster_document(
                &source,
                sutu_native_engine::CanvasSize::new(1024, 768)?,
                180,
                &open_fixture_layers(),
                32 * 1024 * 1024,
            )?;
        } else {
            sutu_native_storage::write_new_psd8_document(
                &source,
                sutu_native_engine::CanvasSize::new(1024, 768)?,
                &open_fixture_pixels(),
                &sutu_native_storage::Psd8Profile {
                    dpi: 180,
                    layer_name: "Brush 画稿".into(),
                },
                16 * 1024 * 1024,
            )?;
        }
        Some((source.clone(), std::fs::read(source)?))
    } else {
        None
    };
    #[cfg(not(feature = "gpu-psd-copy"))]
    let source: Option<(std::path::PathBuf, Vec<u8>)> = None;
    #[cfg(not(feature = "gpu-psd-copy"))]
    let _ = (open_enabled, layered);
    let save_target = save_enabled.then(|| {
        dir.join(if save_collision {
            "collision.psd"
        } else {
            "saved.psd"
        })
    });
    if save_collision {
        std::fs::write(
            save_target.as_ref().ok_or("missing collision target")?,
            b"external target",
        )?;
    }
    let configured_round = launch.is_some() && mode.brush.is_class_a();
    let static_tip = matches!(mode.brush, NativeBrushMode::StaticTip(_));
    let layer_probe = launch.as_ref().is_some_and(|v| v.layer_probe);
    let result = run(
        path.clone(),
        true,
        launch,
        export,
        #[cfg(feature = "gpu-psd-copy")]
        source.as_ref().map(|pair| super::startup::StartupSource::Psd(pair.0.clone())),
        #[cfg(not(feature = "gpu-psd-copy"))]
        None,
        save_target,
        mode.clone(),
    )
    .and_then(|()| {
        if let Some((source, original)) = source {
            if std::fs::read(source)? != original {
                return Err("opened PSD source was modified".into());
            }
            println!(
                "PASS opened PSD source unchanged after editing and close; original file protected"
            );
        }
        #[cfg(feature = "gpu-psd-copy")]
        if save_enabled && !save_collision {
            let target=sutu_native_storage::open_native_raster_psd(&dir.join("saved.psd"),32*1024*1024,32*1024*1024)?;
            let dpi=if open_enabled {180}else{72};
            if target.dpi!=dpi {return Err("Save As DPI lost".into());}
            if layered {
                let original=open_fixture_layers();
                if target.layers.len()!=3 || target.layers[0]!=original[0] || target.layers[2]!=original[2] || target.layers[1].rgba8==original[1].rgba8 || target.layers[1].name!=original[1].name || target.layers[1].opacity!=original[1].opacity || !target.layers[1].visible {return Err("multi layer Save As lost untouched layers or active edit".into());}
            } else {
                let name=if open_enabled {"Brush 画稿"}else{"Layer 1"};
                if target.layers.len()!=1 || target.layers[0].name!=name || target.layers[0].rgba8.iter().all(|&v|v==0) || (open_enabled && target.layers[0].rgba8==open_fixture_pixels()) {return Err("Save As metadata or edits missing".into());}
            }
            println!("PASS reopened new PSD target after worker shutdown: DPI={dpi}, {} layer names/metadata and pixels",target.layers.len());
        }
        let image = sutu_native_storage::recovery::read_recovery(&path, RecoveryBudget::default())?
            .ok_or("no recovery")?;
        let final_revision=if layer_probe {5}else{2};
        if image.head.document != 7 || image.head.revision != final_revision || image.tiles.is_empty() || (layered && image.manifest.layers.len()!=3) {
            return Err("wrong final recovery".into());
        }
        let expected_profile=if open_enabled {sutu_native_engine::DocumentProfile::psd8(180)?} else if save_enabled {sutu_native_engine::DocumentProfile::psd8(72)?} else {sutu_native_engine::DocumentProfile::native()};
        if image.head.profile!=expected_profile {return Err("durable declared document profile differs".into());}
        if layer_probe && (image.manifest.layers.len()!=2 || image.tiles.keys().any(|key|key.layer!=image.manifest.active) || !image.manifest.layers.iter().any(|v|super::probe_input::streamed_layer_matches(v,image.manifest.active))) {
            return Err("streamed layer recovery lost selected layer or modified base".into());
        }
        if mode.brush.is_class_a() && !open_enabled {
            let mut ink = false;
            for data in image.tiles.values(){
                for pixel in data.as_chunks::<8>().0 {
                    if configured_round {
                        // Decode positive finite half bits independently of
                        // the renderer and validate actual premultiplied RGB,
                        // not merely that a coloured pixel is nonzero.
                        let raw = std::array::from_fn::<u16,4,_>(|i|u16::from_le_bytes([pixel[2*i],pixel[2*i+1]]));
                        if raw.iter().any(|&v|v>=0x7c00){return Err("round recovery contains invalid half values".into());}
                        if raw[3]>=0x2000 {
                            let decode=|v:u16|{let e=i32::from(v>>10);let f=f32::from(v&1023)/1024.;if e==0{f*2_f32.powi(-14)}else{(1.+f)*2_f32.powi(e-15)}};
                            let a=decode(raw[3]);
                            for (channel,rgb) in [180.,60.,30.].into_iter().enumerate(){
                                if (decode(raw[channel])-rgb*a/255.).abs()>0.0015 {return Err("round configured RGB did not match premultiplied alpha".into());}
                            }
                            ink = true;
                        }
                    } else {
                        if pixel[..6].iter().any(|&v|v!=0){return Err("round actual owner did not preserve frozen default black RGB".into());}
                        ink |= pixel[6]!=0 || pixel[7]!=0;
                    }
                }
            }
            if !ink{return Err("round owner stored no actual ink".into());}
            if configured_round {
                println!("PASS round recovery ink uses configured RGB 180/60/30 in premultiplied F16, RGB × alpha tolerance 0.0015, authoritative nonzero coverage");
            } else {
                println!("PASS Class A recovery ink contains default black premultiplied F16 pixels and nonzero coverage; static_tip={static_tip}");
            }
        }
        println!(
            "PASS reopened recovery after GPU/SQLite worker shutdown: rev{final_revision}, tiles={}, raw_bytes={}",
            image.tiles.len(),
            image.tiles.values().map(Vec::len).sum::<usize>()
        );
        Ok(())
    });
    for name in [
        "canvas.sqlite",
        "canvas.sqlite-wal",
        "canvas.sqlite-shm",
        "canvas.sqlite-journal",
        "copy.psd",
        "source.psd",
        "saved.psd",
        "collision.psd",
    ] {
        let _ = std::fs::remove_file(dir.join(name));
    }
    let _ = std::fs::remove_dir(&dir);
    result
}
