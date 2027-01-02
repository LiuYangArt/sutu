//! Ctrl+click Move layer hit. Only the authoritative Mip0 pixel of each
//! visible candidate tile at this coordinate is copied, one ordered map.
use super::*;

pub(super) fn top_visible(data: &[u8], layers: &[LayerId]) -> Result<Option<LayerId>> {
    if data.len() != layers.len() * 8 {
        return Err("layer pick staging size differs".into());
    }
    for (i, layer) in layers.iter().enumerate().rev() {
        let offset = i * 8 + 6;
        let alpha = f16::from_bits(u16::from_le_bytes([data[offset], data[offset + 1]])).to_f32();
        if !alpha.is_finite() {
            return Err("nonfinite layer hit alpha".into());
        }
        if alpha > 0. {
            return Ok(Some(*layer));
        }
    }
    Ok(None)
}
impl PickTask {
    pub(crate) fn start_layer(
        gpu: &Executor,
        root: &Snapshot<GpuTile>,
        point: [u32; 2],
        sample: u16,
    ) -> Result<Self> {
        if gpu.is_lost() {
            return Err("GPU device lost".into());
        }
        if sample != 1 || !root.size().contains(point[0], point[1]) {
            return Err("invalid layer hit point".into());
        }
        let coord = TileCoord(point[0] / EDGE, point[1] / EDGE);
        let candidates = root
            .layer_info()
            .filter(|layer| layer.visible && layer.opacity > 0)
            .filter_map(|layer| {
                root.layer_tile(LayerTileKey {
                    layer: layer.id,
                    coord,
                })
                .map(|tile| (layer.id, tile))
            })
            .collect::<Vec<_>>();
        if candidates.len() > 256 {
            return Err("layer hit budget exceeded".into());
        }
        let bytes = candidates.len() as u64 * 8;
        let result = PickSample {
            document: root.document(),
            revision: root.revision(),
            rgb: None,
            hit_layer: None,
            copied_bytes: bytes,
            patches: candidates.len(),
        };
        if candidates.is_empty() {
            return Ok(Self {
                result,
                staging: None,
                deadline: Instant::now() + Duration::from_secs(30),
            });
        }
        for (_, tile) in &candidates {
            gpu.owns(tile.tile())?;
            if tile.tile().origin() != [coord.0 * EDGE, coord.1 * EDGE] {
                return Err("invalid layer hit tile origin".into());
            }
        }
        let scope = gpu.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let buffer = gpu.device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("native single-pixel layer hit staging"),
            size: bytes,
            usage: wgpu::BufferUsages::COPY_DST | wgpu::BufferUsages::MAP_READ,
            mapped_at_creation: false,
        });
        let mut encoder = gpu.device.create_command_encoder(&Default::default());
        let mut layers = Vec::with_capacity(candidates.len());
        for (i, (id, tile)) in candidates.into_iter().enumerate() {
            tile.tile()
                .copy_pixel_to(&mut encoder, &buffer, point.map(|v| v % EDGE), i as u64 * 8);
            layers.push(id);
        }
        gpu.queue.submit([encoder.finish()]);
        if let Some(error) = await_native(scope.pop()) {
            return Err(error.into());
        }
        let (tx, rx) = mpsc::sync_channel(1);
        buffer.slice(..).map_async(wgpu::MapMode::Read, move |r| {
            let _ = tx.try_send(r);
        });
        Ok(Self {
            result,
            staging: Some(Staging {
                buffer,
                interpretation: Readback::Layer(layers),
                rx,
            }),
            deadline: Instant::now() + Duration::from_secs(30),
        })
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn layer_hit_topmost_positive_alpha_and_no_hit() {
        let layers = [
            LayerId::BASE,
            LayerId::from_raw(2).unwrap(),
            LayerId::from_raw(3).unwrap(),
        ];
        let mut data = vec![0u8; 24];
        data[6..8].copy_from_slice(&f16::from_f32(1.).to_bits().to_le_bytes());
        data[14..16].copy_from_slice(&f16::from_f32(0.001).to_bits().to_le_bytes());
        assert_eq!(top_visible(&data, &layers).unwrap(), Some(layers[1]));
        data[14..16].fill(0);
        assert_eq!(top_visible(&data, &layers).unwrap(), Some(layers[0]));
        data.fill(0);
        assert_eq!(top_visible(&data, &layers).unwrap(), None);
    }
}
