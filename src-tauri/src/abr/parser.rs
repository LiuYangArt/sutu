//! ABR file parser
//!
//! Parses Adobe Photoshop ABR brush files.
//! Supports versions 1, 2, and modern v6+ (>=6).
//!
//! Reference: Krita's kis_abr_brush_collection.cpp

mod brush_builder;
mod descriptor_settings;
mod image_io;
mod section_scan;

use std::io::{Cursor, Seek, SeekFrom};

use brush_builder::{
    augment_tip_only_brushes_from_dual_refs, create_brushes_from_desc, parse_samp_data,
};
use byteorder::{BigEndian, ReadBytesExt};

use super::defaults::AbrDefaults;
use super::error::AbrError;
use super::samp::normalize_brush_texture;
use super::types::{AbrBrush, AbrFile, AbrVersion, GrayscaleImage};
use image_io::{find_desc_section, read_raw_image, read_rle_image, read_ucs2_string};
use section_scan::{count_samples_v6, parse_patterns};

/// Preliminary brush data extracted from 'samp' section
struct SampBrushData {
    uuid: Option<String>,
    tip_image: GrayscaleImage,
    diameter: f32,
    spacing: f32,
    angle: f32,
    roundness: f32,
    #[allow(dead_code)] // Reserved for future use (multi-depth brush support)
    depth: u16,
}

/// ABR file header information
#[derive(Debug, Clone)]
struct AbrHeader {
    version: AbrVersion,
    subversion: u16,
    count: u32,
}

/// Main ABR parser
pub struct AbrParser;

impl AbrParser {
    /// Parse an ABR file from raw bytes
    pub fn parse(data: &[u8]) -> Result<AbrFile, AbrError> {
        let mut cursor = Cursor::new(data);
        let header = Self::read_header(&mut cursor)?;

        tracing::debug!(
            "ABR header: version={:?}, subversion={}, count={}",
            header.version,
            header.subversion,
            header.count
        );

        if header.count == 0 {
            return Ok(AbrFile {
                version: header.version,
                brushes: Vec::new(),
                patterns: Vec::new(),
            });
        }

        let brushes = if header.version.is_new_format() {
            Self::parse_v6(&mut cursor, &header)?
        } else {
            Self::parse_v12(&mut cursor, &header)?
        };

        let patterns = if header.version.is_new_format() {
            let mut pattern_cursor = Cursor::new(data);
            pattern_cursor.seek(SeekFrom::Start(4))?;
            parse_patterns(&mut pattern_cursor)?
        } else {
            Vec::new()
        };

        if header.version.is_new_format() {
            let mut resolved_brushes = brushes;
            for brush in &mut resolved_brushes {
                if let Some(settings) = &mut brush.texture_settings {
                    let mut linked = false;
                    if let Some(pattern_uuid) = &settings.pattern_uuid {
                        if let Some(pattern) =
                            patterns.iter().find(|pattern| &pattern.id == pattern_uuid)
                        {
                            settings.pattern_id = Some(pattern.id.clone());
                            settings.pattern_name = Some(pattern.name.clone());
                            linked = true;
                        }
                    }

                    if !linked {
                        if let Some(name) = &settings.pattern_name {
                            if let Some(pattern) =
                                patterns.iter().find(|pattern| &pattern.name == name)
                            {
                                settings.pattern_id = Some(pattern.id.clone());
                            }
                        }
                    }
                }
            }

            return Ok(AbrFile {
                version: header.version,
                brushes: resolved_brushes,
                patterns,
            });
        }

        Ok(AbrFile {
            version: header.version,
            brushes,
            patterns,
        })
    }

    fn read_header(cursor: &mut Cursor<&[u8]>) -> Result<AbrHeader, AbrError> {
        let version_num = cursor.read_u16::<BigEndian>()?;

        let version = match version_num {
            1 => AbrVersion::V1,
            2 => AbrVersion::V2,
            6 => AbrVersion::V6,
            7 => AbrVersion::V7,
            10 => AbrVersion::V10,
            value if value >= 6 => AbrVersion::V6Plus(value),
            _ => return Err(AbrError::UnsupportedVersion(version_num)),
        };

        let (subversion, count) = if version.is_new_format() {
            let subversion = cursor.read_u16::<BigEndian>()?;
            let header_end = cursor.position();
            let count = count_samples_v6(cursor, subversion)?;
            cursor.seek(SeekFrom::Start(header_end))?;
            (subversion, count)
        } else {
            let count = cursor.read_u16::<BigEndian>()? as u32;
            (0, count)
        };

        Ok(AbrHeader {
            version,
            subversion,
            count,
        })
    }

