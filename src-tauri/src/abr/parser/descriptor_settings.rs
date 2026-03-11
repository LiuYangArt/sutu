use indexmap::IndexMap;

use super::super::descriptor::DescriptorValue;
use super::super::types::{
    AbrBrush, ColorDynamicsSettings, ControlSource, DualBlendMode, DualBrushSettings,
    ScatterSettings, ShapeDynamicsSettings, TextureBlendMode, TextureSettings, TransferSettings,
};

type DescriptorMap = IndexMap<String, DescriptorValue>;

pub(super) fn apply_texture_params_from_root(
    brush_desc: &DescriptorMap,
    settings: &mut TextureSettings,
) {
    if let Some(DescriptorValue::UnitFloat { value, .. }) = brush_desc.get("textureScale") {
        settings.scale = *value as f32;
    }

    if let Some(DescriptorValue::Integer(value)) = brush_desc.get("textureBrightness") {
        settings.brightness = *value;
    } else if let Some(DescriptorValue::LargeInteger(value)) = brush_desc.get("textureBrightness") {
        settings.brightness = *value as i32;
    }

    if let Some(DescriptorValue::Integer(value)) = brush_desc.get("textureContrast") {
        settings.contrast = *value;
    } else if let Some(DescriptorValue::LargeInteger(value)) = brush_desc.get("textureContrast") {
        settings.contrast = *value as i32;
    }

    if let Some(DescriptorValue::UnitFloat { value, .. }) = brush_desc.get("textureDepth") {
        settings.depth = *value as f32;
    }

    if let Some(DescriptorValue::UnitFloat { value, .. }) = brush_desc.get("minimumDepth") {
        settings.minimum_depth = *value as f32;
    }

    if let Some(DescriptorValue::Enum { value, .. }) = brush_desc.get("textureBlendMode") {
        settings.mode = parse_texture_blend_mode_code(value);
    }

    if let Some(DescriptorValue::Boolean(value)) = brush_desc.get("InvT") {
        settings.invert = *value;
    }

    if let Some(DescriptorValue::Boolean(value)) = brush_desc.get("TxtC") {
        settings.texture_each_tip = *value;
    }
}

pub(super) fn apply_brush_tip_params(brsh: &DescriptorMap, brush: &mut AbrBrush) {
    if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Dmtr") {
        brush.diameter = *value as f32;
    }

    if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Spcn") {
        brush.spacing = (*value as f32) / 100.0;
    }

    if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Angl") {
        brush.angle = normalize_imported_tip_angle(*value as f32, brush.is_computed);
    }

    if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Rndn") {
        brush.roundness = (*value as f32) / 100.0;
    }

    if let Some(DescriptorValue::UnitFloat { value, .. }) = brsh.get("Hrdn") {
        brush.hardness = Some(*value as f32);
    }
}

