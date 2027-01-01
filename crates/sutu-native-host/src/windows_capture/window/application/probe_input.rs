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
    for (message, mut points) in
        application_fixture(ctx.brush.is_class_a() && ctx.backend == NativeInputBackend::WinTab)
            .into_iter()
            .skip(range.start)
            .take(range.len())
    {
        for p in &mut points {
            p.screen_x += origin[0] as i32;
            p.screen_y += origin[1] as i32;
            p.raw_screen_x += origin[0] as i32;
            p.raw_screen_y += origin[1] as i32;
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
    state.brush_size == 100
        && state.round_brush.is_none_or(|s| {
            state.config_revision == if s.static_tip { 13 } else { 14 }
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
        })
}

#[cfg(feature = "gpu-psd-copy")]
pub(super) fn readback_layers(
    gpu: &GpuWorker,
    root: &sutu_native_engine::Snapshot<sutu_native_gpu::GpuTile>,
) -> Result<Vec<sutu_native_storage::NativeRasterLayer>> {
    root.layer_info()
        .map(|v| {
            Ok(sutu_native_storage::NativeRasterLayer {
                name: v.name.clone(),
                opacity: v.opacity,
                visible: v.visible,
                rgba8: gpu.readback_layer_for_validation(root.for_layer(v.id)?)?,
            })
        })
        .collect()
}
