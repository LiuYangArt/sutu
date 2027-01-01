use std::collections::HashMap;
use std::io::Cursor;

use byteorder::ReadBytesExt;
use indexmap::IndexMap;

use super::super::descriptor::DescriptorValue;
use super::super::types::TextureSettings;
use super::brush_builder::create_brush_from_descriptor_entry;
use super::descriptor_settings::{
    apply_advanced_dynamics_from_descriptor, apply_brush_tip_params,
    apply_texture_params_from_root, parse_dual_brush_settings,
};
use super::*;

type DescriptorMap = IndexMap<String, DescriptorValue>;

fn make_test_brush(name: &str) -> AbrBrush {
    AbrBrush {
        name: name.to_string(),
        uuid: None,
        tip_image: None,
        diameter: 20.0,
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

#[test]
fn test_parse_dual_brush_size_ratio() {
    let mut brush_desc: DescriptorMap = DescriptorMap::new();
    let mut main_brsh: DescriptorMap = DescriptorMap::new();
    main_brsh.insert(
        "Dmtr".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Pxl".to_string(),
            value: 100.0,
        },
    );
    brush_desc.insert("Brsh".to_string(), DescriptorValue::Descriptor(main_brsh));

    let mut dual_desc: DescriptorMap = DescriptorMap::new();
    let mut dual_brsh: DescriptorMap = DescriptorMap::new();
    dual_brsh.insert(
        "Dmtr".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Pxl".to_string(),
            value: 50.0,
        },
    );
    dual_desc.insert("Brsh".to_string(), DescriptorValue::Descriptor(dual_brsh));
    brush_desc.insert(
        "dualBrush".to_string(),
        DescriptorValue::Descriptor(dual_desc),
    );

    let settings = parse_dual_brush_settings(&brush_desc).expect("dual settings");
    assert_eq!(settings.size, 50.0);
    assert!((settings.size_ratio - 0.5).abs() < 1e-6);
}

#[test]
fn test_parse_dual_brush_size_ratio_main_missing() {
    let mut brush_desc: DescriptorMap = DescriptorMap::new();
    let mut dual_desc: DescriptorMap = DescriptorMap::new();
    let mut dual_brsh: DescriptorMap = DescriptorMap::new();
    dual_brsh.insert(
        "Dmtr".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Pxl".to_string(),
            value: 50.0,
        },
    );
    dual_desc.insert("Brsh".to_string(), DescriptorValue::Descriptor(dual_brsh));
    brush_desc.insert(
        "dualBrush".to_string(),
        DescriptorValue::Descriptor(dual_desc),
    );

    let settings = parse_dual_brush_settings(&brush_desc).expect("dual settings");
    assert_eq!(settings.size, 50.0);
    assert_eq!(settings.size_ratio, 1.0);
}

#[test]
fn test_apply_texture_params_maps_legacy_and_modern_blend_mode_codes() {
    let mut brush_desc: DescriptorMap = DescriptorMap::new();
    let mut settings = TextureSettings::default();

    let assert_mode = |mode_code: &str,
                       expected: crate::abr::types::TextureBlendMode,
                       brush_desc: &mut DescriptorMap,
                       settings: &mut TextureSettings| {
        brush_desc.insert(
            "textureBlendMode".to_string(),
            DescriptorValue::Enum {
                type_id: "BlnM".to_string(),
                value: mode_code.to_string(),
            },
        );
        apply_texture_params_from_root(brush_desc, settings);
        assert_eq!(settings.mode, expected);
    };

    assert_mode(
        "CDdg",
        crate::abr::types::TextureBlendMode::ColorDodge,
        &mut brush_desc,
        &mut settings,
    );
    assert_mode(
        "CBrn",
        crate::abr::types::TextureBlendMode::ColorBurn,
        &mut brush_desc,
        &mut settings,
    );
    assert_mode(
        "LBrn",
        crate::abr::types::TextureBlendMode::LinearBurn,
        &mut brush_desc,
        &mut settings,
    );
    assert_mode(
        "CldD",
        crate::abr::types::TextureBlendMode::ColorDodge,
        &mut brush_desc,
        &mut settings,
    );
    assert_mode(
        "CldB",
        crate::abr::types::TextureBlendMode::ColorBurn,
        &mut brush_desc,
        &mut settings,
    );
}

