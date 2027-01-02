//! Swap chain owned by the same GPU executor as the immutable document tiles.
//! This bounded slice is SDR only; presentation requests are not display timing evidence.
use crate::{
    cursor_cache::{CursorCache, FrameBase},
    cursor_ring::ScreenRing,
    display::{DisplayRenderer, FrameIdentity, RenderView},
    document::GpuTile,
    executor::{await_native, Executor},
    preview::PreviewFrame,
};
use std::{num::NonZeroIsize, sync::Arc};
use sutu_native_engine::{PixelRect, PreviewKey, Snapshot};
use wgpu::rwh::{RawDisplayHandle, RawWindowHandle, Win32WindowHandle, WindowsDisplayHandle};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FrameOutcome {
    Stale,
    Submitted {
        draws: usize,
        suboptimal: bool,
        cursor_drawn: bool,
        cursor_overlay_active: bool,
        cursor_cache_hit: bool,
    },
    Suspended,
    Occluded,
    Timeout,
    Reconfigure,
    SurfaceLost,
}

pub(crate) struct SurfaceOutput<'w> {
    surface: wgpu::Surface<'w>,
    config: wgpu::SurfaceConfiguration,
    renderer: DisplayRenderer,
    exterior: crate::canvas_exterior::CanvasExterior,
    cursor_cache: Option<CursorCache>,
    cursor_blocked: Option<[u32; 2]>,
    suspended: bool,
    reconfigure: bool,
}
#[derive(Clone, Copy, Default)]
pub(crate) struct DrawDecorations<'a> {
    pub selection: Option<PixelRect>,
    pub retain_selection: bool,
    pub lasso_draft: Option<&'a [[f32; 4]]>,
    pub cursor: Option<ScreenRing>,
}
impl<'w> SurfaceOutput<'w> {
    /// SAFETY: HWND must remain valid and not change owner until output is dropped.
    pub(crate) unsafe fn connect(
        hwnd: NonZeroIsize,
        extent: [u32; 2],
        residency: Arc<crate::residency::ResidentBudget>,
    ) -> Result<(Executor, Self)> {
        // A newer input/document epoch can retire a frame after acquisition.
        // DXGI's waitable-object token isn't returned by wgpu-hal's discard;
        // its next acquisition can block for the 1s wgpu timeout. Do not pre-wait on
        // a token that an intentionally discarded frame may have consumed.
        unsafe {
            Self::connect_with_latency(
                hwnd,
                extent,
                residency.clone(),
                wgpu::Dx12UseFrameLatencyWaitableObject::DontWait,
                residency.interactive_session(),
            )
        }
    }

