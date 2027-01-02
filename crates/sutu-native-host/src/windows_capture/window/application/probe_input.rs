//! Native application fixture inputs and authoritative panel readiness.
use super::super::worker_probe::{application_fixture, batch};
use super::{Context, GpuWorker, LiveCanvas, NativeInputBackend, Result};
use crate::windows_capture::PointerAdapter;
use sutu_input::types::InputSourceV3;
pub(super) fn admit_fixture(
    live: &mut LiveCanvas,
    gpu: &GpuWorker,
    ctx: &Context,
    range: std::ops::Range<usize>,
) -> Result<()> {
    let origin = live.geometry().placement().screen_origin;
    let mut adapter = PointerAdapter::default();
    // The hidden round/layer-panel probe erases across the first stroke
    // after the real Slint toggle. Keep the original raw sequence IDs.
    let erase_offset = if range.start >= 3
        && live
            .state()
            .round_brush
            .is_some_and(|r| r.transparent_erase)
    {
        -125
    } else {
        0
    };
    for (message, mut points) in
        application_fixture(ctx.brush.is_class_a() && ctx.backend == NativeInputBackend::WinTab)
            .into_iter()
            .skip(range.start)
            .take(range.len())
    {
        for p in &mut points {
            p.screen_x += origin[0] as i32;
            p.screen_y += origin[1] as i32 + erase_offset;
            p.raw_screen_x += origin[0] as i32;
            p.raw_screen_y += origin[1] as i32 + erase_offset;
        }
        if let Some(stream) = ctx.wintab.get() {
            let generation = stream.generation();
            for mut event in adapter
                .accept(batch(message, points))
                .map_err(|e| format!("{e:?}"))?
            {
                event.source = InputSourceV3::WinTab;
                stream.push(generation, event);
            }
        } else {
            live.accept(gpu, ctx.epoch.get(), batch(message, points))?;
        }
    }
    Ok(())
}
pub(super) fn panel_brush_ready(state: &sutu_native_protocol::HostState) -> bool {
    panel_brush_ready_mode(state, false)
}

pub(super) fn panel_brush_ready_mode(state: &sutu_native_protocol::HostState, erase: bool) -> bool {
    state.brush_size == 100
        && state.round_brush.is_none_or(|s| {
            state.config_revision
                == (if s.static_tip { 15 } else { 16 })
                    + u64::from(erase)
                    + if std::env::var_os("SUTU_NATIVE_STATIC_TIP_PROBE_ABR").is_some()
                        && std::env::var_os("SUTU_NATIVE_STATIC_TIP_PROBE_CANCEL").is_none()
                    {
                        2
                    } else {
                        0
                    }
                && s.flow_percent == 80
                && s.opacity_percent == 60
                && s.hardness_percent == if s.static_tip { 100 } else { 70 }
                && s.spacing_percent == 40
                && s.rgb == [180, 60, 30]
                && s.pressure_size
                && s.pressure_flow
                && !s.pressure_opacity
                && s.buildup
                && s.smoothing_basic
                && s.smoothing_available
                && s.transparent_erase == erase
        })
}

// Diagnostic cold readback is limited to the hidden fixture and never called
// by visible application input. Slint has to establish the actual erase mode.
#[derive(Default)]
pub(super) struct EraseWindowProof {
    before: Option<Vec<u8>>,
    verified: bool,
}
impl EraseWindowProof {
    pub(super) fn checkpoint(
        &mut self,
        owner: &super::Application,
        gpu: &GpuWorker,
        phase: super::probe::Probe,
        layer_probe: bool,
    ) -> Result<bool> {
        use super::{probe::Probe, CloseState};
        if !layer_probe || !owner.mode.brush.is_class_a() {
            return Ok(true);
        }
        let before_second = phase == Probe::Cancelled && owner.close.state() == CloseState::Open;
        let after_second =
            phase == Probe::Second && matches!(owner.close.state(), CloseState::Choose { .. });
        if !before_second && !after_second {
            return Ok(true);
        }
        if !panel_brush_ready_mode(&owner.live.state(), true)
            || !owner.live.display_idle()
            || owner.recovery.is_pending()
            || gpu.capture_pending()
        {
            return Ok(false);
        }
        if before_second && self.before.is_none() {
            self.before = Some(gpu.readback_layer_for_validation(owner.live.snapshot())?);
        }
        if after_second && !self.verified {
            let before = self
                .before
                .as_ref()
                .ok_or("missing pinned paint root before erase")?;
            let after = gpu.readback_layer_for_validation(owner.live.snapshot())?;
            if before.len() != after.len() {
                return Err("eraser changed document dimensions".into());
            }
            let mut affected = 0;
            for (a, b) in after
                .as_chunks::<4>()
                .0
                .iter()
                .zip(before.as_chunks::<4>().0)
            {
                if a[3] > b[3] {
                    return Err("actual Slint eraser increased layer alpha".into());
                }
                affected += usize::from(a[3] < b[3]);
            }
            if affected == 0 {
                return Err("actual Slint eraser did not overlap painted root".into());
            }
            println!("PASS actual Slint Erase command through HWND/GPU owner: {affected} affected pixels, no alpha increase, durable layer root");
            self.verified = true;
        }
        Ok(true)
    }
}