#[test]
fn test_apply_advanced_dynamics_from_descriptor() {
    let mut desc: DescriptorMap = DescriptorMap::new();
    desc.insert(
        "Opct".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 50.0,
        },
    );
    desc.insert(
        "Flw ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 70.0,
        },
    );

    desc.insert("useTipDynamics".to_string(), DescriptorValue::Boolean(true));
    let mut szvr: DescriptorMap = DescriptorMap::new();
    szvr.insert("bVTy".to_string(), DescriptorValue::Integer(2));
    szvr.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 12.0,
        },
    );
    szvr.insert(
        "Mnm ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 33.0,
        },
    );
    desc.insert("szVr".to_string(), DescriptorValue::Descriptor(szvr));

    let mut ang: DescriptorMap = DescriptorMap::new();
    ang.insert("bVTy".to_string(), DescriptorValue::Integer(6));
    ang.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 50.0,
        },
    );
    desc.insert(
        "angleDynamics".to_string(),
        DescriptorValue::Descriptor(ang),
    );

    let mut rnd: DescriptorMap = DescriptorMap::new();
    rnd.insert("bVTy".to_string(), DescriptorValue::Integer(0));
    rnd.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 15.0,
        },
    );
    rnd.insert(
        "Mnm ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 49.0,
        },
    );
    desc.insert(
        "roundnessDynamics".to_string(),
        DescriptorValue::Descriptor(rnd),
    );

    desc.insert("useScatter".to_string(), DescriptorValue::Boolean(true));
    desc.insert(
        "Scat".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 200.0,
        },
    );
    desc.insert("bothAxes".to_string(), DescriptorValue::Boolean(true));
    desc.insert(
        "Cnt ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 4.0,
        },
    );
    let mut scatter_dynamics: DescriptorMap = DescriptorMap::new();
    scatter_dynamics.insert("bVTy".to_string(), DescriptorValue::Integer(2));
    desc.insert(
        "scatterDynamics".to_string(),
        DescriptorValue::Descriptor(scatter_dynamics),
    );
    let mut count_dynamics: DescriptorMap = DescriptorMap::new();
    count_dynamics.insert("bVTy".to_string(), DescriptorValue::Integer(0));
    count_dynamics.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 25.0,
        },
    );
    desc.insert(
        "countDynamics".to_string(),
        DescriptorValue::Descriptor(count_dynamics),
    );

    let mut opacity_dynamics: DescriptorMap = DescriptorMap::new();
    opacity_dynamics.insert("bVTy".to_string(), DescriptorValue::Integer(2));
    opacity_dynamics.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 50.0,
        },
    );
    opacity_dynamics.insert(
        "Mnm ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 10.0,
        },
    );
    desc.insert(
        "opVr".to_string(),
        DescriptorValue::Descriptor(opacity_dynamics),
    );

    let mut flow_dynamics: DescriptorMap = DescriptorMap::new();
    flow_dynamics.insert("bVTy".to_string(), DescriptorValue::Integer(2));
    flow_dynamics.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 60.0,
        },
    );
    flow_dynamics.insert(
        "Mnm ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 20.0,
        },
    );
    desc.insert(
        "flowDynamics".to_string(),
        DescriptorValue::Descriptor(flow_dynamics),
    );

    let mut color_dynamics: DescriptorMap = DescriptorMap::new();
    color_dynamics.insert(
        "HueJ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 10.0,
        },
    );
    color_dynamics.insert(
        "Satr".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 20.0,
        },
    );
    color_dynamics.insert(
        "Brgh".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 30.0,
        },
    );
    color_dynamics.insert("purity".to_string(), DescriptorValue::Integer(-15));
    let mut fgbg: DescriptorMap = DescriptorMap::new();
    fgbg.insert("bVTy".to_string(), DescriptorValue::Integer(2));
    fgbg.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 40.0,
        },
    );
    color_dynamics.insert("fgbg".to_string(), DescriptorValue::Descriptor(fgbg));
    desc.insert(
        "colorDynamics".to_string(),
        DescriptorValue::Descriptor(color_dynamics),
    );
    desc.insert(
        "colorDynamicsPerTip".to_string(),
        DescriptorValue::Boolean(false),
    );
    desc.insert("Wtdg".to_string(), DescriptorValue::Boolean(true));
    desc.insert("Nose".to_string(), DescriptorValue::Boolean(false));
    desc.insert("Rpt ".to_string(), DescriptorValue::Boolean(true));

    let mut brush = make_test_brush("Test");
    apply_advanced_dynamics_from_descriptor(&desc, &mut brush);

    assert_eq!(brush.base_opacity, Some(0.5));
    assert_eq!(brush.base_flow, Some(0.7));
    assert_eq!(brush.wet_edge_enabled, Some(true));
    assert_eq!(brush.noise_enabled, Some(false));
    assert_eq!(brush.buildup_enabled, Some(true));

    assert_eq!(brush.shape_dynamics_enabled, Some(true));
    let shape = brush.shape_dynamics.expect("shape dynamics");
    assert_eq!(shape.size_control, crate::abr::ControlSource::PenPressure);
    assert_eq!(shape.size_jitter, 12.0);
    assert_eq!(shape.minimum_diameter, 33.0);
    assert_eq!(shape.angle_control, crate::abr::ControlSource::Direction);
    assert_eq!(shape.angle_jitter, 180.0);
    assert_eq!(shape.roundness_jitter, 15.0);
    assert_eq!(shape.minimum_roundness, 49.0);

    assert_eq!(brush.scatter_enabled, Some(true));
    let scatter = brush.scatter.expect("scatter");
    assert_eq!(
        scatter.scatter_control,
        crate::abr::ControlSource::PenPressure
    );
    assert_eq!(scatter.scatter, 200.0);
    assert!(scatter.both_axes);
    assert_eq!(scatter.count, 4);
    assert_eq!(scatter.count_jitter, 25.0);

    assert_eq!(brush.transfer_enabled, Some(true));
    let transfer = brush.transfer.expect("transfer");
    assert_eq!(
        transfer.opacity_control,
        crate::abr::ControlSource::PenPressure
    );
    assert_eq!(transfer.opacity_jitter, 50.0);
    assert_eq!(transfer.minimum_opacity, 10.0);
    assert_eq!(
        transfer.flow_control,
        crate::abr::ControlSource::PenPressure
    );
    assert_eq!(transfer.flow_jitter, 60.0);
    assert_eq!(transfer.minimum_flow, 20.0);

    assert_eq!(brush.color_dynamics_enabled, Some(true));
    let color = brush.color_dynamics.expect("color dynamics");
    assert_eq!(color.hue_jitter, 10.0);
    assert_eq!(color.saturation_jitter, 20.0);
    assert_eq!(color.brightness_jitter, 30.0);
    assert_eq!(color.purity, -15.0);
    assert_eq!(color.foreground_background_jitter, 40.0);
    assert!(!color.apply_per_tip);
    assert_eq!(
        color.foreground_background_control,
        crate::abr::ControlSource::PenPressure
    );
}

