#[cfg(feature = "gpu-psd-copy")]
pub(super) fn open_fixture_pixels() -> Vec<u8> {
    let mut rgba = vec![0; 1024 * 768 * 4];
    rgba[4 * (10 * 1024 + 10)..4 * (10 * 1024 + 10) + 4].copy_from_slice(&[23, 71, 211, 83]);
    rgba[4 * (767 * 1024 + 1023)..].copy_from_slice(&[130, 51, 9, 255]);
    rgba
}
#[cfg(feature = "gpu-psd-copy")]
pub(super) fn open_fixture_layers() -> Vec<sutu_native_storage::NativeRasterLayer> {
    use sutu_native_storage::NativeRasterLayer;
    let mut upper = vec![0; 1024 * 768 * 4];
    upper[4 * (10 * 1024 + 10)..4 * (10 * 1024 + 10) + 4].copy_from_slice(&[19, 201, 71, 180]);
    let mut hidden = vec![0; 1024 * 768 * 4];
    hidden[4 * (450 * 1024 + 500)..4 * (450 * 1024 + 500) + 4].copy_from_slice(&[55, 34, 209, 111]);
    vec![
        NativeRasterLayer {
            blend: sutu_native_engine::LayerBlend::Normal,
            name: "Lower 画稿".into(),
            opacity: 255,
            visible: true,
            rgba8: open_fixture_pixels(),
        },
        NativeRasterLayer {
            blend: sutu_native_engine::LayerBlend::Screen,
            name: "Upper".into(),
            opacity: 128,
            visible: true,
            rgba8: upper,
        },
        NativeRasterLayer {
            blend: sutu_native_engine::LayerBlend::Overlay,
            name: "Hidden".into(),
            opacity: 77,
            visible: false,
            rgba8: hidden,
        },
    ]
}
