//! Actual Slint components in an isolated software window; no product document.
use super::{tap, ElementGallery, Panel};
use slint::platform::{Key, PointerEventButton, WindowEvent};
use slint::{ComponentHandle, LogicalPosition};
use std::{cell::Cell, rc::Rc};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
fn pointer(window: &slint::Window, x: f32, y: f32, down: Option<bool>) {
    let position = LogicalPosition::new(x, y);
    let button = PointerEventButton::Left;
    let event = match down {
        Some(true) => WindowEvent::PointerPressed { position, button },
        Some(false) => WindowEvent::PointerReleased { position, button },
        None => WindowEvent::PointerMoved { position },
    };
    window.dispatch_event(event);
    slint::platform::update_timers_and_animations();
}
fn key(window: &slint::Window, text: slint::SharedString) {
    window.dispatch_event(WindowEvent::KeyPressed { text: text.clone() });
    window.dispatch_event(WindowEvent::KeyReleased { text });
    slint::platform::update_timers_and_animations();
}
pub fn run() -> Result<()> {
    let gallery = ElementGallery::new()?;
    gallery
        .window()
        .set_size(slint::PhysicalSize::new(970, 914));
    gallery.show()?;
    let w = gallery.window();
    for (x, expected) in [(0., 1), (0.25, 51), (0.5, 100), (0.75, 966), (1., 5000)] {
        let v = gallery.invoke_brush_value(x);
        if v != expected {
            return Err(format!("brush mapping {x}: {v} vs {expected}").into());
        }
        if (gallery.invoke_brush_progress(v) - x).abs() > 0.006 {
            return Err("brush inverse mapping failed".into());
        }
    }
    for x in [44., 112., 179., 246., 313.] {
        tap(w, x, 52.);
    }
    if gallery.get_buttons() != 4 {
        return Err(format!(
            "button variants/disabled behavior failed: {}",
            gallery.get_buttons()
        )
        .into());
    }
    // Draft changes with a drag and no commit until release.
    pointer(w, 140., 120., Some(true));
    if gallery.get_brush_dragging()
        || gallery.get_brush_focus_outline()
        || gallery.get_brush_preview() != 100
        || gallery.get_commits() != 0
    {
        return Err("press jumped or committed slider value".into());
    }
    pointer(w, 240., 120., None);
    if !gallery.get_brush_dragging()
        || gallery.get_brush_focus_outline()
        || gallery.get_brush_preview() <= 100
        || gallery.get_brush_size() != 100
        || gallery.get_commits() != 0
    {
        return Err("drag draft leaked into committed value".into());
    }
    pointer(w, 390., 120., None);
    pointer(w, 390., 120., Some(false));
    if gallery.get_brush_size() != 5000
        || gallery.get_commits() != 1
        || gallery.get_brush_focus_outline()
    {
        return Err("outside release did not commit clamped maximum once".into());
    }
    pointer(w, 35., 120., Some(true));
    pointer(w, 10., 120., None);
    key(w, Key::Escape.into());
    pointer(w, 35., 120., Some(false));
    if gallery.get_brush_dragging()
        || gallery.get_brush_size() != 5000
        || gallery.get_commits() != 1
    {
        return Err("Escape drag cancel failed".into());
    }
    pointer(w, 35., 120., Some(true));
    pointer(w, 10., 120., None);
    gallery.set_slider_enabled(false);
    slint::platform::update_timers_and_animations();
    pointer(w, 30., 120., Some(false));
    if gallery.get_brush_dragging() || gallery.get_commits() != 1 {
        return Err("disabled mid drag committed".into());
    }
    gallery.set_slider_enabled(true);
    tap(w, 140., 120.);
    if gallery.get_brush_size() != 5000
        || gallery.get_commits() != 1
        || !gallery.get_brush_editing()
        || !gallery.get_brush_focus_outline()
    {
        return Err("single click should enter numeric edit without changing value".into());
    }
    for ch in ["1", "0", "0"] {
        key(w, ch.into());
    }
    key(w, Key::Return.into());
    if gallery.get_brush_size() != 100 || gallery.get_commits() != 2 || gallery.get_brush_editing()
    {
        return Err("numeric midpoint commit failed".into());
    }
    tap(w, 288., 120.);
    for ch in ["2", "5", "0"] {
        key(w, ch.into());
    }
    key(w, Key::Return.into());
    if gallery.get_brush_size() != 250 || gallery.get_commits() != 3 {
        return Err(format!("numeric commit failed: {}", gallery.get_brush_size()).into());
    }
    tap(w, 288., 120.);
    key(w, "8".into());
    key(w, Key::Escape.into());
    tap(w, 140., 78.);
    if gallery.get_brush_size() != 250 || gallery.get_commits() != 3 || gallery.get_brush_editing()
    {
        return Err("numeric Escape or focus loss committed a canceled edit".into());
    }
    tap(w, 140., 120.);
    for ch in ["1", "0", "0"] {
        key(w, ch.into());
    }
    key(w, Key::Return.into());
    key(w, Key::RightArrow.into());
    if gallery.get_brush_size() != 101
        || gallery.get_commits() != 5
        || !gallery.get_brush_focus_outline()
    {
        return Err("slider keyboard step failed".into());
    }
    // Editing with an external model update must discard the old draft.
    tap(w, 140., 120.);
    key(w, "9".into());
    gallery.set_brush_size(401);
    slint::platform::update_timers_and_animations();
    key(w, Key::Return.into());
    // Enter after cancellation may reenter edit, but never submit stale text.
    if gallery.get_brush_size() != 401 || gallery.get_commits() != 5 {
        return Err("external value did not cancel numeric draft".into());
    }
    key(w, Key::Escape.into());
    // The gallery uses the very same Select as the product layer panel.

    tap(w, 190., 508.);
    // Menu is above the trigger: Normal, Multiply, Screen, Overlay.
    tap(w, 190., 276.);
    if gallery.get_sample_blend() != 2 {
        return Err(format!(
            "actual gallery Select mouse choice failed: {}",
            gallery.get_sample_blend()
        )
        .into());
    }
    tap(w, 190., 508.);
    pointer(w, 280., 248., None);
    let image = w.take_snapshot()?;
    let rgb = |x: usize, y: usize| {
        let p = image.as_slice()[y * image.width() as usize + x];
        [p.r, p.g, p.b]
    };
    if rgb(280, 248) != [65, 65, 65] || rgb(280, 276) != [36, 36, 36] {
        return Err(format!(
            "menu hover must be single neutral grey, got {:?} / {:?}",
            rgb(280, 248),
            rgb(280, 276)
        )
        .into());
    }
    key(w, Key::DownArrow.into());
    key(w, Key::Escape.into());
    if gallery.get_sample_blend() != 2 {
        return Err("Select Escape applied a draft choice".into());
    }
    tap(w, 190., 508.);
    key(w, Key::DownArrow.into());
    key(w, Key::Return.into());
    if gallery.get_sample_blend() != 3 {
        return Err(format!(
            "actual Select keyboard failed: {}",
            gallery.get_sample_blend()
        )
        .into());
    }
    tap(w, 190., 508.);
    tap(w, 350., 260.);
    if gallery.get_sample_blend() != 3 {
        return Err("Select click outside committed an item".into());
    }
    // All four choices, no duplicate commits, and disabling a held menu.
    tap(w, 190., 508.);
    tap(w, 190., 220.);
    if gallery.get_sample_blend() != 0 {
        return Err("Select Normal choice failed".into());
    }
    tap(w, 190., 508.);
    tap(w, 190., 248.);
    if gallery.get_sample_blend() != 1 {
        return Err("Select Multiply choice failed".into());
    }
    tap(w, 190., 508.);
    pointer(w, 190., 276., Some(true));
    gallery.set_layer_controls_enabled(false);
    slint::platform::update_timers_and_animations();
    pointer(w, 190., 276., Some(false));
    tap(w, 190., 508.);
    tap(w, 190., 304.);
    if gallery.get_sample_blend() != 1 {
        return Err("disabled or retired menu committed".into());
    }
    gallery.set_layer_controls_enabled(true);
    for index in 4..10 {
        tap(w, 190., 508.);
        tap(w, 190., 220. + index as f32 * 28.);
        if gallery.get_sample_blend() != index {
            return Err(format!("Select expanded mode {index} failed").into());
        }
    }
    for index in 10..27 {
        tap(w, 190., 508.);
        key(w, Key::Home.into());
        for _ in 0..index {
            key(w, Key::DownArrow.into());
        }
        key(w, Key::Return.into());
        if gallery.get_sample_blend() != index {
            return Err(format!("Select extended mode {index} failed").into());
        }
    }
    // Long dropdown opens with current selection in the visible viewport.
    tap(w, 190., 656.);
    if gallery.get_long_first_row() != 12 || gallery.get_long_choice() != 17 {
        return Err("long Select initial selected row was not revealed".into());
    }
    tap(w, 190., 480.);
    if gallery.get_long_choice() != 12 || gallery.get_long_commits() != 1 {
        return Err("long Select opened row selection failed".into());
    }
    let wheel = |dy| {
        w.dispatch_event(WindowEvent::PointerScrolled {
            position: LogicalPosition::new(190., 480.),
            delta_x: 0.,
            delta_y: dy,
        });
        slint::platform::update_timers_and_animations();
    };
    tap(w, 190., 656.);
    wheel(-56.);
    if gallery.get_long_first_row() != 9 || gallery.get_long_choice() != 12 {
        return Err(format!(
            "wheel did not move menu only: {}",
            gallery.get_long_first_row()
        )
        .into());
    }
    tap(w, 190., 480.);
    if gallery.get_long_choice() != 9 || gallery.get_long_commits() != 2 {
        return Err("wheel-scrolled item did not select its absolute index".into());
    }
    tap(w, 190., 656.);
    pointer(w, 190., 480., Some(true));
    wheel(-84.);
    if gallery.get_long_first_row() != 7 {
        return Err("wheel while pressed did not scroll".into());
    }
    pointer(w, 190., 480., Some(false));
    if gallery.get_long_choice() != 9 || gallery.get_long_commits() != 2 {
        return Err("held row click selected different item after scrolling".into());
    }
    // End / Home / PageDown only change navigation, including clipping.
    key(w, Key::End.into());
    if gallery.get_long_first_row() != 18 || gallery.get_long_choice() != 9 {
        return Err("End failed to reveal last item".into());
    }
    key(w, Key::Home.into());
    if gallery.get_long_first_row() != 0 {
        return Err("Home failed to reveal first item".into());
    }
    key(w, Key::PageDown.into());
    if gallery.get_long_first_row() != 1 {
        return Err("PageDown failed to reveal selection".into());
    }
    key(w, Key::Escape.into());
    if gallery.get_long_choice() != 9 || gallery.get_long_commits() != 2 {
        return Err("keyboard navigation committed without Enter".into());
    }
    tap(w, 190., 656.);
    // Drag from the thumb's leading edge with no initial jump.
    let start = gallery.get_long_first_row();
    // 24 options / 6 visible gives a 42px thumb on a 168px track.
    let thumb_y = 466. + (126. * start as f32 / 18.) + 3.;
    pointer(w, 336., thumb_y, Some(true));
    if gallery.get_long_first_row() != start {
        return Err("scrollbar thumb jumped on press".into());
    }
    pointer(w, 336., 632., None);
    pointer(w, 336., 632., Some(false));
    if gallery.get_long_first_row() != 18 || gallery.get_long_commits() != 2 {
        return Err("scrollbar failed to reveal end without selection".into());
    }
    tap(w, 190., 620.);
    if gallery.get_long_choice() != 23 || gallery.get_long_commits() != 3 {
        return Err("scrollbar-scrolled last item failed".into());
    }
    tap(w, 190., 656.);
    key(w, Key::Home.into());
    key(w, Key::Return.into());
    if gallery.get_long_choice() != 0 || gallery.get_long_commits() != 4 {
        return Err("Home/Enter did not commit first row".into());
    }
    // Actual shared HSV picker, using the legacy HSVA formula and no document.
    for (h, s, v, expected) in [
        (0., 1., 1., 0xff0000),
        (60., 1., 1., 0xffff00),
        (120., 1., 1., 0x00ff00),
        (180., 1., 1., 0x00ffff),
        (240., 1., 1., 0x0000ff),
        (300., 1., 1., 0xff00ff),
        (360., 1., 1., 0xff0000),
        (210., 0.5, 0.6, 0x4d7399),
        (120., 0., 1., 0xffffff),
        (240., 1., 0., 0),
    ] {
        let actual = gallery.invoke_hsv_color(h, s, v);
        if actual != expected {
            return Err(
                format!("HSV legacy sample {h}/{s}/{v}: {actual:06x} != {expected:06x}").into(),
            );
        }
    }
    let image = w.take_snapshot()?;
    let rgb = |x: usize, y: usize| {
        let p = image.as_slice()[y * image.width() as usize + x];
        [p.r, p.g, p.b]
    };
    let white = rgb(18, 708);
    let red = rgb(306, 708);
    let black = rgb(180, 869);
    let cyan = rgb(332, 789);
    if white.iter().any(|v| *v < 225)
        || red[0] < 225
        || red[1] > 30
        || red[2] > 30
        || black.iter().any(|v| *v > 25)
        || cyan[0] > 30
        || cyan[1] < 225
        || cyan[2] < 225
    {
        return Err(format!(
            "HSV rendered gradient orientation incorrect: {white:?} {red:?} {black:?} {cyan:?}"
        )
        .into());
    }
    pointer(w, 332., 789., Some(true));
    if gallery.get_sample_color() != 0xff0000
        || gallery.get_preview_color() != 0x00ffff
        || gallery.get_color_commits() != 0
    {
        return Err(format!(
            "Hue draft leaked or wrong: {:06x}",
            gallery.get_preview_color()
        )
        .into());
    }
    pointer(w, 332., 789., Some(false));
    if gallery.get_sample_color() != 0x00ffff || gallery.get_color_commits() != 1 {
        return Err("Hue release RGB failed".into());
    }
    pointer(w, 110., 750., Some(true));
    pointer(w, 5., 690., None);
    pointer(w, 5., 690., Some(false));
    if gallery.get_sample_color() != 0xffffff || gallery.get_color_commits() != 2 {
        return Err("SV outside release did not clamp to white".into());
    }
    // Achromatic colors must remember hue even if changing hue is not an RGB change.
    tap(w, 332., 817.3333);
    if gallery.get_sample_color() != 0xffffff || gallery.get_color_commits() != 2 {
        return Err("gray hue update changed committed RGB".into());
    }
    pointer(w, 110., 750., Some(true));
    pointer(w, 340., 690., None);
    pointer(w, 340., 690., Some(false));
    if gallery.get_sample_color() != 0x0000ff || gallery.get_color_commits() != 3 {
        return Err(format!(
            "achromatic hue memory lost: {:06x}",
            gallery.get_sample_color()
        )
        .into());
    }
    pointer(w, 110., 750., Some(true));
    pointer(w, 100., 790., None);
    key(w, Key::Escape.into());
    pointer(w, 100., 790., Some(false));
    if gallery.get_sample_color() != 0x0000ff || gallery.get_color_commits() != 3 {
        return Err("HSV Escape committed a draft".into());
    }
    pointer(w, 110., 750., Some(true));
    gallery.set_color_token("retired".into());
    slint::platform::update_timers_and_animations();
    pointer(w, 340., 690., Some(false));
    if gallery.get_sample_color() != 0x0000ff || gallery.get_color_commits() != 3 {
        return Err("HSV retired identity committed a draft".into());
    }
    // Match the old ColorPanel's external gray swatch behavior and keep
    // quantized RGB out of a live draft, even on pointer exit and reentry.
    gallery.set_sample_color(0x00ff00);
    slint::platform::update_timers_and_animations();
    gallery.set_sample_color(0x808080);
    slint::platform::update_timers_and_animations();
    pointer(w, 200., 788.6667, Some(true));
    pointer(w, 350., 788.6667, None);
    pointer(w, 350., 788.6667, Some(false));
    if gallery.get_sample_color() != 0x008000 || gallery.get_color_commits() != 4 {
        return Err(format!(
            "external gray swatch lost remembered green hue: {:06x}",
            gallery.get_sample_color()
        )
        .into());
    }
    pointer(w, 190., 789., Some(true));
    for x in [190.1, 190.2, 190.3, 190.4] {
        pointer(w, x, 789., None);
        if gallery.get_sample_color() != 0x008000 || gallery.get_color_commits() != 4 {
            return Err("quantized feedback committed during slow HSV drag".into());
        }
    }
    pointer(w, 350., 690., None); // out of square
    pointer(w, 200., 750., None); // back into square
    let expected = gallery.invoke_hsv_color(120., (200. - 14.) / 298., 1. - (750. - 704.) / 170.);
    pointer(w, 200., 750., Some(false));
    if gallery.get_sample_color() != expected || gallery.get_color_commits() != 5 {
        return Err("HSV out/reentry or release lost the final captured sample".into());
    }
    gallery.set_color_enabled(false);
    tap(w, 332., 789.);
    if gallery.get_color_commits() != 5 {
        return Err("disabled HSV committed".into());
    }
    tap(w, 570., 766.);
    if !gallery.get_panel_second_active() {
        return Err("shared frame second tab failed".into());
    }
    tap(w, 430., 766.);
    if gallery.get_panel_second_active() {
        return Err("shared frame first tab failed".into());
    }
    super::enter_value(w, 858., 141., "35");
    if gallery.get_sample_transform().dx != 35 || gallery.get_transform_sample_edits() != 1 {
        return Err("shared transform editor sample failed".into());
    }
    gallery.hide()?;

    let panel = Panel::new()?;
    panel.window().set_size(slint::PhysicalSize::new(300, 650));
    panel.show()?;
    let opens = Rc::new(Cell::new(0));
    let observed = opens.clone();
    panel.on_open_library(move || observed.set(observed.get() + 1));
    tap(panel.window(), 150., 262.);
    if opens.get() != 0 {
        return Err("Dev library entry exposed outside Dev Mode".into());
    }
    panel.set_dev_mode(true);
    tap(panel.window(), 150., 262.);
    if opens.get() != 1 {
        return Err("Dev library entry did not activate".into());
    }
    panel.hide()?;
    println!("PASS shared Slint gallery: button variants, disabled, nonlinear map, drag outside release, Escape/disable cancel, numeric commit, Select mouse/keyboard/Escape/outside, single neutral hover, long Select wheel/scrollbar/keyboard/stale held row, HSV gradients/legacy math/gesture/gray hue memory, shared pane tabs, transform editor sample, Dev Mode gate; no document writes");
    Ok(())
}