#[test]
fn test_shape_minimum_prefers_root_over_zero_in_dynamics_descriptor() {
    let mut desc: DescriptorMap = DescriptorMap::new();
    desc.insert("useTipDynamics".to_string(), DescriptorValue::Boolean(true));

    let mut size_dynamics: DescriptorMap = DescriptorMap::new();
    size_dynamics.insert(
        "Mnm ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 0.0,
        },
    );
    desc.insert(
        "szVr".to_string(),
        DescriptorValue::Descriptor(size_dynamics),
    );
    desc.insert(
        "minimumDiameter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 44.0,
        },
    );

    let mut roundness_dynamics: DescriptorMap = DescriptorMap::new();
    roundness_dynamics.insert(
        "Mnm ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 0.0,
        },
    );
    desc.insert(
        "roundnessDynamics".to_string(),
        DescriptorValue::Descriptor(roundness_dynamics),
    );
    desc.insert(
        "minimumRoundness".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 25.0,
        },
    );

    let mut brush = make_test_brush("Test");
    apply_advanced_dynamics_from_descriptor(&desc, &mut brush);

    let shape = brush.shape_dynamics.expect("shape dynamics");
    assert_eq!(shape.minimum_diameter, 44.0);
    assert_eq!(shape.minimum_roundness, 25.0);
}

