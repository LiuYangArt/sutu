use std::collections::HashMap;
use std::io::{Cursor, Read, Seek, SeekFrom};

use byteorder::{BigEndian, ReadBytesExt};
use indexmap::IndexMap;

use super::super::defaults::AbrDefaults;
use super::super::descriptor::{parse_descriptor, DescriptorValue};
use super::super::error::AbrError;
use super::super::samp::normalize_brush_texture;
use super::super::types::{AbrBrush, AbrDynamics, GrayscaleImage, TextureSettings};
use super::{
    descriptor_settings::{
        apply_advanced_dynamics_from_descriptor, apply_brush_tip_params,
        apply_texture_params_from_root, parse_dual_brush_settings,
    },
    image_io::{read_raw_image, read_rle_image},
    section_scan::reach_8bim_section,
};
use super::{AbrHeader, SampBrushData};

type DescriptorMap = IndexMap<String, DescriptorValue>;

pub(super) fn augment_tip_only_brushes_from_dual_refs(
    brushes: &mut Vec<AbrBrush>,
    samp_map: &HashMap<String, SampBrushData>,
) {
    use std::collections::{HashMap as StableHashMap, HashSet};

    let mut existing: HashSet<&str> = HashSet::new();
    for brush in brushes.iter() {
        if let Some(uuid) = brush.uuid.as_deref() {
            existing.insert(uuid);
        }
    }

    let mut missing: StableHashMap<String, String> = StableHashMap::new();
    for brush in brushes.iter() {
        let dual = match brush.dual_brush_settings.as_ref() {
            Some(dual) if dual.enabled => dual,
            _ => continue,
        };
        let uuid = match dual.brush_id.as_deref() {
            Some(uuid) if !uuid.is_empty() => uuid,
            _ => continue,
        };

        if existing.contains(uuid) {
            continue;
        }

        let name = dual
            .brush_name
            .as_deref()
            .unwrap_or(uuid)
            .trim_end_matches('\0')
            .to_string();
        missing.entry(uuid.to_string()).or_insert(name);
    }

    for (uuid, name) in missing {
        let samp = match samp_map.get(&uuid) {
            Some(samp) => samp,
            None => {
                tracing::warn!(
                    "[ABR] dual brush references samp uuid '{}' but no samp data found",
                    uuid
                );
                continue;
            }
        };

        brushes.push(AbrBrush {
            name,
            uuid: Some(uuid),
            tip_image: Some(samp.tip_image.clone()),
            diameter: samp.diameter,
            spacing: AbrDefaults::SPACING,
            angle: AbrDefaults::ANGLE,
            roundness: AbrDefaults::ROUNDNESS,
            hardness: None,
            dynamics: Some(AbrDynamics::default()),
            is_computed: false,
            is_tip_only: true,
            texture_settings: None,
            dual_brush_settings: None,
            shape_dynamics_enabled: None,
            shape_dynamics: None,
            scatter_enabled: None,
            scatter: None,
            color_dynamics_enabled: None,
            color_dynamics: None,
            transfer_enabled: None,
            transfer: None,
            wet_edge_enabled: None,
            buildup_enabled: None,
            noise_enabled: None,
            base_opacity: None,
            base_flow: None,
        });
    }
}

pub(super) fn parse_samp_data(
    cursor: &mut Cursor<&[u8]>,
    header: &AbrHeader,
) -> Result<HashMap<String, SampBrushData>, AbrError> {
    let mut map = HashMap::new();
    let origin = cursor.position();

    if reach_8bim_section(cursor, "samp")? {
        let section_size = cursor.read_u32::<BigEndian>()?;
        let section_end = cursor.position() + section_size as u64;
        let mut brush_id = 0;

        while cursor.position() < section_end {
            match parse_single_samp_entry(cursor, header, brush_id) {
                Ok(data) => {
                    if let Some(uuid) = data.uuid.clone() {
                        map.insert(uuid, data);
                    } else {
                        map.insert(format!("id-{}", brush_id), data);
                    }
                    brush_id += 1;
                }
                Err(error) => {
                    tracing::warn!("Failed to parse samp entry #{}: {}", brush_id, error);
                    break;
                }
            }
        }
    }

    cursor.seek(SeekFrom::Start(origin))?;
    Ok(map)
}

