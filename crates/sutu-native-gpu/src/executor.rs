use crate::residency::{ResidentBudget, ResidentPermit, DEFAULT_RESIDENT_TILES};
use std::{
    cell::OnceCell,
    future::Future,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    task::{Context, Poll, Wake, Waker},
    thread,
    time::Duration,
};
use wgpu::util::DeviceExt;

pub(crate) const EDGE: u32 = 256;
pub(crate) const TILE_BYTES: u64 = EDGE as u64 * EDGE as u64 * 8;
pub(crate) const MAX_STAMPS_PER_TILE: usize = 2048;
const TIMEOUT: Duration = Duration::from_secs(30);
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;

struct ThreadWake(thread::Thread);
impl Wake for ThreadWake {
    fn wake(self: Arc<Self>) {
        self.0.unpark();
    }
}
pub(crate) fn await_native<F: Future>(f: F) -> F::Output {
    let waker = Waker::from(Arc::new(ThreadWake(thread::current())));
    let mut context = Context::from_waker(&waker);
    let mut future = std::pin::pin!(f);
    loop {
        match future.as_mut().poll(&mut context) {
            Poll::Ready(value) => return value,
            Poll::Pending => thread::park(),
        }
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Stamp {
    pub center: [f32; 2],
    pub radius: f32,
    pub opacity: f32,
    pub color: [f32; 4],
}
impl Stamp {
    fn valid(self) -> bool {
        self.center
            .into_iter()
            .all(|v| v.is_finite() && (0.0..15000.0).contains(&v))
            && self.radius.is_finite()
            && (0.0..=2500.0).contains(&self.radius)
            && (0.0..=1.0).contains(&self.opacity)
            && self.color.into_iter().all(|v| (0.0..=1.0).contains(&v))
    }
    fn append_bytes(self, bytes: &mut Vec<u8>) {
        for value in self
            .center
            .into_iter()
            .chain([self.radius, self.opacity])
            .chain(self.color)
        {
            bytes.extend_from_slice(&value.to_le_bytes());
        }
    }
}

// Private texture handles prevent upstream callers from overwriting a snapshot's tile.
pub(crate) struct Tile {
    texture: wgpu::Texture,
    origin: [u32; 2],
    device: Arc<()>,
    lost: Arc<AtomicBool>,
    _resident: ResidentPermit,
}
impl Tile {
    pub(crate) fn view(&self) -> wgpu::TextureView {
        self.texture.create_view(&Default::default())
    }
    /// Explicit cold single-pixel query; no whole tile or render target readback.
    pub(crate) fn copy_pixel_to(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        buffer: &wgpu::Buffer,
        source: [u32; 2],
        offset: u64,
    ) {
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &self.texture,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: source[0],
                    y: source[1],
                    z: 0,
                },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset,
                    bytes_per_row: None,
                    rows_per_image: None,
                },
            },
            wgpu::Extent3d {
                width: 1,
                height: 1,
                depth_or_array_layers: 1,
            },
        );
    }
    pub(crate) fn copy_to_atlas(
        &self,
        encoder: &mut wgpu::CommandEncoder,
        target: &wgpu::Texture,
        source: [u32; 2],
        dest: [u32; 2],
        extent: [u32; 2],
    ) {
        encoder.copy_texture_to_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &self.texture,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: source[0],
                    y: source[1],
                    z: 0,
                },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyTextureInfo {
                texture: target,
                mip_level: 0,
                origin: wgpu::Origin3d {
                    x: dest[0],
                    y: dest[1],
                    z: 0,
                },
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::Extent3d {
                width: extent[0],
                height: extent[1],
                depth_or_array_layers: 1,
            },
        );
    }
    pub(crate) fn origin(&self) -> [u32; 2] {
        self.origin
    }
    pub(crate) fn same_device(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.device, &other.device)
    }
    pub(crate) fn live(&self) -> bool {
        !self.lost.load(Ordering::Acquire)
    }
}
/// One explicit cold staging copy. No waiting is needed to start or poll it.
pub(crate) struct PendingReadback {
    buffer: wgpu::Buffer,
    submission: wgpu::SubmissionIndex,
    ready: std::sync::mpsc::Receiver<std::result::Result<(), wgpu::BufferAsyncError>>,
}
impl PendingReadback {
    fn bytes(&self) -> Result<Vec<u8>> {
        let data = self.buffer.slice(..).get_mapped_range()?;
        let bytes = data.to_vec();
        drop(data);
        self.buffer.unmap();
        if bytes.len() as u64 != TILE_BYTES {
            return Err("invalid cold staging size".into());
        }
        Ok(bytes)
    }
    #[cfg(feature = "recovery-runtime")]
    pub(crate) fn try_bytes(&self) -> Result<Option<Vec<u8>>> {
        match self.ready.try_recv() {
            Ok(result) => {
                result?;
                Ok(Some(self.bytes()?))
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => Ok(None),
            Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                Err("cold staging callback disconnected".into())
            }
        }
    }
}