#[test]
fn test_scatter_uses_scatter_dynamics_jitter_when_root_scatter_missing() {
    let mut desc: DescriptorMap = DescriptorMap::new();
    desc.insert("useScatter".to_string(), DescriptorValue::Boolean(true));

    let mut scatter_dynamics: DescriptorMap = DescriptorMap::new();
    scatter_dynamics.insert("bVTy".to_string(), DescriptorValue::Integer(2));
    scatter_dynamics.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 236.0,
        },
    );
    desc.insert(
        "scatterDynamics".to_string(),
        DescriptorValue::Descriptor(scatter_dynamics),
    );

    let mut brush = make_test_brush("Test");
    apply_advanced_dynamics_from_descriptor(&desc, &mut brush);

    assert_eq!(brush.scatter_enabled, Some(true));
    let scatter = brush.scatter.expect("scatter");
    assert_eq!(
        scatter.scatter_control,
        crate::abr::ControlSource::PenPressure
    );
    assert_eq!(scatter.scatter, 236.0);
}

#[test]
fn test_transfer_minimum_prefers_root_over_zero_in_dynamics_descriptor() {
    let mut desc: DescriptorMap = DescriptorMap::new();
    let mut opacity_dynamics: DescriptorMap = DescriptorMap::new();
    opacity_dynamics.insert(
        "Mnm ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 0.0,
        },
    );
    desc.insert(
        "opVr".to_string(),
        DescriptorValue::Descriptor(opacity_dynamics),
    );
    desc.insert(
        "minimumOpacity".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 37.0,
        },
    );

    let mut flow_dynamics: DescriptorMap = DescriptorMap::new();
    flow_dynamics.insert(
        "Mnm ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 0.0,
        },
    );
    desc.insert(
        "flowDynamics".to_string(),
        DescriptorValue::Descriptor(flow_dynamics),
    );
    desc.insert(
        "minimumFlow".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 24.0,
        },
    );

    let mut brush = make_test_brush("Test");
    apply_advanced_dynamics_from_descriptor(&desc, &mut brush);

    assert_eq!(brush.transfer_enabled, Some(true));
    let transfer = brush.transfer.expect("transfer");
    assert_eq!(transfer.minimum_opacity, 37.0);
    assert_eq!(transfer.minimum_flow, 24.0);
}

#[test]
fn test_transfer_minimum_imports_from_root_when_dynamics_descriptor_missing() {
    let mut desc: DescriptorMap = DescriptorMap::new();
    desc.insert(
        "minimumOpacity".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 31.0,
        },
    );
    desc.insert(
        "minimumFlow".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 18.0,
        },
    );

    let mut brush = make_test_brush("Test");
    apply_advanced_dynamics_from_descriptor(&desc, &mut brush);

    assert_eq!(brush.transfer_enabled, Some(true));
    let transfer = brush.transfer.expect("transfer");
    assert_eq!(transfer.minimum_opacity, 31.0);
    assert_eq!(transfer.minimum_flow, 18.0);
}

