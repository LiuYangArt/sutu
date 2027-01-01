use super::{batch, fixture, placement, Result};
use crate::{windows_capture::PointerOwner, CanvasGeometry, HostSession};
use sutu_input::types::InputSourceV3;
use sutu_native_engine::{rasterize_cpu, CanvasSize, Complete, Engine, Limits};
use sutu_native_gpu::GpuTile;
use windows::Win32::Foundation::HWND;
pub(super) struct ProbeOwner {
    pub(super) gpu: HostSession<GpuTile>,
    pub(super) cpu: HostSession,
    input: PointerOwner,
    reference: PointerOwner,
    pub(super) geometry: CanvasGeometry,
    pub(super) admitted: usize,
}
impl ProbeOwner {
    pub(super) fn new(hwnd: HWND) -> Result<Self> {
        let size = CanvasSize::new(520, 260)?;
        let gpu = HostSession::new(
            Engine::new_with_tiles(7, size, Limits::default()),
            InputSourceV3::PointerEvent,
        );
        let cpu = HostSession::new(
            Engine::new(7, size, Limits::default()),
            InputSourceV3::PointerEvent,
        );
        let geometry =
            CanvasGeometry::new(1, placement(hwnd, [0.; 2], 1.)?).map_err(|e| format!("{e:?}"))?;
        if geometry.placement().physical_extent != [520, 260] {
            return Err("unexpected initial extent".into());
        }
        Ok(Self {
            input: PointerOwner::new(gpu.generation()),
            reference: PointerOwner::new(cpu.generation()),
            gpu,
            cpu,
            geometry,
            admitted: 0,
        })
    }
    pub(super) fn admit(&mut self, epoch: u64, range: std::ops::Range<usize>) -> Result<()> {
        let view = self.geometry.input_viewport();
        let origin = self.geometry.placement().screen_origin;
        for (message, mut points) in fixture().into_iter().skip(range.start).take(range.len()) {
            for p in &mut points {
                p.screen_x += origin[0] as i32;
                p.screen_y += origin[1] as i32;
                p.raw_screen_x += origin[0] as i32;
                p.raw_screen_y += origin[1] as i32;
            }
            let a = self
                .input
                .accept(&mut self.gpu, epoch, batch(message, points.clone()), view)
                .map_err(|e| format!("{e:?}"))?;
            let b = self
                .reference
                .accept(&mut self.cpu, epoch, batch(message, points), view)
                .map_err(|e| format!("{e:?}"))?;
            if a != b {
                return Err("different GPU/CPU point admission".into());
            }
            self.admitted += a;
            if let Some(job) = self.cpu.dispatch_next().map_err(|e| format!("{e:?}"))? {
                if !matches!(
                    self.cpu
                        .complete_job(job.ticket(), rasterize_cpu(&job))
                        .map_err(|e| format!("{e:?}"))?,
                    Complete::Published(_)
                ) {
                    return Err("CPU reference commit failed".into());
                }
            }
        }
        Ok(())
    }
    pub(super) fn fence(&mut self, epoch: u64) -> Result<()> {
        self.input
            .fence_to(&mut self.gpu, epoch)
            .map_err(|e| format!("{e:?}"))?;
        self.reference
            .fence_to(&mut self.cpu, epoch)
            .map_err(|e| format!("{e:?}"))?;
        Ok(())
    }
}