    pub(crate) unsafe fn connect_with_latency(
        hwnd: NonZeroIsize,
        extent: [u32; 2],
        residency: Arc<crate::residency::ResidentBudget>,
        latency: wgpu::Dx12UseFrameLatencyWaitableObject,
        low_latency: bool,
    ) -> Result<(Executor, Self)> {
        if extent.contains(&0) {
            return Err("initial surface extent is empty".into());
        }
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = wgpu::Backends::DX12;
        desc.backend_options.dx12.latency_waitable_object = latency;
        let instance = wgpu::Instance::new(desc);
        let handle = RawWindowHandle::Win32(Win32WindowHandle::new(hwnd));
        // SAFETY: the caller keeps the owning window alive through output teardown.
        let surface = unsafe {
            instance.create_surface_unsafe(wgpu::SurfaceTargetUnsafe::RawHandle {
                raw_display_handle: Some(RawDisplayHandle::Windows(WindowsDisplayHandle::new())),
                raw_window_handle: handle,
            })?
        };
        let adapter = await_native(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: Some(&surface),
            ..Default::default()
        }))?;
        let gpu = Executor::for_adapter(&adapter, residency)?;
        let caps = surface.get_capabilities(&adapter);
        let mut config = surface
            .get_default_config(&adapter, extent[0], extent[1])
            .ok_or("DX12 surface unsupported")?;
        config.format = [
            wgpu::TextureFormat::Bgra8Unorm,
            wgpu::TextureFormat::Rgba8Unorm,
        ]
        .into_iter()
        .find(|f| caps.formats.contains(f))
        .ok_or("reference SDR unorm surface unsupported")?;
        if !caps.present_modes.contains(&wgpu::PresentMode::Fifo) {
            return Err("FIFO surface unsupported".into());
        }
        if !caps.alpha_modes.contains(&wgpu::CompositeAlphaMode::Opaque) {
            return Err("opaque surface unsupported".into());
        }
        // Mailbox replaces an older queued frame with the newest without
        // tearing. Keep FIFO for unsupported adapters and fixed diagnostics.
        config.present_mode =
            if low_latency && caps.present_modes.contains(&wgpu::PresentMode::Mailbox) {
                wgpu::PresentMode::Mailbox
            } else {
                wgpu::PresentMode::Fifo
            };
        eprintln!(
            "Native presentation mode: {:?}; max frame latency={}",
            config.present_mode, config.desired_maximum_frame_latency
        );
        config.alpha_mode = wgpu::CompositeAlphaMode::Opaque;
        let renderer = DisplayRenderer::new(&gpu, config.format)?;
        let exterior = crate::canvas_exterior::CanvasExterior::new(&gpu, config.format)?;
        let mut output = Self {
            surface,
            config,
            renderer,
            exterior,
            cursor_cache: None,
            cursor_blocked: None,
            suspended: false,
            reconfigure: true,
        };
        output.resize(&gpu, extent)?;
        Ok((gpu, output))
    }

    pub(crate) fn resize(&mut self, gpu: &Executor, extent: [u32; 2]) -> Result<()> {
        if extent.contains(&0) {
            if let Some(cache) = self.cursor_cache.as_mut() {
                cache.clear();
            }
            self.suspended = true;
            return Ok(());
        }
        if extent
            .into_iter()
            .any(|v| v > gpu.device.limits().max_texture_dimension_2d)
        {
            return Err("surface extent exceeds GPU capabilities".into());
        }
        if gpu.is_lost() {
            return Err("GPU device lost".into());
        }
        if self.suspended || self.reconfigure || [self.config.width, self.config.height] != extent {
            self.reconfigure = true;
            if let Some(cache) = self.cursor_cache.as_mut() {
                cache.clear();
            }
            self.config.width = extent[0];
            self.config.height = extent[1];
            let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
            crate::runtime_timing::timed("surface configure", || {
                self.surface.configure(&gpu.device, &self.config)
            });
            if let Some(error) =
                crate::runtime_timing::timed("surface configure validation", || {
                    await_native(scope.pop())
                })
            {
                return Err(error.into());
            }
            self.reconfigure = false;
            self.suspended = false;
        }
        Ok(())
    }
    pub(crate) fn expect(&mut self, root: &Snapshot<GpuTile>, geometry_revision: u64) {
        self.renderer
            .expect(FrameIdentity::new(root, geometry_revision));
    }

    /// Owner submission on the GPU thread. No staging map or synchronous GPU fence.
    pub(crate) fn draw(
        &mut self,
        gpu: &Executor,
        root: &Snapshot<GpuTile>,
        geometry_revision: u64,
        origin: [f32; 2],
        zoom: f32,
    ) -> Result<FrameOutcome> {
        let view = RenderView {
            geometry_revision,
            extent: [self.config.width, self.config.height],
            document_origin: origin,
            zoom,
        };
        self.draw_frame(gpu, root, None, view, DrawDecorations::default(), || true)
    }

    pub(crate) fn draw_frame(
        &mut self,
        gpu: &Executor,
        root: &Snapshot<GpuTile>,
        preview: Option<(&PreviewFrame, PreviewKey)>,
        view: RenderView,
        decorations: DrawDecorations<'_>,
        is_current: impl Fn() -> bool,
    ) -> Result<FrameOutcome> {
        if gpu.is_lost() {
            return Err("GPU device lost".into());
        }
        if !is_current() {
            return Ok(FrameOutcome::Stale);
        }
        if !self.renderer.admits(root, view.geometry_revision) {
            return Err("stale surface root".into());
        }
        if self.suspended {
            return Ok(FrameOutcome::Suspended);
        }
        let extent = [self.config.width, self.config.height];
        if self.reconfigure {
            self.resize(gpu, extent)?;
        }
        use wgpu::CurrentSurfaceTexture as Acquire;
        let acquired =
            crate::runtime_timing::timed("surface acquire", || self.surface.get_current_texture());
        let (frame, suboptimal) = match acquired {
            Acquire::Success(f) => (f, false),
            Acquire::Suboptimal(f) => (f, true),
            Acquire::Occluded => return Ok(FrameOutcome::Occluded),
            Acquire::Timeout => return Ok(FrameOutcome::Timeout),
            Acquire::Outdated => {
                self.reconfigure = true;
                return Ok(FrameOutcome::Reconfigure);
            }
            Acquire::Lost => return Ok(FrameOutcome::SurfaceLost),
            Acquire::Validation => return Err("surface acquire validation error".into()),
        };
        let target = frame.texture.create_view(&Default::default());
        let DrawDecorations {
            selection: overlay,
            retain_selection,
            lasso_draft,
            cursor,
        } = decorations;
        if let Some(ring) = cursor.filter(|_| lasso_draft.is_none() && !retain_selection) {
            if CursorCache::admits(extent) && self.cursor_blocked != Some(extent) {
                let encoded = (|| {
                    if self.cursor_cache.is_none() {
                        self.cursor_cache = Some(CursorCache::new(gpu, self.config.format)?);
                    }
                    self.cursor_cache
                        .as_mut()
                        .expect("cache initialized")
                        .encode(
                            gpu,
                            &self.renderer,
                            FrameBase {
                                root,
                                preview,
                                view,
                                selection: overlay,
                            },
                            &target,
                            ring,
                        )
                })();
                match encoded {
                    Ok(mut cached) => {
                        if !is_current() {
                            return Ok(FrameOutcome::Stale);
                        }
                        let (draws, cursor_drawn, cursor_cache_hit) =
                            (cached.draws, cached.ring_drawn, cached.hit);
                        cached.commands.extend(self.exterior.encode(
                            gpu,
                            &target,
                            view,
                            root.size(),
                        ));
                        if !is_current() {
                            return Ok(FrameOutcome::Stale);
                        }
                        self.cursor_cache
                            .as_mut()
                            .expect("cache initialized")
                            .submitted(cached, gpu);
                        crate::runtime_timing::timed("surface present", || {
                            gpu.queue.present(frame)
                        });
                        self.reconfigure = suboptimal;
                        return Ok(FrameOutcome::Submitted {
                            draws,
                            suboptimal,
                            cursor_drawn,
                            cursor_overlay_active: true,
                            cursor_cache_hit,
                        });
                    }
                    Err(error) => {
                        eprintln!("Large native cursor cache unavailable: {error}");
                        self.cursor_blocked = Some(extent);
                    }
                }
            }
        } else {
            self.cursor_blocked = None;
        }
        // Small hardware cursor or safe fallback: no cached viewport allocation.
        if let Some(cache) = self.cursor_cache.as_mut() {
            cache.clear();
        }

        let (commands, draws) = if let Some((frame, key)) = preview {
            self.renderer
                .encode_preview(gpu, frame, key, view, &target, wgpu::Color::WHITE)?
        } else {
            self.renderer
                .encode(gpu, root, view, &target, wgpu::Color::WHITE)?
        };
        if !is_current() {
            return Ok(FrameOutcome::Stale);
        }
        // Retain committed selection beneath an unfinished boolean gesture.
        // No combined mask is built on Move.
        let outlines = self.renderer.encode_selection_layers(
            gpu,
            &target,
            view,
            root,
            crate::display::SelectionDecorations {
                rect: overlay,
                draft: lasso_draft,
                retain: retain_selection,
            },
        )?;
        if !is_current() {
            return Ok(FrameOutcome::Stale);
        }
        let exterior = self.exterior.encode(gpu, &target, view, root.size());
        if !is_current() {
            return Ok(FrameOutcome::Stale);
        }
        gpu.queue.submit(
            std::iter::once(commands)
                .chain(outlines.into_iter().flatten())
                .chain(exterior),
        );
        crate::runtime_timing::timed("surface present", || gpu.queue.present(frame));
        self.reconfigure = suboptimal;
        Ok(FrameOutcome::Submitted {
            draws,
            suboptimal,
            cursor_drawn: false,
            cursor_overlay_active: false,
            cursor_cache_hit: false,
        })
    }

    pub(crate) fn present_mode(&self) -> wgpu::PresentMode {
        self.config.present_mode
    }
    pub(crate) fn format(&self) -> wgpu::TextureFormat {
        self.config.format
    }
}
