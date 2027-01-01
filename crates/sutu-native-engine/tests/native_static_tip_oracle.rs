use sutu_native_engine::brush::{
    mip_lod, polyphase, BrushRecipe, PressureLut, RoundBrushSettings, StaticTip, TipTexture,
};

#[test]
fn geometry_and_polyphase_match_current_sutu_oracle() {
    for line in include_str!("fixtures/native-static-tip.tsv").lines() {
        let mut values = line.split('\t');
        let tag = values.next().unwrap();
        let v: Vec<f64> = values.map(|n| n.parse().unwrap()).collect();
        let close = |a: f64, b: f64| assert!((a - b).abs() < 0.00002, "{a} != {b}");
        if tag == "G" {
            let [width, height, size, roundness, spacing, w, h, rad, lod, step] = v[..] else {
                panic!()
            };
            let tip = StaticTip::new(
                TipTexture::new(
                    width as u32,
                    height as u32,
                    vec![127; (width * height) as usize],
                )
                .unwrap(),
                roundness,
                0.,
            )
            .unwrap();
            let dims = tip.half_dims(size);
            close(dims[0], w);
            close(dims[1], h);
            close(f64::from(tip.extent(size)) - 1., rad);
            close(
                f64::from(mip_lod(width as u32, height as u32, w as f32, h as f32)),
                lod,
            );
            let recipe = BrushRecipe::round_v1(
                RoundBrushSettings {
                    size_px: size,
                    spacing,
                    ..RoundBrushSettings::default()
                },
                PressureLut::linear(),
            )
            .unwrap()
            .with_static_tip(Some(tip.clone()));
            close(recipe.spacing_at(1.), step);
            let edited = recipe
                .reconfigure(RoundBrushSettings {
                    size_px: 2.,
                    ..recipe.settings()
                })
                .unwrap();
            assert!(edited
                .static_tip()
                .unwrap()
                .texture()
                .same_asset(tip.texture()));
            close(recipe.settings().size_px, size);
        } else {
            let [n, i, a, b, c] = v[..] else { panic!() };
            for (actual, expected) in polyphase(n as u32, i as u32).into_iter().zip([a, b, c]) {
                close(f64::from(actual), expected);
            }
        }
    }
}
