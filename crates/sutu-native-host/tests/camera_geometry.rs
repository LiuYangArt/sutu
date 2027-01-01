use sutu_native_host::{CanvasGeometry, CanvasPlacement, GeometryError};

fn fixture() -> CanvasGeometry {
    CanvasGeometry::new(
        7,
        CanvasPlacement {
            screen_origin: [-1400., -200.],
            physical_extent: [900, 600],
            document_origin: [35.5, 88.25],
            logical_zoom: 2.,
            dpi_scale: 1.5,
        },
    )
    .unwrap()
}
fn anchor_doc(g: CanvasGeometry, screen: [f32; 2]) -> [f32; 2] {
    let v = g.input_viewport();
    [
        (screen[0] - v.physical_origin_x) / v.physical_per_document_pixel,
        (screen[1] - v.physical_origin_y) / v.physical_per_document_pixel,
    ]
}
#[test]
fn wheel_preserves_anchor_and_gpu_inverse_across_negative_screen_origin() {
    let a = fixture();
    let screen = [-1103., 57.];
    let doc = anchor_doc(a, screen);
    let b = a.wheel_zoom(screen, 120).unwrap();
    assert_eq!(b.revision(), 8);
    assert!((b.placement().logical_zoom - 2.4).abs() < 1e-6);
    for i in 0..2 {
        assert!((anchor_doc(b, screen)[i] - doc[i]).abs() < 1e-4);
        let (_, origin, scale) = b.render_parameters();
        let local = (doc[i] - origin[i]) * scale;
        assert!((local - (screen[i] - b.placement().screen_origin[i])).abs() < 1e-3);
    }
    let c = a
        .wheel_zoom(screen, 60)
        .unwrap()
        .wheel_zoom(screen, 60)
        .unwrap();
    assert!((c.placement().logical_zoom - b.placement().logical_zoom).abs() < 1e-6);
    assert!((anchor_doc(c, screen)[0] - doc[0]).abs() < 1e-4);
    let d = b.wheel_zoom(screen, -120).unwrap();
    assert!((d.placement().logical_zoom - 2.).abs() < 1e-6);
    for i in 0..2 {
        assert!((d.placement().document_origin[i] - a.placement().document_origin[i]).abs() < 1e-4);
    }
}

#[test]
fn camera_clamps_zoom_and_window_resize_preserves_view_without_revision_on_noop() {
    let a = fixture();
    let point = [-1200., 0.];
    assert_eq!(a.wheel_zoom(point, 0).unwrap(), a);
    assert_eq!(a.wheel_zoom([0., 0.], 120).unwrap(), a);
    assert_eq!(
        a.wheel_zoom([f32::NAN, 0.], 120),
        Err(GeometryError::InvalidTransform)
    );
    let max = a.wheel_zoom(point, i16::MAX).unwrap();
    assert_eq!(max.placement().logical_zoom, 32.);
    assert_eq!(max.wheel_zoom(point, 120).unwrap(), max);
    let min = a.wheel_zoom(point, i16::MIN).unwrap();
    assert_eq!(min.placement().logical_zoom, 0.1);
    assert_eq!(min.wheel_zoom(point, -120).unwrap(), min);
    let window = CanvasPlacement {
        screen_origin: [-1200., 20.],
        physical_extent: [600, 410],
        document_origin: [0.; 2],
        logical_zoom: 1.,
        dpi_scale: 2.,
    };
    let moved = max.update_window(window).unwrap();
    assert_eq!(
        moved.placement().document_origin,
        max.placement().document_origin
    );
    assert_eq!(moved.placement().logical_zoom, max.placement().logical_zoom);
    assert_eq!(moved.placement().physical_extent, window.physical_extent);
    assert_eq!(moved.update_window(window).unwrap(), moved);
    let high = moved
        .update_window(CanvasPlacement {
            dpi_scale: 5.,
            ..window
        })
        .unwrap();
    assert_eq!(high.physical_scale(), 128.);
    assert_eq!(
        high.placement().document_origin,
        moved.placement().document_origin
    );
}