pub(crate) struct PendingTile {
    tile: Tile,
    submission: wgpu::SubmissionIndex,
}
pub(crate) struct Executor {
    // Drop the sampler before the device and adapter.
    _pressure_monitor: Option<crate::budget_monitor::BudgetMonitor>,
    pub(crate) device: wgpu::Device,
    pub(crate) queue: wgpu::Queue,
    pipeline: wgpu::ComputePipeline,
    round_pipeline: OnceCell<crate::round::RoundPipeline>,
    clear_pipeline: OnceCell<crate::clear_rect::ClearPipeline>,
    mask_pipeline: OnceCell<crate::selection_mask::SelectionMaskPipeline>,
    curves_pipeline: OnceCell<crate::curves::CurvesPipeline>,
    gradient_pipeline: OnceCell<crate::gradient::GradientPipeline>,
    transform_pipeline: OnceCell<crate::transform::TransformPipeline>,
    identity: Arc<()>,
    lost: Arc<AtomicBool>,
    residency: Arc<ResidentBudget>,
    pub info: wgpu::AdapterInfo,
    adapter: wgpu::Adapter,
}

impl Executor {
    pub fn new() -> Result<Self> {
        Self::with_budget(DEFAULT_RESIDENT_TILES)
    }
    pub fn with_budget(max_resident_tiles: usize) -> Result<Self> {
        let residency =
            ResidentBudget::new(max_resident_tiles).ok_or("resident tile budget is zero")?;
        Self::with_residency(residency)
    }
    pub(crate) fn with_residency(residency: Arc<ResidentBudget>) -> Result<Self> {
        let instance = Self::dx12_instance();
        let adapter = await_native(instance.request_adapter(&wgpu::RequestAdapterOptions {
            power_preference: wgpu::PowerPreference::HighPerformance,
            force_fallback_adapter: false,
            compatible_surface: None,
            ..Default::default()
        }))?;
        Self::for_adapter(&adapter, residency)
    }

    pub(crate) fn dx12_instance() -> wgpu::Instance {
        let mut desc = wgpu::InstanceDescriptor::new_without_display_handle();
        desc.backends = wgpu::Backends::DX12;
        wgpu::Instance::new(desc)
    }