#[test]
fn test_transfer_flow_supports_prvr_alias() {
    let mut desc: DescriptorMap = DescriptorMap::new();

    let mut prvr: DescriptorMap = DescriptorMap::new();
    prvr.insert("bVTy".to_string(), DescriptorValue::Integer(2));
    prvr.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 0.0,
        },
    );
    prvr.insert(
        "Mnm ".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 12.0,
        },
    );
    desc.insert("prVr".to_string(), DescriptorValue::Descriptor(prvr));

    let mut brush = make_test_brush("Simple Round 100");
    apply_advanced_dynamics_from_descriptor(&desc, &mut brush);

    assert_eq!(brush.transfer_enabled, Some(true));
    let transfer = brush.transfer.expect("transfer");
    assert_eq!(
        transfer.flow_control,
        crate::abr::ControlSource::PenPressure
    );
    assert_eq!(transfer.flow_jitter, 0.0);
    assert_eq!(transfer.minimum_flow, 12.0);
}

#[test]
fn test_apply_brush_tip_params_hardness_keeps_percent_scale() {
    let mut brush = make_test_brush("Hardness");
    brush.diameter = 10.0;

    let mut brsh: DescriptorMap = DescriptorMap::new();
    brsh.insert(
        "Hrdn".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 100.0,
        },
    );

    apply_brush_tip_params(&brsh, &mut brush);
    assert_eq!(brush.hardness, Some(100.0));
}

#[test]
fn test_apply_brush_tip_params_negates_sampled_angle_for_canvas_space() {
    let mut brush = make_test_brush("reflet eau");
    brush.is_computed = false;

    let mut brsh: DescriptorMap = DescriptorMap::new();
    brsh.insert(
        "Angl".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Ang".to_string(),
            value: -28.0,
        },
    );

    apply_brush_tip_params(&brsh, &mut brush);
    assert_eq!(brush.angle, 28.0);
}

#[test]
fn test_apply_brush_tip_params_keeps_computed_angle_sign() {
    let mut brush = make_test_brush("Hard Elliptical");
    brush.is_computed = true;

    let mut brsh: DescriptorMap = DescriptorMap::new();
    brsh.insert(
        "Angl".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Ang".to_string(),
            value: -28.0,
        },
    );

    apply_brush_tip_params(&brsh, &mut brush);
    assert_eq!(brush.angle, -28.0);
}

#[test]
fn test_rle_decode_simple() {
    let data = vec![0xFC, 0x41];
    let mut cursor = Cursor::new(data.as_slice());

    let n = cursor.read_i8().unwrap();
    assert_eq!(n, -4);
    let byte = cursor.read_u8().unwrap();
    assert_eq!(byte, 0x41);

    let count = (-n as usize) + 1;
    assert_eq!(count, 5);
}

#[test]
#[ignore = "optional external fixture tahraart.abr not tracked"]
fn test_parse_tahraart_abr() {
    super::sample_file_tests::assert_parse_tahraart_abr();
}

#[test]
#[ignore = "optional external fixture lingybrush.abr not tracked"]
fn test_parse_lingybrush_abr() {
    super::sample_file_tests::assert_parse_lingybrush_abr();
}

#[test]
fn test_parse_liuyang_shape_minimum_and_scatter_fallback() {
    super::sample_file_tests::assert_parse_liuyang_shape_minimum_and_scatter_fallback();
}