pub(super) fn apply_advanced_dynamics_from_descriptor(
    brush_desc: &DescriptorMap,
    brush: &mut AbrBrush,
) {
    if let Some(opacity) = get_ratio_0_1(brush_desc, &["Opct", "opacity", "Opacity", "Opac"]) {
        brush.base_opacity = Some(opacity);
    }
    if let Some(flow) = get_ratio_0_1(brush_desc, &["Flw ", "flow", "Flow"]) {
        brush.base_flow = Some(flow);
    }
    if let Some(enabled) = get_bool(
        brush_desc,
        &["Wtdg", "wetEdge", "wetEdges", "useWetEdge", "useWetEdges"],
    ) {
        brush.wet_edge_enabled = Some(enabled);
    }
    if let Some(enabled) = get_bool(brush_desc, &["Nose", "noise", "useNoise"]) {
        brush.noise_enabled = Some(enabled);
    }
    if let Some(enabled) = get_bool(
        brush_desc,
        &[
            "Rpt ",
            "repeat",
            "buildUp",
            "buildup",
            "useBuildUp",
            "useBuildup",
        ],
    ) {
        brush.buildup_enabled = Some(enabled);
    }

    let mut shape = ShapeDynamicsSettings::default();
    let mut has_shape_info = false;
    let shdy_desc = get_descriptor(brush_desc, &["ShDy"]);

    if let Some(enabled) = get_bool(brush_desc, &["useTipDynamics"])
        .or_else(|| shdy_desc.and_then(|descriptor| get_bool(descriptor, &["useTipDynamics"])))
    {
        brush.shape_dynamics_enabled = Some(enabled);
        has_shape_info = true;
    } else if shdy_desc.is_some() {
        brush.shape_dynamics_enabled = Some(true);
        has_shape_info = true;
    }

    let root_minimum_diameter = get_number(brush_desc, &["minimumDiameter"])
        .or_else(|| shdy_desc.and_then(|descriptor| get_number(descriptor, &["minimumDiameter"])));

    if let Some(size_descriptor) = get_descriptor(brush_desc, &["szVr", "szDy"])
        .or_else(|| shdy_desc.and_then(|descriptor| get_descriptor(descriptor, &["szVr", "szDy"])))
    {
        has_shape_info = true;
        if let Some(value) = size_descriptor.get("bVTy") {
            shape.size_control = parse_control_source(value);
        }
        if let Some(value) = get_number(size_descriptor, &["jitter"]) {
            shape.size_jitter = (value as f32).clamp(0.0, 100.0);
        }
        if let Some(value) = root_minimum_diameter {
            shape.minimum_diameter = (value as f32).clamp(0.0, 100.0);
        } else if let Some(value) = get_number(
            size_descriptor,
            &["Mnm ", "minimumDiameter", "Mnm", "minimum"],
        ) {
            shape.minimum_diameter = (value as f32).clamp(0.0, 100.0);
        }
    } else if let Some(value) = root_minimum_diameter {
        has_shape_info = true;
        shape.minimum_diameter = (value as f32).clamp(0.0, 100.0);
    }

    if let Some(angle_descriptor) = get_descriptor(brush_desc, &["angleDynamics"])
        .or_else(|| shdy_desc.and_then(|descriptor| get_descriptor(descriptor, &["angleDynamics"])))
    {
        has_shape_info = true;
        if let Some(value) = angle_descriptor.get("bVTy") {
            shape.angle_control = parse_control_source(value);
        }
        if let Some((unit, value)) = get_unit_number(angle_descriptor, &["jitter"]) {
            let degrees = match unit.as_deref() {
                Some("#Ang") => value,
                Some("#Prc") => value * 3.6,
                _ => value,
            };
            shape.angle_jitter = (degrees as f32).clamp(0.0, 360.0);
        }
    }

    let root_minimum_roundness = get_number(brush_desc, &["minimumRoundness"])
        .or_else(|| shdy_desc.and_then(|descriptor| get_number(descriptor, &["minimumRoundness"])));

    if let Some(roundness_descriptor) =
        get_descriptor(brush_desc, &["roundnessDynamics"]).or_else(|| {
            shdy_desc.and_then(|descriptor| get_descriptor(descriptor, &["roundnessDynamics"]))
        })
    {
        has_shape_info = true;
        if let Some(value) = roundness_descriptor.get("bVTy") {
            shape.roundness_control = parse_control_source(value);
        }
        if let Some(value) = get_number(roundness_descriptor, &["jitter"]) {
            shape.roundness_jitter = (value as f32).clamp(0.0, 100.0);
        }
        if let Some(value) = root_minimum_roundness {
            shape.minimum_roundness = (value as f32).clamp(0.0, 100.0);
        } else if let Some(value) = get_number(
            roundness_descriptor,
            &["Mnm ", "minimumRoundness", "Mnm", "minimum"],
        ) {
            shape.minimum_roundness = (value as f32).clamp(0.0, 100.0);
        }
    } else if let Some(value) = root_minimum_roundness {
        has_shape_info = true;
        shape.minimum_roundness = (value as f32).clamp(0.0, 100.0);
    }

    if let Some(value) = get_bool(brush_desc, &["flipX"]) {
        has_shape_info = true;
        shape.flip_x_jitter = value;
    }
    if let Some(value) = get_bool(brush_desc, &["flipY"]) {
        has_shape_info = true;
        shape.flip_y_jitter = value;
    }

    if has_shape_info {
        if brush.shape_dynamics_enabled.is_none() {
            let active = shape.size_control != ControlSource::Off
                || shape.size_jitter > 0.0
                || shape.minimum_diameter > 0.0
                || shape.angle_control != ControlSource::Off
                || shape.angle_jitter > 0.0
                || shape.roundness_control != ControlSource::Off
                || shape.roundness_jitter > 0.0
                || shape.minimum_roundness > 0.0
                || shape.flip_x_jitter
                || shape.flip_y_jitter;
            brush.shape_dynamics_enabled = Some(active);
        }
        brush.shape_dynamics = Some(shape);
    }

    let mut scatter = ScatterSettings::default();
    let mut has_scatter_info = false;
    if let Some(enabled) = get_bool(brush_desc, &["useScatter"]) {
        brush.scatter_enabled = Some(enabled);
        has_scatter_info = true;
    }
    if let Some(value) = get_number(brush_desc, &["Scat", "Sctr", "scatter"]) {
        scatter.scatter = (value as f32).clamp(0.0, 1000.0);
        has_scatter_info = true;
    }
    if let Some(value) = get_bool(brush_desc, &["bothAxes"]) {
        scatter.both_axes = value;
        has_scatter_info = true;
    }
    if let Some(value) = get_number(brush_desc, &["Cnt "]) {
        scatter.count = (value.round() as i32).clamp(1, 16) as u32;
        has_scatter_info = true;
    }
    if let Some(scatter_descriptor) = get_descriptor(brush_desc, &["scatterDynamics"]) {
        has_scatter_info = true;
        if let Some(value) = scatter_descriptor.get("bVTy") {
            scatter.scatter_control = parse_control_source(value);
        }
        if scatter.scatter <= 0.0 {
            if let Some(value) = get_number(scatter_descriptor, &["jitter"]) {
                scatter.scatter = (value as f32).clamp(0.0, 1000.0);
            }
        }
    }
    if let Some(count_descriptor) = get_descriptor(brush_desc, &["countDynamics"]) {
        has_scatter_info = true;
        if let Some(value) = count_descriptor.get("bVTy") {
            scatter.count_control = parse_control_source(value);
        }
        if let Some(value) = get_number(count_descriptor, &["jitter"]) {
            scatter.count_jitter = (value as f32).clamp(0.0, 100.0);
        }
    }

    if has_scatter_info {
        if brush.scatter_enabled.is_none() {
            let active = scatter.scatter > 0.0
                || scatter.both_axes
                || scatter.count != 1
                || scatter.count_jitter > 0.0
                || scatter.scatter_control != ControlSource::Off
                || scatter.count_control != ControlSource::Off;
            brush.scatter_enabled = Some(active);
        }
        brush.scatter = Some(scatter);
    }

    let mut transfer = TransferSettings::default();
    let mut has_transfer_info = false;
    let root_minimum_opacity =
        get_number(brush_desc, &["minimumOpacity"]).map(|value| (value as f32).clamp(0.0, 100.0));
    let root_minimum_flow =
        get_number(brush_desc, &["minimumFlow"]).map(|value| (value as f32).clamp(0.0, 100.0));

    if let Some(opacity_descriptor) = get_descriptor(brush_desc, &["opVr", "opDy"]) {
        has_transfer_info = true;
        if let Some(value) = opacity_descriptor.get("bVTy") {
            transfer.opacity_control = parse_control_source(value);
        }
        if let Some(value) = get_number(opacity_descriptor, &["jitter"]) {
            transfer.opacity_jitter = (value as f32).clamp(0.0, 100.0);
        }
        if let Some(value) = root_minimum_opacity.or_else(|| {
            get_number(opacity_descriptor, &["Mnm ", "Mnm", "minimumOpacity"])
                .map(|number| (number as f32).clamp(0.0, 100.0))
        }) {
            transfer.minimum_opacity = value;
        }
    } else if let Some(value) = root_minimum_opacity {
        has_transfer_info = true;
        transfer.minimum_opacity = value;
    }

    if let Some(flow_descriptor) =
        get_descriptor(brush_desc, &["prVr", "flVr", "flDy", "flowDynamics"])
    {
        has_transfer_info = true;
        if let Some(value) = flow_descriptor.get("bVTy") {
            transfer.flow_control = parse_control_source(value);
        }
        if let Some(value) = get_number(flow_descriptor, &["jitter"]) {
            transfer.flow_jitter = (value as f32).clamp(0.0, 100.0);
        }
        if let Some(value) = root_minimum_flow.or_else(|| {
            get_number(flow_descriptor, &["Mnm ", "Mnm", "minimumFlow"])
                .map(|number| (number as f32).clamp(0.0, 100.0))
        }) {
            transfer.minimum_flow = value;
        }
    } else if let Some(value) = root_minimum_flow {
        has_transfer_info = true;
        transfer.minimum_flow = value;
    }

    if has_transfer_info {
        let active = transfer.opacity_control != ControlSource::Off
            || transfer.opacity_jitter > 0.0
            || transfer.minimum_opacity > 0.0
            || transfer.flow_control != ControlSource::Off
            || transfer.flow_jitter > 0.0
            || transfer.minimum_flow > 0.0;
        brush.transfer_enabled = Some(active);
        brush.transfer = Some(transfer);
    }

    let mut color = ColorDynamicsSettings::default();
    let mut has_color_info = false;
    if let Some(color_descriptor) = get_descriptor(brush_desc, &["colorDynamics", "ClrD", "ClDy"]) {
        has_color_info = true;
        if let Some(value) = get_number(color_descriptor, &["HueJ", "H   "]) {
            color.hue_jitter = (value as f32).clamp(0.0, 100.0);
        }
        if let Some(value) = get_number(color_descriptor, &["Satr", "Strt"]) {
            color.saturation_jitter = (value as f32).clamp(0.0, 100.0);
        }
        if let Some(value) = get_number(color_descriptor, &["Brgh"]) {
            color.brightness_jitter = (value as f32).clamp(0.0, 100.0);
        }
        if let Some(value) = get_number(color_descriptor, &["purity"]) {
            color.purity = (value as f32).clamp(-100.0, 100.0);
        }
        if let Some(value) = get_bool(
            color_descriptor,
            &["colorDynamicsPerTip", "applyPerTip", "colorPerTip"],
        ) {
            color.apply_per_tip = value;
        }

        if let Some(foreground_background) = get_descriptor(color_descriptor, &["fgbg", "clVr"]) {
            if let Some(value) = foreground_background.get("bVTy") {
                color.foreground_background_control = parse_control_source(value);
            }
            if let Some(value) = get_number(foreground_background, &["jitter"]) {
                color.foreground_background_jitter = (value as f32).clamp(0.0, 100.0);
            }
        } else if let Some(value) = get_number(color_descriptor, &["F/B", "FgBg", "BgFg"]) {
            color.foreground_background_jitter = (value as f32).clamp(0.0, 100.0);
        }
    }

    if let Some(foreground_background) = get_descriptor(brush_desc, &["clVr", "fgbg"]) {
        has_color_info = true;
        if let Some(value) = foreground_background.get("bVTy") {
            color.foreground_background_control = parse_control_source(value);
        }
        if let Some(value) = get_number(foreground_background, &["jitter"]) {
            color.foreground_background_jitter = (value as f32).clamp(0.0, 100.0);
        }
    } else if let Some(value) = get_number(brush_desc, &["F/B", "FgBg", "BgFg"]) {
        has_color_info = true;
        color.foreground_background_jitter = (value as f32).clamp(0.0, 100.0);
    }
    if let Some(value) = get_number(brush_desc, &["H   ", "HueJ"]) {
        has_color_info = true;
        color.hue_jitter = (value as f32).clamp(0.0, 100.0);
    }
    if let Some(value) = get_number(brush_desc, &["Strt", "Satr"]) {
        has_color_info = true;
        color.saturation_jitter = (value as f32).clamp(0.0, 100.0);
    }
    if let Some(value) = get_number(brush_desc, &["Brgh"]) {
        has_color_info = true;
        color.brightness_jitter = (value as f32).clamp(0.0, 100.0);
    }
    if let Some(value) = get_number(brush_desc, &["purity"]) {
        has_color_info = true;
        color.purity = (value as f32).clamp(-100.0, 100.0);
    }
    if let Some(value) = get_bool(
        brush_desc,
        &["colorDynamicsPerTip", "applyPerTip", "colorPerTip"],
    ) {
        has_color_info = true;
        color.apply_per_tip = value;
    }

    if has_color_info {
        let active = color.foreground_background_jitter > 0.0
            || color.foreground_background_control != ControlSource::Off
            || color.hue_jitter > 0.0
            || color.saturation_jitter > 0.0
            || color.brightness_jitter > 0.0
            || color.purity != 0.0;
        brush.color_dynamics_enabled = Some(active);
        brush.color_dynamics = Some(color);
    }
}