    fn parse_v12(
        cursor: &mut Cursor<&[u8]>,
        header: &AbrHeader,
    ) -> Result<Vec<AbrBrush>, AbrError> {
        let mut brushes = Vec::new();

        for index in 0..header.count {
            match Self::parse_brush_v12(cursor, header) {
                Ok(Some(brush)) => brushes.push(brush),
                Ok(None) => tracing::warn!("Skipped computed brush #{}", index),
                Err(error) => tracing::warn!("Failed to parse brush #{}: {}", index, error),
            }
        }

        Ok(brushes)
    }

    fn parse_brush_v12(
        cursor: &mut Cursor<&[u8]>,
        header: &AbrHeader,
    ) -> Result<Option<AbrBrush>, AbrError> {
        let brush_type = cursor.read_u16::<BigEndian>()?;
        let brush_size = cursor.read_u32::<BigEndian>()?;
        let next_brush = cursor.position() + brush_size as u64;

        let result = match brush_type {
            1 => {
                tracing::debug!("Computed brush found, skipping");
                None
            }
            2 => Some(Self::parse_sampled_brush_v12(cursor, header)?),
            _ => {
                tracing::warn!("Unknown brush type: {}", brush_type);
                None
            }
        };

        cursor.seek(SeekFrom::Start(next_brush))?;
        Ok(result)
    }

    fn parse_sampled_brush_v12(
        cursor: &mut Cursor<&[u8]>,
        header: &AbrHeader,
    ) -> Result<AbrBrush, AbrError> {
        cursor.seek(SeekFrom::Current(6))?;

        let name = if header.version == AbrVersion::V2 {
            read_ucs2_string(cursor)?
        } else {
            String::new()
        };

        cursor.seek(SeekFrom::Current(9))?;

        let top = cursor.read_i32::<BigEndian>()?;
        let left = cursor.read_i32::<BigEndian>()?;
        let bottom = cursor.read_i32::<BigEndian>()?;
        let right = cursor.read_i32::<BigEndian>()?;

        let depth = cursor.read_u16::<BigEndian>()?;
        let compression = cursor.read_u8()?;
        let width = (right - left) as u32;
        let height = (bottom - top) as u32;

        if width == 0 || height == 0 {
            return Err(AbrError::InvalidFile("Zero dimension brush".into()));
        }

        if height > 16384 {
            return Err(AbrError::InvalidFile("Brush too tall".into()));
        }

        let image_data = if compression == 0 {
            read_raw_image(cursor, width, height, depth)?
        } else {
            read_rle_image(cursor, height)?
        };

        let raw_image = GrayscaleImage::new(width, height, image_data);
        let normalized = normalize_brush_texture(&raw_image);

        Ok(AbrBrush {
            name: if name.is_empty() {
                format!("Brush {}", width)
            } else {
                name
            },
            uuid: None,
            tip_image: Some(normalized),
            diameter: width as f32,
            spacing: AbrDefaults::SPACING,
            angle: AbrDefaults::ANGLE,
            roundness: AbrDefaults::ROUNDNESS,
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
        })
    }

    fn parse_v6(cursor: &mut Cursor<&[u8]>, header: &AbrHeader) -> Result<Vec<AbrBrush>, AbrError> {
        let origin = cursor.position();
        let samp_map = parse_samp_data(cursor, header)?;
        cursor.seek(SeekFrom::Start(origin))?;

        let data = *cursor.get_ref();
        if let Some(desc_data) = find_desc_section(data) {
            match create_brushes_from_desc(&desc_data, &samp_map) {
                Ok(mut brushes) if !brushes.is_empty() => {
                    augment_tip_only_brushes_from_dual_refs(&mut brushes, &samp_map);
                    return Ok(brushes);
                }
                Ok(_) => tracing::warn!(
                    "Parsed desc section but found no brushes, falling back to samp order"
                ),
                Err(error) => tracing::warn!(
                    "Failed to parse desc section: {}, falling back to samp order",
                    error
                ),
            }
        } else {
            tracing::warn!("No desc section found, using samp order");
        }

        let fallback_brushes: Vec<(usize, AbrBrush)> = samp_map
            .into_values()
            .map(|data| {
                (
                    0,
                    AbrBrush {
                        name: data.uuid.clone().unwrap_or_else(|| "Unknown".into()),
                        uuid: data.uuid,
                        tip_image: Some(data.tip_image),
                        diameter: data.diameter,
                        spacing: data.spacing,
                        angle: data.angle,
                        roundness: data.roundness,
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
                    },
                )
            })
            .collect();

        Ok(fallback_brushes
            .into_iter()
            .map(|(_, brush)| brush)
            .collect())
    }
}

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod tests;

#[cfg(test)]
#[allow(clippy::unwrap_used, clippy::expect_used)]
mod sample_file_tests;