#[test]
fn test_parse_dual_brush_settings_count_double_and_scatter_jitter() {
    let mut brush_desc: DescriptorMap = DescriptorMap::new();
    let mut main_brsh: DescriptorMap = DescriptorMap::new();
    main_brsh.insert(
        "Dmtr".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Pxl".to_string(),
            value: 600.0,
        },
    );
    brush_desc.insert("Brsh".to_string(), DescriptorValue::Descriptor(main_brsh));

    let mut dual_desc: DescriptorMap = DescriptorMap::new();
    dual_desc.insert("useDualBrush".to_string(), DescriptorValue::Boolean(true));
    dual_desc.insert(
        "BlnM".to_string(),
        DescriptorValue::Enum {
            type_id: "BlnM".to_string(),
            value: "Drkn".to_string(),
        },
    );
    dual_desc.insert("useScatter".to_string(), DescriptorValue::Boolean(true));
    dual_desc.insert("bothAxes".to_string(), DescriptorValue::Boolean(true));
    dual_desc.insert("Cnt ".to_string(), DescriptorValue::Double(5.0));

    let mut scatter_dyn: DescriptorMap = DescriptorMap::new();
    scatter_dyn.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 206.0,
        },
    );
    dual_desc.insert(
        "scatterDynamics".to_string(),
        DescriptorValue::Descriptor(scatter_dyn),
    );

    let mut dual_brsh: DescriptorMap = DescriptorMap::new();
    dual_brsh.insert(
        "Dmtr".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Pxl".to_string(),
            value: 606.0,
        },
    );
    dual_brsh.insert(
        "Spcn".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 99.0,
        },
    );
    dual_brsh.insert(
        "Rndn".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 100.0,
        },
    );
    dual_brsh.insert(
        "sampledData".to_string(),
        DescriptorValue::String("0fd938d3-665f-11d8-8a89-d1468c4d447d".to_string()),
    );
    dual_desc.insert("Brsh".to_string(), DescriptorValue::Descriptor(dual_brsh));
    brush_desc.insert(
        "dualBrush".to_string(),
        DescriptorValue::Descriptor(dual_desc),
    );

    let settings = parse_dual_brush_settings(&brush_desc).expect("dual settings");
    assert!(settings.enabled);
    assert_eq!(settings.mode, crate::abr::types::DualBlendMode::Darken);
    assert!(settings.both_axes);
    assert_eq!(settings.count, 5);
    assert!((settings.scatter - 206.0).abs() < 1e-6);
    assert!((settings.size - 606.0).abs() < 1e-6);
    assert!((settings.spacing - 0.99).abs() < 1e-6);
    assert!(settings.brush_id.is_some());
    assert!((settings.size_ratio - (606.0 / 600.0)).abs() < 1e-6);
}