pub(super) fn parse_dual_brush_settings(brush_desc: &DescriptorMap) -> Option<DualBrushSettings> {
    let dual_desc = match brush_desc.get("dualBrush") {
        Some(DescriptorValue::Descriptor(descriptor)) => descriptor,
        _ => return None,
    };

    let enabled = if let Some(DescriptorValue::Boolean(value)) = dual_desc.get("useDualBrush") {
        *value
    } else if let Some(DescriptorValue::Boolean(value)) = brush_desc.get("useDualBrush") {
        *value
    } else {
        true
    };

    let mut settings = DualBrushSettings {
        enabled,
        ..Default::default()
    };

    if let Some(DescriptorValue::Boolean(value)) = dual_desc.get("Flip") {
        settings.flip = *value;
    } else if let Some(DescriptorValue::Boolean(value)) = brush_desc.get("Flip") {
        settings.flip = *value;
    }

    if let Some(DescriptorValue::Enum { value, .. }) = dual_desc.get("BlnM") {
        settings.mode = match value.as_str() {
            "Mltp" => DualBlendMode::Multiply,
            "Drkn" => DualBlendMode::Darken,
            "Ovrl" => DualBlendMode::Overlay,
            "CDdg" => DualBlendMode::ColorDodge,
            "CBrn" => DualBlendMode::ColorBurn,
            "LBrn" => DualBlendMode::LinearBurn,
            "HrdM" => DualBlendMode::HardMix,
            "LnrH" => DualBlendMode::LinearHeight,
            _ => DualBlendMode::Multiply,
        };
    }

    let use_scatter = matches!(
        dual_desc.get("useScatter"),
        Some(DescriptorValue::Boolean(true))
    );
    if use_scatter {
        if let Some(value) = get_number(dual_desc, &["Sctr", "Scat", "scatter"]) {
            settings.scatter = (value as f32).clamp(0.0, 1000.0);
        } else if let Some(scatter_descriptor) = get_descriptor(dual_desc, &["scatterDynamics"]) {
            if let Some(value) = get_number(scatter_descriptor, &["jitter"]) {
                settings.scatter = (value as f32).clamp(0.0, 1000.0);
            }
        }
    }

    if let Some(DescriptorValue::Boolean(value)) = dual_desc.get("bothAxes") {
        settings.both_axes = *value;
    }

    if let Some(value) = get_number(dual_desc, &["Cnt "]) {
        settings.count = (value.round() as i32).clamp(1, 16) as u32;
    }

    if let Some(DescriptorValue::Descriptor(dual_brush)) = dual_desc.get("Brsh") {
        if let Some(DescriptorValue::UnitFloat { value, .. }) = dual_brush.get("Dmtr") {
            settings.size = *value as f32;
        }
        if let Some(DescriptorValue::UnitFloat { value, .. }) = dual_brush.get("Rndn") {
            settings.roundness = *value as f32;
        }
        if let Some(DescriptorValue::UnitFloat { value, .. }) = dual_brush.get("Spcn") {
            settings.spacing = (*value as f32) / 100.0;
        }
        if let Some(DescriptorValue::String(uuid)) = dual_brush.get("sampledData") {
            settings.brush_id = Some(uuid.clone());
        }
        if let Some(DescriptorValue::String(name)) = dual_brush.get("Nm  ") {
            settings.brush_name = Some(name.clone());
        }
    }

    let main_size = match brush_desc.get("Brsh") {
        Some(DescriptorValue::Descriptor(main_brush)) => match main_brush.get("Dmtr") {
            Some(DescriptorValue::UnitFloat { value, .. }) => *value as f32,
            _ => 0.0,
        },
        _ => 0.0,
    };
    let ratio = if main_size > 0.0 {
        settings.size / main_size
    } else {
        1.0
    };
    settings.size_ratio = if ratio.is_finite() {
        ratio.clamp(0.0, 10.0)
    } else {
        1.0
    };

    Some(settings)
}