fn parse_single_samp_entry(
    cursor: &mut Cursor<&[u8]>,
    header: &AbrHeader,
    id: u32,
) -> Result<SampBrushData, AbrError> {
    let brush_size = cursor.read_u32::<BigEndian>()?;
    let aligned_size = (brush_size + 3) & !3;
    let next_brush = cursor.position() + aligned_size as u64;

    let mut key_bytes = [0u8; 37];
    cursor.read_exact(&mut key_bytes)?;

    let uuid_str = String::from_utf8_lossy(&key_bytes).to_string();
    let clean_uuid = uuid_str.trim_matches(char::from(0)).trim();
    let final_uuid = clean_uuid
        .strip_prefix('$')
        .unwrap_or(clean_uuid)
        .to_string();

    let uuid = if final_uuid.len() >= 36 {
        Some(final_uuid)
    } else {
        Some(format!("id-{}", id))
    };

    if header.subversion == 1 {
        cursor.seek(SeekFrom::Current(10))?;
    } else {
        cursor.seek(SeekFrom::Current(264))?;
    }

    let top = cursor.read_i32::<BigEndian>()?;
    let left = cursor.read_i32::<BigEndian>()?;
    let bottom = cursor.read_i32::<BigEndian>()?;
    let right = cursor.read_i32::<BigEndian>()?;
    let depth = cursor.read_u16::<BigEndian>()?;
    let compression = cursor.read_u8()?;
    let width = (right - left) as u32;
    let height = (bottom - top) as u32;

    if width == 0 || height == 0 {
        cursor.seek(SeekFrom::Start(next_brush))?;
        return Err(AbrError::InvalidFile("Zero dimension brush".into()));
    }

    let image_data = if compression == 0 {
        read_raw_image(cursor, width, height, depth)?
    } else {
        read_rle_image(cursor, height)?
    };

    let raw_image = GrayscaleImage::new(width, height, image_data);
    let normalized = normalize_brush_texture(&raw_image);
    cursor.seek(SeekFrom::Start(next_brush))?;

    Ok(SampBrushData {
        uuid,
        tip_image: normalized,
        diameter: width as f32,
        spacing: AbrDefaults::SPACING,
        angle: AbrDefaults::ANGLE,
        roundness: AbrDefaults::ROUNDNESS,
        depth,
    })
}

fn find_primary_sampled_data_uuid(brush_desc: &DescriptorMap) -> Option<String> {
    if let Some(DescriptorValue::Descriptor(brsh)) = brush_desc.get("Brsh") {
        if let Some(DescriptorValue::String(sampled_data)) = brsh.get("sampledData") {
            return Some(sampled_data.clone());
        }
    }

    if let Some(DescriptorValue::String(sampled_data)) = brush_desc.get("sampledData") {
        return Some(sampled_data.clone());
    }

    None
}

pub(super) fn create_brush_from_descriptor_entry(
    brush_desc: &DescriptorMap,
    index: usize,
    samp_map: &HashMap<String, SampBrushData>,
) -> AbrBrush {
    let name = brush_desc
        .get("Nm  ")
        .and_then(|value| match value {
            DescriptorValue::String(name) => Some(name.clone()),
            _ => None,
        })
        .unwrap_or_else(|| format!("Brush {}", index + 1));

    let target_uuid = find_primary_sampled_data_uuid(brush_desc);
    let mut brush = if let Some(uuid) = target_uuid.as_ref() {
        if let Some(samp_data) = samp_map.get(uuid) {
            AbrBrush {
                name: name.clone(),
                uuid: Some(uuid.clone()),
                tip_image: Some(samp_data.tip_image.clone()),
                diameter: samp_data.diameter,
                spacing: samp_data.spacing,
                angle: samp_data.angle,
                roundness: samp_data.roundness,
                hardness: None,
                dynamics: Some(AbrDynamics::default()),
                is_computed: false,
                is_tip_only: false,
                texture_settings: None,
                dual_brush_settings: None,
                shape_dynamics_enabled: None,
                shape_dynamics: None,
                scatter_enabled: None,
                scatter: None,
                color_dynamics_enabled: None,
                color_dynamics: None,
                transfer_enabled: None,
                transfer: None,
                wet_edge_enabled: None,
                buildup_enabled: None,
                noise_enabled: None,
                base_opacity: None,
                base_flow: None,
            }
        } else {
            tracing::warn!("Brush '{}' has UUID {} but no samp data found", name, uuid);
            AbrBrush {
                name: name.clone(),
                uuid: Some(uuid.clone()),
                tip_image: None,
                diameter: 10.0,
                spacing: 0.25,
                angle: 0.0,
                roundness: 1.0,
                hardness: None,
                dynamics: None,
                is_computed: false,
                is_tip_only: false,
                texture_settings: None,
                dual_brush_settings: None,
                shape_dynamics_enabled: None,
                shape_dynamics: None,
                scatter_enabled: None,
                scatter: None,
                color_dynamics_enabled: None,
                color_dynamics: None,
                transfer_enabled: None,
                transfer: None,
                wet_edge_enabled: None,
                buildup_enabled: None,
                noise_enabled: None,
                base_opacity: None,
                base_flow: None,
            }
        }
    } else {
        let mut diameter = 10.0;
        let mut hardness = 1.0;
        let mut roundness = 1.0;
        let mut angle = 0.0;
        let mut spacing = 0.25;

        if let Some(DescriptorValue::Descriptor(brsh)) = brush_desc.get("Brsh") {
            if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Dmtr") {
                diameter = *value as f32;
            }
            if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Hrdn") {
                hardness = (*value as f32) / 100.0;
            }
            if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Rndn") {
                roundness = (*value as f32) / 100.0;
            }
            if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Angl") {
                angle = *value as f32;
            }
            if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Spcn") {
                spacing = (*value as f32) / 100.0;
            }
        }

        let tip_image = generate_computed_tip(diameter, hardness, roundness, angle);
        AbrBrush {
            name: name.clone(),
            uuid: None,
            tip_image: Some(tip_image),
            diameter,
            spacing,
            angle,
            roundness,
            hardness: Some(hardness * 100.0),
            dynamics: Some(AbrDynamics::default()),
            is_computed: true,
            is_tip_only: false,
            texture_settings: None,
            dual_brush_settings: None,
            shape_dynamics_enabled: None,
            shape_dynamics: None,
            scatter_enabled: None,
            scatter: None,
            color_dynamics_enabled: None,
            color_dynamics: None,
            transfer_enabled: None,
            transfer: None,
            wet_edge_enabled: None,
            buildup_enabled: None,
            noise_enabled: None,
            base_opacity: None,
            base_flow: None,
        }
    };

    let use_texture = matches!(
        brush_desc.get("useTexture"),
        Some(DescriptorValue::Boolean(true))
    );
    if use_texture {
        if let Some(DescriptorValue::Descriptor(txtr)) = brush_desc.get("Txtr") {
            let mut settings = parse_texture_settings(txtr);
            apply_texture_params_from_root(brush_desc, &mut settings);
            brush.texture_settings = Some(settings);
        }
    }

    let use_dual_brush_root = matches!(
        brush_desc.get("useDualBrush"),
        Some(DescriptorValue::Boolean(true))
    );
    let use_dual_brush_nested = match brush_desc.get("dualBrush") {
        Some(DescriptorValue::Descriptor(descriptor)) => {
            matches!(
                descriptor.get("useDualBrush"),
                Some(DescriptorValue::Boolean(true))
            )
        }
        _ => false,
    };
    if use_dual_brush_root || use_dual_brush_nested {
        brush.dual_brush_settings = parse_dual_brush_settings(brush_desc);
    }

    if let Some(DescriptorValue::Descriptor(brsh)) = brush_desc.get("Brsh") {
        apply_brush_tip_params(brsh, &mut brush);
    }
    apply_advanced_dynamics_from_descriptor(brush_desc, &mut brush);

    brush
}