#[test]
fn test_create_brush_from_descriptor_entry_dual_enabled_nested() {
    let mut brush_desc: DescriptorMap = DescriptorMap::new();

    let mut main_brsh: DescriptorMap = DescriptorMap::new();
    main_brsh.insert(
        "Dmtr".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Pxl".to_string(),
            value: 600.0,
        },
    );
    main_brsh.insert(
        "sampledData".to_string(),
        DescriptorValue::String("2208e679-9fa4-11da-9e8a-f926889842f3".to_string()),
    );
    brush_desc.insert("Brsh".to_string(), DescriptorValue::Descriptor(main_brsh));
    brush_desc.insert(
        "Nm  ".to_string(),
        DescriptorValue::String("Sampled Brush 5 4".to_string()),
    );

    let mut dual_desc: DescriptorMap = DescriptorMap::new();
    dual_desc.insert("useDualBrush".to_string(), DescriptorValue::Boolean(true));
    dual_desc.insert(
        "BlnM".to_string(),
        DescriptorValue::Enum {
            type_id: "BlnM".to_string(),
            value: "Drkn".to_string(),
        },
    );
    dual_desc.insert("useScatter".to_string(), DescriptorValue::Boolean(true));
    dual_desc.insert("bothAxes".to_string(), DescriptorValue::Boolean(true));
    dual_desc.insert("Cnt ".to_string(), DescriptorValue::Double(5.0));

    let mut scatter_dyn: DescriptorMap = DescriptorMap::new();
    scatter_dyn.insert(
        "jitter".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 206.0,
        },
    );
    dual_desc.insert(
        "scatterDynamics".to_string(),
        DescriptorValue::Descriptor(scatter_dyn),
    );

    let mut dual_brsh: DescriptorMap = DescriptorMap::new();
    dual_brsh.insert(
        "Dmtr".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Pxl".to_string(),
            value: 606.0,
        },
    );
    dual_brsh.insert(
        "Spcn".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 99.0,
        },
    );
    dual_brsh.insert(
        "sampledData".to_string(),
        DescriptorValue::String("0fd938d3-665f-11d8-8a89-d1468c4d447d".to_string()),
    );
    dual_desc.insert("Brsh".to_string(), DescriptorValue::Descriptor(dual_brsh));
    brush_desc.insert(
        "dualBrush".to_string(),
        DescriptorValue::Descriptor(dual_desc),
    );

    let samp_map: HashMap<String, SampBrushData> = HashMap::new();
    let brush = create_brush_from_descriptor_entry(&brush_desc, 0, &samp_map);

    let dual = brush
        .dual_brush_settings
        .expect("dual settings should be present");
    assert!(dual.enabled);
    assert_eq!(dual.mode, crate::abr::types::DualBlendMode::Darken);
    assert_eq!(dual.count, 5);
    assert!((dual.scatter - 206.0).abs() < 1e-6);
    assert!((dual.size - 606.0).abs() < 1e-6);
    assert!((dual.spacing - 0.99).abs() < 1e-6);
    assert_eq!(
        dual.brush_id.as_deref(),
        Some("0fd938d3-665f-11d8-8a89-d1468c4d447d")
    );
}

#[test]
fn test_create_brush_from_descriptor_entry_computed_dual_not_primary() {
    let mut brush_desc: DescriptorMap = DescriptorMap::new();

    let mut main_brsh: DescriptorMap = DescriptorMap::new();
    main_brsh.insert(
        "Dmtr".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Pxl".to_string(),
            value: 100.0,
        },
    );
    main_brsh.insert(
        "Hrdn".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 80.0,
        },
    );
    main_brsh.insert(
        "Rndn".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 70.0,
        },
    );
    main_brsh.insert(
        "Angl".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Ang".to_string(),
            value: 25.0,
        },
    );
    main_brsh.insert(
        "Spcn".to_string(),
        DescriptorValue::UnitFloat {
            unit: "#Prc".to_string(),
            value: 20.0,
        },
    );
    brush_desc.insert("Brsh".to_string(), DescriptorValue::Descriptor(main_brsh));
    brush_desc.insert(
        "Nm  ".to_string(),
        DescriptorValue::String("Computed With Dual".to_string()),
    );

    let mut dual_desc: DescriptorMap = DescriptorMap::new();
    dual_desc.insert("useDualBrush".to_string(), DescriptorValue::Boolean(true));

    let mut dual_brsh: DescriptorMap = DescriptorMap::new();
    dual_brsh.insert(
        "sampledData".to_string(),
        DescriptorValue::String("secondary-tip-uuid".to_string()),
    );
    dual_desc.insert("Brsh".to_string(), DescriptorValue::Descriptor(dual_brsh));
    brush_desc.insert(
        "dualBrush".to_string(),
        DescriptorValue::Descriptor(dual_desc),
    );

    let samp_map: HashMap<String, SampBrushData> = HashMap::new();
    let brush = create_brush_from_descriptor_entry(&brush_desc, 0, &samp_map);

    assert!(brush.is_computed, "primary brush should stay computed");
    assert!(
        brush.uuid.is_none(),
        "computed brush should not be promoted to sampled UUID"
    );

    let dual = brush
        .dual_brush_settings
        .expect("dual settings should be present");
    assert_eq!(dual.brush_id.as_deref(), Some("secondary-tip-uuid"));
}