fn get_descriptor<'a>(desc: &'a DescriptorMap, keys: &[&str]) -> Option<&'a DescriptorMap> {
    for key in keys {
        if let Some(DescriptorValue::Descriptor(descriptor)) = desc.get(*key) {
            return Some(descriptor);
        }
    }
    None
}

fn get_bool(desc: &DescriptorMap, keys: &[&str]) -> Option<bool> {
    for key in keys {
        if let Some(DescriptorValue::Boolean(value)) = desc.get(*key) {
            return Some(*value);
        }
    }
    None
}

fn get_number(desc: &DescriptorMap, keys: &[&str]) -> Option<f64> {
    get_unit_number(desc, keys).map(|(_, value)| value)
}

fn get_unit_number(desc: &DescriptorMap, keys: &[&str]) -> Option<(Option<String>, f64)> {
    for key in keys {
        match desc.get(*key) {
            Some(DescriptorValue::UnitFloat { unit, value }) => {
                return Some((Some(unit.clone()), *value))
            }
            Some(DescriptorValue::Double(value)) => return Some((None, *value)),
            Some(DescriptorValue::Integer(value)) => return Some((None, *value as f64)),
            Some(DescriptorValue::LargeInteger(value)) => return Some((None, *value as f64)),
            _ => continue,
        }
    }
    None
}