#[cfg(feature = "gpu-psd-copy")]
pub(super) fn readback_layers(
    gpu: &GpuWorker,
    root: &sutu_native_engine::Snapshot<sutu_native_gpu::GpuTile>,
) -> Result<Vec<sutu_native_storage::NativeRasterLayer>> {
    root.layer_info()
        .map(|v| {
            Ok(sutu_native_storage::NativeRasterLayer {
                blend: v.blend,
                name: v.name.clone(),
                opacity: v.opacity,
                visible: v.visible,
                rgba8: gpu.readback_layer_for_validation(root.for_layer(v.id)?)?,
            })
        })
        .collect()
}

pub(super) fn streamed_layer_matches(
    layer: &sutu_native_engine::LayerInfo,
    active: sutu_native_engine::LayerId,
) -> bool {
    layer.id == active
        && (115..=140).contains(&layer.opacity)
        && layer.blend == sutu_native_engine::LayerBlend::Dissolve
}

pub(super) fn restored_baseline_ready(
    owner: &super::Application,
    gpu: &GpuWorker,
    phase: super::probe::Probe,
) -> Result<bool> {
    use super::{probe::Probe, CloseState};
    let Some(origin) = owner.restored.as_ref() else {
        return Ok(true);
    };
    let baseline = origin.head.revision;
    if phase == Probe::Start && owner.started {
        origin.validate_root(&owner.live.snapshot())?;
        if owner.live.state().undo != 0
            || owner.live.state().redo != 0
            || owner.live.durability().saved.is_some()
            || owner.live.durability().recoverable != Some(baseline)
        {
            return Err("Restored startup created history, a saved receipt, or enabled input before baseline recovery".into());
        }
        if let Some(capacity) = origin.capacity {
            if !owner.live.display_idle() {
                return Ok(false);
            }
            let frame = owner
                .live
                .submitted()
                .ok_or("dense startup root not submitted")?;
            let root = owner.live.snapshot();
            if frame.document != root.document()
                || frame.revision != baseline
                || frame.preview.is_some()
                || (origin.source_tiles > 0 && frame.draws == 0)
                || root.total_tile_count() != origin.source_tiles
                || root.total_tile_count() > capacity.engine_limits().max_tiles
                || gpu.residency_stats().capacity_tiles != capacity.resident_tiles()
                || owner.recovery.stats().seeded_bytes
                    != (origin.source_tiles * origin.head.encoding.tile_bytes()) as u64
                || owner.recovery.stats().captured_bytes != 0
            {
                return Err("dense initial frame, capacity or recovery receipt mismatch".into());
            }
            println!("PASS dense hidden startup: doc={} rev{baseline} draws={} resident_capacity={} tiles={} seeded_baseline_bytes={} initial_gpu_readback_bytes={}",
                frame.document, frame.draws, capacity.resident_tiles(), root.total_tile_count(), owner.recovery.stats().seeded_bytes, owner.recovery.stats().captured_bytes);
        }
        println!("PASS restored/imported baseline: fresh document, source rev{baseline}, profile/layers/watermark preserved, zero history, saved=None, new exact recovery baseline before input");
    }
    if origin.capacity.is_some()
        && phase == Probe::Second
        && matches!(owner.close.state(), CloseState::Choose { .. })
    {
        if !owner.live.display_idle() {
            return Ok(false);
        }
        let frame = owner
            .live
            .submitted()
            .ok_or("dense final root not submitted")?;
        let root = owner.live.snapshot();
        if frame.document != root.document()
            || frame.revision != baseline + 2
            || frame.geometry != owner.live.geometry().revision()
            || frame.preview.is_some()
            || frame.draws == 0
        {
            return Err("dense final frame identity mismatch".into());
        }
        // Choose precedes the Keep Recovery receipt. Only check frame identity
        // here; the post-close verifier checks durable incremental recovery.
        println!("PASS dense hidden final submission: doc={} rev{} geometry={} draws={}; no physical Present",
            frame.document, frame.revision, frame.geometry, frame.draws);
    }
    Ok(true)
}

pub(super) fn report_recovery(
    owner: &super::Application,
    revision: u64,
    saved: Option<u64>,
    edits: u64,
) -> Result<()> {
    let stats = owner.recovery.stats();
    if stats.full != 1 {
        return Err("live owner did not use one initial full recovery checkpoint".into());
    }
    if let Some(origin) = owner
        .restored
        .as_ref()
        .filter(|origin| origin.capacity.is_some())
    {
        let full_bytes = (origin.source_tiles * origin.head.encoding.tile_bytes()) as u64;
        if stats.patches == 0
            || stats.seeded_bytes != full_bytes
            || stats.captured_bytes == 0
            || (origin.source_tiles > 128 && stats.captured_bytes >= full_bytes)
        {
            return Err(format!("dense seeded recovery was not incremental after durable close: full={} patches={} captured={} seeded={}", stats.full, stats.patches, stats.captured_bytes, stats.seeded_bytes).into());
        }
    }
    #[cfg(feature = "gpu-psd-copy")]
    if owner.save_as.is_some() && owner.mode.brush.is_class_a() && stats.patches == 0 {
        return Err("runtime Save As fixture did not exercise durable-relative patch".into());
    }
    println!("PASS native application HWND: two close intents deduplicated; Cancel resumed input; resize fence=true; exact recovery rev{revision}; saved={saved:?}; undo={edits}; hidden=true; durable_full={} durable_patches={} recovery_gpu_bytes={} seeded_baseline_bytes={}",stats.full,stats.patches,stats.captured_bytes,stats.seeded_bytes);
    Ok(())
}