    pub(crate) fn for_adapter(
        adapter: &wgpu::Adapter,
        residency: Arc<ResidentBudget>,
    ) -> Result<Self> {
        let info = adapter.get_info();
        if info.device_type == wgpu::DeviceType::Cpu || info.backend != wgpu::Backend::Dx12 {
            return Err("physical DX12 adapter required for hardware evidence".into());
        }
        let monitored = residency.driver_monitored();
        if monitored
            && !residency
                .admit_capacity(crate::LocalMemoryBudget::read(adapter)?.additional_tiles())
        {
            return Err("DXGI budget cannot admit requested GPU capacity".into());
        }
        let (device, queue) = await_native(adapter.request_device(&wgpu::DeviceDescriptor {
            label: Some("Sutu native GPU"),
            ..Default::default()
        }))?;
        if monitored
            && !residency
                .admit_capacity(crate::LocalMemoryBudget::read(adapter)?.additional_tiles())
        {
            return Err(
                "DXGI budget cannot admit requested GPU capacity after device creation".into(),
            );
        }
        let lost = Arc::new(AtomicBool::new(false));
        let event = lost.clone();
        device.set_device_lost_callback(move |_, _| {
            event.store(true, Ordering::Release);
        });
        let scope = device.push_error_scope(wgpu::ErrorFilter::Validation);
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("ordered tile stamp"),
            source: wgpu::ShaderSource::Wgsl(include_str!("stamp.wgsl").into()),
        });
        let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
            label: Some("RGBA16F tile"),
            layout: None,
            module: &shader,
            entry_point: Some("paint"),
            compilation_options: Default::default(),
            cache: None,
        });
        if let Some(error) = await_native(scope.pop()) {
            return Err(error.into());
        }
        let pressure_monitor = if monitored {
            Some(crate::budget_monitor::BudgetMonitor::start(
                adapter,
                residency.clone(),
            )?)
        } else {
            None
        };
        Ok(Self {
            _pressure_monitor: pressure_monitor,
            device,
            queue,
            pipeline,
            round_pipeline: OnceCell::new(),
            clear_pipeline: OnceCell::new(),
            mask_pipeline: OnceCell::new(),
            curves_pipeline: OnceCell::new(),
            gradient_pipeline: OnceCell::new(),
            transform_pipeline: OnceCell::new(),
            identity: Arc::new(()),
            lost,
            residency,
            info,
            adapter: adapter.clone(),
        })
    }

    pub(crate) fn round_pipeline(&self) -> Result<&crate::round::RoundPipeline> {
        if self.round_pipeline.get().is_none() {
            let pipeline = crate::round::RoundPipeline::new(self)?;
            self.round_pipeline
                .set(pipeline)
                .map_err(|_| "round pipeline already installed")?;
        }
        Ok(self.round_pipeline.get().expect("installed round pipeline"))
    }

    pub(crate) fn local_memory_budget(&self) -> Result<crate::LocalMemoryBudget> {
        crate::LocalMemoryBudget::read(&self.adapter)
    }
    pub fn is_lost(&self) -> bool {
        self.lost.load(Ordering::Acquire)
    }
    pub(crate) fn clear_pipeline(&self) -> Result<&crate::clear_rect::ClearPipeline> {
        if self.clear_pipeline.get().is_none() {
            self.clear_pipeline
                .set(crate::clear_rect::ClearPipeline::new(self)?)
                .map_err(|_| "clear pipeline already installed")?;
        }
        self.clear_pipeline
            .get()
            .ok_or_else(|| "clear pipeline missing".into())
    }
    pub(crate) fn mask_pipeline(&self) -> Result<&crate::selection_mask::SelectionMaskPipeline> {
        if self.mask_pipeline.get().is_none() {
            self.mask_pipeline
                .set(crate::selection_mask::SelectionMaskPipeline::new(self)?)
                .map_err(|_| "mask pipeline already installed")?;
        }
        Ok(self.mask_pipeline.get().expect("installed mask pipeline"))
    }
    pub(crate) fn curves_pipeline(&self) -> Result<&crate::curves::CurvesPipeline> {
        if self.curves_pipeline.get().is_none() {
            self.curves_pipeline
                .set(crate::curves::CurvesPipeline::new(self)?)
                .map_err(|_| "curves pipeline already installed")?;
        }
        Ok(self
            .curves_pipeline
            .get()
            .expect("installed curves pipeline"))
    }
    pub(crate) fn gradient_pipeline(&self) -> Result<&crate::gradient::GradientPipeline> {
        if self.gradient_pipeline.get().is_none() {
            self.gradient_pipeline
                .set(crate::gradient::GradientPipeline::new(self)?)
                .map_err(|_| "gradient pipeline already installed")?;
        }
        Ok(self
            .gradient_pipeline
            .get()
            .expect("installed gradient pipeline"))
    }
    pub(crate) fn transform_pipeline(&self) -> Result<&crate::transform::TransformPipeline> {
        if self.transform_pipeline.get().is_none() {
            self.transform_pipeline
                .set(crate::transform::TransformPipeline::new(self)?)
                .map_err(|_| "transform pipeline already installed")?;
        }
        Ok(self
            .transform_pipeline
            .get()
            .expect("installed transform pipeline"))
    }
    pub(crate) fn scratch_permits(&self, count: usize) -> Result<Vec<ResidentPermit>> {
        (0..count)
            .map(|_| {
                self.residency
                    .reserve()
                    .ok_or_else(|| "transform scratch residency budget exceeded".into())
            })
            .collect()
    }
    pub fn available_tiles(&self) -> usize {
        self.residency.available()
    }
    /// Protect renderer/recovery capacity before allocating any candidate.
    pub(crate) fn can_admit_work(&self, outputs: usize) -> bool {
        self.residency.can_admit_work(outputs)
    }
    pub fn blank(&self, origin: [u32; 2]) -> Result<Tile> {
        self.allocate_tile(origin, wgpu::TextureUsages::empty())
    }
    fn allocate_tile(&self, origin: [u32; 2], extra: wgpu::TextureUsages) -> Result<Tile> {
        if self.is_lost() {
            return Err("GPU device lost".into());
        }
        if origin.into_iter().any(|v| v % EDGE != 0 || v >= 15000) {
            return Err("invalid tile origin".into());
        }
        let permit = self
            .residency
            .reserve()
            .ok_or("resident GPU tile budget exceeded")?;
        let texture = self.device.create_texture(&wgpu::TextureDescriptor {
            label: Some("Sutu immutable tile"),
            size: extent(),
            mip_level_count: 1,
            sample_count: 1,
            dimension: wgpu::TextureDimension::D2,
            format: wgpu::TextureFormat::Rgba16Float,
            usage: wgpu::TextureUsages::TEXTURE_BINDING
                | wgpu::TextureUsages::STORAGE_BINDING
                | wgpu::TextureUsages::COPY_SRC
                | extra,
            view_formats: &[],
        });
        Ok(Tile {
            texture,
            origin,
            device: self.identity.clone(),
            lost: self.lost.clone(),
            _resident: permit,
        })
    }

    pub(crate) fn owns(&self, tile: &Tile) -> Result<()> {
        if self.is_lost() || !tile.live() || !Arc::ptr_eq(&tile.device, &self.identity) {
            return Err("stale or foreign GPU device".into());
        }
        Ok(())
    }

    // On an executor worker, not the UI/input thread. No pixel mapping on this path.
    pub fn paint(&self, base: &Tile, stamps: &[Stamp], size: [u32; 2]) -> Result<PendingTile> {
        self.paint_clipped(
            base,
            stamps,
            size,
            sutu_native_engine::PixelRect::new([0, 0], size)?,
        )
    }
    pub(crate) fn paint_clipped(
        &self,
        base: &Tile,
        stamps: &[Stamp],
        size: [u32; 2],
        clip: sutu_native_engine::PixelRect,
    ) -> Result<PendingTile> {
        clip.validate(sutu_native_engine::CanvasSize::new(size[0], size[1])?)?;
        self.owns(base)?;
        if size.into_iter().any(|v| v == 0 || v > 15000)
            || base.origin[0] >= size[0]
            || base.origin[1] >= size[1]
        {
            return Err("invalid canvas extent".into());
        }
        if stamps.is_empty()
            || stamps.len() > MAX_STAMPS_PER_TILE
            || stamps.iter().any(|s| !s.valid())
        {
            return Err("invalid or over-budget stamp list".into());
        }
        let candidate = self.blank(base.origin)?;
        let mut stamp_bytes = Vec::with_capacity(stamps.len() * 32);
        for stamp in stamps {
            stamp.append_bytes(&mut stamp_bytes);
        }
        let params: Vec<u8> = [
            base.origin[0],
            base.origin[1],
            stamps.len() as u32,
            0,
            size[0],
            size[1],
            0,
            0,
            clip.min()[0],
            clip.min()[1],
            clip.max()[0],
            clip.max()[1],
        ]
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect();
        let input = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("ordered stamps"),
                contents: &stamp_bytes,
                usage: wgpu::BufferUsages::STORAGE,
            });
        let uniform = self
            .device
            .create_buffer_init(&wgpu::util::BufferInitDescriptor {
                label: Some("tile parameters"),
                contents: &params,
                usage: wgpu::BufferUsages::UNIFORM,
            });
        let base_view = base.texture.create_view(&Default::default());
        let output_view = candidate.texture.create_view(&Default::default());
        let group = self.device.create_bind_group(&wgpu::BindGroupDescriptor {
            label: Some("tile candidate inputs"),
            layout: &self.pipeline.get_bind_group_layout(0),
            entries: &[
                wgpu::BindGroupEntry {
                    binding: 0,
                    resource: wgpu::BindingResource::TextureView(&base_view),
                },
                wgpu::BindGroupEntry {
                    binding: 1,
                    resource: wgpu::BindingResource::TextureView(&output_view),
                },
                wgpu::BindGroupEntry {
                    binding: 2,
                    resource: input.as_entire_binding(),
                },
                wgpu::BindGroupEntry {
                    binding: 3,
                    resource: uniform.as_entire_binding(),
                },
            ],
        });
        let mut encoder = self.device.create_command_encoder(&Default::default());
        {
            let mut pass = encoder.begin_compute_pass(&Default::default());
            pass.set_pipeline(&self.pipeline);
            pass.set_bind_group(0, &group, &[]);
            pass.dispatch_workgroups(EDGE / 8, EDGE / 8, 1);
        }
        let submission = self.queue.submit([encoder.finish()]);
        Ok(PendingTile {
            tile: candidate,
            submission,
        })
    }

    // A result can only cross the document publication boundary after a GPU fence.
    pub fn finish(&self, pending: PendingTile) -> Result<Tile> {
        self.owns(&pending.tile)?;
        self.wait(pending.submission)?;
        self.owns(&pending.tile)?;
        Ok(pending.tile)
    }

    pub(crate) fn wait(&self, submission: wgpu::SubmissionIndex) -> Result<()> {
        self.device.poll(wgpu::PollType::Wait {
            submission_index: Some(submission),
            timeout: Some(TIMEOUT),
        })?;
        Ok(())
    }

    /// Explicit cold recovery upload. No existing immutable tile is writable.
    #[cfg(feature = "recovery-runtime")]
    pub(crate) fn restore_tile(&self, origin: [u32; 2], bytes: &[u8]) -> Result<Tile> {
        if bytes.len() as u64 != TILE_BYTES {
            return Err("invalid exact recovery tile size".into());
        }
        let tile = self.allocate_tile(origin, wgpu::TextureUsages::COPY_DST)?;
        self.queue.write_texture(
            wgpu::TexelCopyTextureInfo {
                texture: &tile.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            bytes,
            wgpu::TexelCopyBufferLayout {
                offset: 0,
                bytes_per_row: Some(EDGE * 8),
                rows_per_image: Some(EDGE),
            },
            extent(),
        );
        self.wait(self.queue.submit(std::iter::empty()))?;
        self.owns(&tile)?;
        Ok(tile)
    }

    /// Explicit validation-only readback, never used by paint or finish.
    pub fn readback_for_validation(&self, tile: &Tile) -> Result<Vec<u16>> {
        self.readback_tile_bits_cold(tile)
    }

    /// Explicit cold path only. The caller must not wait in the drawing owner.
    pub(crate) fn readback_tile_bits_cold(&self, tile: &Tile) -> Result<Vec<u16>> {
        let pending = self.begin_tile_readback_cold(tile)?;
        self.wait(pending.submission.clone())?;
        pending.ready.recv_timeout(TIMEOUT)??;
        let data = pending.bytes()?;
        let (pairs, remainder) = data.as_chunks::<2>();
        if !remainder.is_empty() {
            return Err("unaligned GPU staging data".into());
        }
        self.owns(tile)?;
        Ok(pairs.iter().copied().map(u16::from_le_bytes).collect())
    }

    pub(crate) fn begin_tile_readback_cold(&self, tile: &Tile) -> Result<PendingReadback> {
        self.owns(tile)?;
        let buffer = self.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("cold immutable tile staging"),
            size: TILE_BYTES,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = self.device.create_command_encoder(&Default::default());
        encoder.copy_texture_to_buffer(
            wgpu::TexelCopyTextureInfo {
                texture: &tile.texture,
                mip_level: 0,
                origin: wgpu::Origin3d::ZERO,
                aspect: wgpu::TextureAspect::All,
            },
            wgpu::TexelCopyBufferInfo {
                buffer: &buffer,
                layout: wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(EDGE * 8),
                    rows_per_image: Some(EDGE),
                },
            },
            extent(),
        );
        let submission = self.queue.submit([encoder.finish()]);
        let slice = buffer.slice(..);
        let (send, receive) = std::sync::mpsc::sync_channel(1);
        slice.map_async(wgpu::MapMode::Read, move |result| {
            let _ = send.send(result);
        });
        Ok(PendingReadback {
            buffer,
            submission,
            ready: receive,
        })
    }
}
fn extent() -> wgpu::Extent3d {
    wgpu::Extent3d {
        width: EDGE,
        height: EDGE,
        depth_or_array_layers: 1,
    }
}