pub(super) fn create_brushes_from_desc(
    desc_data: &[u8],
    samp_map: &HashMap<String, SampBrushData>,
) -> Result<Vec<AbrBrush>, AbrError> {
    let mut brushes = Vec::new();
    let descriptor = parse_descriptor(&mut Cursor::new(desc_data))?;

    if let Some(DescriptorValue::List(brush_list)) = descriptor.get("Brsh") {
        for (index, item) in brush_list.iter().enumerate() {
            if let DescriptorValue::Descriptor(brush_desc) = item {
                brushes.push(create_brush_from_descriptor_entry(
                    brush_desc, index, samp_map,
                ));
            }
        }
    }

    Ok(brushes)
}

fn generate_computed_tip(
    diameter: f32,
    hardness: f32,
    roundness: f32,
    angle: f32,
) -> GrayscaleImage {
    let size = diameter.ceil() as u32;
    let width = size.max(1);
    let height = size.max(1);
    let mut data = vec![0u8; (width * height) as usize];

    let center_x = width as f32 / 2.0;
    let center_y = height as f32 / 2.0;
    let radius = diameter / 2.0;
    let hard_factor = hardness.clamp(0.0, 1.0);
    let ry = roundness.clamp(0.01, 1.0);
    let rx = 1.0;
    let angle_rad = angle.to_radians();
    let cos_a = angle_rad.cos();
    let sin_a = angle_rad.sin();

    for y in 0..height {
        for x in 0..width {
            let dx = x as f32 - center_x + 0.5;
            let dy = y as f32 - center_y + 0.5;
            let rot_x = dx * cos_a + dy * sin_a;
            let rot_y = -dx * sin_a + dy * cos_a;
            let dist = ((rot_x / rx).powi(2) + (rot_y / ry).powi(2)).sqrt();

            let falloff_start = radius * hard_factor;
            let falloff_width = radius - falloff_start;
            let alpha = if dist >= radius {
                0.0
            } else if dist < falloff_start {
                1.0
            } else {
                1.0 - (dist - falloff_start) / falloff_width.max(0.001)
            };

            data[(y * width + x) as usize] = (alpha.clamp(0.0, 1.0) * 255.0) as u8;
        }
    }

    GrayscaleImage {
        width,
        height,
        data,
    }
}

fn parse_texture_settings(txtr: &DescriptorMap) -> TextureSettings {
    let mut settings = TextureSettings {
        enabled: true,
        ..Default::default()
    };

    if let Some(DescriptorValue::String(id)) = txtr.get("Idnt") {
        settings.pattern_uuid = Some(id.clone());
        settings.pattern_id = Some(id.clone());
    }

    if let Some(DescriptorValue::String(name)) = txtr.get("PtNm") {
        settings.pattern_name = Some(name.clone());
    } else if let Some(DescriptorValue::String(name)) = txtr.get("Nm  ") {
        settings.pattern_name = Some(name.clone());
    }

    settings
}
