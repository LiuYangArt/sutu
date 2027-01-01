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
        .set_size(slint::PhysicalSize::new(360, 626));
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
    gallery.hide()?;

    let panel = Panel::new()?;
    panel.window().set_size(slint::PhysicalSize::new(300, 244));
    panel.show()?;
    let opens = Rc::new(Cell::new(0));
    let observed = opens.clone();
    panel.on_open_library(move || observed.set(observed.get() + 1));
    tap(panel.window(), 150., 223.);
    if opens.get() != 0 {
        return Err("Dev library entry exposed outside Dev Mode".into());
    }
    panel.set_dev_mode(true);
    tap(panel.window(), 150., 223.);
    if opens.get() != 1 {
        return Err("Dev library entry did not activate".into());
    }
    panel.hide()?;
    println!("PASS shared Slint gallery: button variants, disabled, nonlinear map, drag outside release, Escape/disable cancel, numeric commit, Select mouse/keyboard/Escape/outside, single neutral hover, Dev Mode gate; no document writes");
    Ok(())
}