fn get_ratio_0_1(desc: &DescriptorMap, keys: &[&str]) -> Option<f32> {
    let (unit, value) = get_unit_number(desc, keys)?;
    let mut normalized = value as f32;

    match unit.as_deref() {
        Some("#Prc") => normalized /= 100.0,
        _ if normalized > 1.0 => normalized /= 100.0,
        _ => {}
    }

    Some(normalized.clamp(0.01, 1.0))
}

fn parse_control_source(value: &DescriptorValue) -> ControlSource {
    let numeric = match value {
        DescriptorValue::Integer(value) => Some(*value as i64),
        DescriptorValue::LargeInteger(value) => Some(*value),
        _ => None,
    };

    if let Some(code) = numeric {
        return match code {
            0 => ControlSource::Off,
            1 => ControlSource::Fade,
            2 => ControlSource::PenPressure,
            3 => ControlSource::PenTilt,
            4 => ControlSource::Rotation,
            6 => ControlSource::Direction,
            7 => ControlSource::Initial,
            _ => ControlSource::Off,
        };
    }

    match value {
        DescriptorValue::Enum { value, .. } => match value.as_str() {
            "Fad " => ControlSource::Fade,
            "PnPr" => ControlSource::PenPressure,
            "PnTl" => ControlSource::PenTilt,
            "Rttn" => ControlSource::Rotation,
            "Drcn" => ControlSource::Direction,
            "Init" | "InIt" => ControlSource::Initial,
            other => {
                tracing::debug!("[ABR] Unknown control source enum: {}", other);
                ControlSource::Off
            }
        },
        _ => ControlSource::Off,
    }
}

fn normalize_imported_tip_angle(angle: f32, is_computed: bool) -> f32 {
    if is_computed {
        angle
    } else {
        -angle
    }
}

fn parse_texture_blend_mode_code(value: &str) -> TextureBlendMode {
    match value {
        "Mltp" => TextureBlendMode::Multiply,
        "Sbt " => TextureBlendMode::Subtract,
        "Drkn" => TextureBlendMode::Darken,
        "Ovrl" => TextureBlendMode::Overlay,
        "CldD" | "CDdg" => TextureBlendMode::ColorDodge,
        "CldB" | "CBrn" => TextureBlendMode::ColorBurn,
        "LnrB" | "LBrn" => TextureBlendMode::LinearBurn,
        "HrdM" => TextureBlendMode::HardMix,
        "LnrH" => TextureBlendMode::LinearHeight,
        "Hght" => TextureBlendMode::Height,
        other => {
            tracing::debug!(
                "[ABR] Unknown textureBlendMode enum: {}, fallback to Multiply",
                other
            );
            TextureBlendMode::Multiply
        }
    }
}
