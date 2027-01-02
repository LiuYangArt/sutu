//! Read-only independent sampled-tip selector; exactly one opaque ordinal or cancel.
use super::{tap, BrushTipPicker};
use slint::{
    ComponentHandle, Image, ModelRc, Rgba8Pixel, SharedPixelBuffer, SharedString, VecModel,
};
use std::{cell::RefCell, collections::HashSet, io, rc::Rc};
use sutu_native_protocol::{
    read_frame, write_frame, BrushTipPickerDecision, BrushTipPickerRow, BRUSH_TIP_PREVIEW_EDGE,
    MAX_BRUSH_TIP_ROWS,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Decision = Rc<RefCell<Option<BrushTipPickerDecision>>>;
fn rows() -> Result<Vec<BrushTipPickerRow>> {
    let mut input = io::stdin().lock();
    let mut rows = Vec::new();
    let mut ids = HashSet::new();
    while let Some(row) = read_frame::<BrushTipPickerRow>(&mut input)? {
        if rows.len() >= MAX_BRUSH_TIP_ROWS
            || !ids.insert(row.ordinal)
            || row.label.is_empty()
            || row.label.len() > 1024
            || !(1..=4096).contains(&row.width)
            || !(1..=4096).contains(&row.height)
            || row.preview_gray.len() != BRUSH_TIP_PREVIEW_EDGE.pow(2)
        {
            return Err("invalid or oversized sampled tip choice".into());
        }
        rows.push(row);
    }
    if rows.is_empty() {
        return Err("no sampled tips".into());
    }
    Ok(rows)
}
fn image(row: &BrushTipPickerRow) -> Image {
    let edge = BRUSH_TIP_PREVIEW_EDGE as u32;
    let mut pixels = SharedPixelBuffer::<Rgba8Pixel>::new(edge, edge);
    for (px, a) in pixels.make_mut_slice().iter_mut().zip(&row.preview_gray) {
        *px = Rgba8Pixel {
            r: 0,
            g: 0,
            b: 0,
            a: *a,
        };
    }
    Image::from_rgba8(pixels)
}
fn decide(out: &Decision, value: BrushTipPickerDecision, finish: &dyn Fn()) {
    if out.borrow().is_none() {
        out.replace(Some(value));
        finish();
    }
}
fn configure(
    picker: &BrushTipPicker,
    rows: Vec<BrushTipPickerRow>,
    finish: Rc<dyn Fn()>,
) -> Decision {
    picker.set_options(ModelRc::new(VecModel::from(
        rows.iter()
            .map(|r| SharedString::from(format!("{} · {}×{}", r.label, r.width, r.height)))
            .collect::<Vec<_>>(),
    )));
    picker.set_thumbnails(ModelRc::new(VecModel::from(
        rows.iter().map(image).collect::<Vec<_>>(),
    )));
    if rows.len() == 1 {
        picker.set_current_index(0);
    }
    let out = Rc::new(RefCell::new(None));
    let result = out.clone();
    let done = finish.clone();
    let weak = picker.as_weak();
    picker.on_confirm_requested(move || {
        if let Some(p) = weak.upgrade() {
            if let Some(row) = usize::try_from(p.get_current_index())
                .ok()
                .and_then(|i| rows.get(i))
            {
                decide(
                    &result,
                    BrushTipPickerDecision::Select {
                        ordinal: row.ordinal,
                    },
                    done.as_ref(),
                );
            }
        }
    });
    let result = out.clone();
    picker.on_cancel_requested(move || {
        decide(&result, BrushTipPickerDecision::Cancel {}, finish.as_ref())
    });
    out
}
#[cfg(feature = "native-window")]
pub fn live() -> Result<()> {
    let picker = BrushTipPicker::new()?;
    let done = Rc::new(|| {
        let _ = slint::quit_event_loop();
    });
    let result = configure(&picker, rows()?, done.clone());
    let close = result.clone();
    picker.window().on_close_requested(move || {
        decide(&close, BrushTipPickerDecision::Cancel {}, done.as_ref());
        slint::CloseRequestResponse::HideWindow
    });
    picker.show()?;
    slint::run_event_loop()?;
    let decision = result
        .borrow_mut()
        .take()
        .unwrap_or(BrushTipPickerDecision::Cancel {});
    write_frame(&mut io::stdout().lock(), &decision)?;
    Ok(())
}
pub fn probe(mode: &str) -> Result<()> {
    let rows = rows()?;
    let expected = match mode {
        "cancel" => BrushTipPickerDecision::Cancel {},
        "first" => BrushTipPickerDecision::Select {
            ordinal: rows[0].ordinal,
        },
        "second" => BrushTipPickerDecision::Select {
            ordinal: rows.get(1).ok_or("probe needs two tips")?.ordinal,
        },
        _ => return Err("unknown static tip probe".into()),
    };
    let picker = BrushTipPicker::new()?;
    let result = configure(&picker, rows, Rc::new(|| {}));
    picker.window().set_size(slint::PhysicalSize::new(480, 380));
    picker.show()?;
    let w = picker.window();
    if mode == "cancel" {
        tap(w, 76., 334.);
    } else {
        if picker.get_current_index() < 0 {
            tap(w, 390., 334.);
            if result.borrow().is_some() {
                return Err("unselected sample accepted".into());
            }
            tap(w, 150., 238.);
            // Popup opens above; keyboard uses stable absolute choice.
            for key in if mode == "second" {
                vec![
                    slint::platform::Key::Home,
                    slint::platform::Key::DownArrow,
                    slint::platform::Key::Return,
                ]
            } else {
                vec![slint::platform::Key::Home, slint::platform::Key::Return]
            } {
                let text: SharedString = key.into();
                w.dispatch_event(slint::platform::WindowEvent::KeyPressed { text: text.clone() });
                w.dispatch_event(slint::platform::WindowEvent::KeyReleased { text });
            }
        }
        tap(w, 390., 334.);
    }
    if result.borrow().as_ref() != Some(&expected) {
        return Err(format!(
            "tip picker actual {:?}, expected {expected:?}",
            result.borrow()
        )
        .into());
    }
    tap(w, 76., 334.);
    if result.borrow().as_ref() != Some(&expected) {
        return Err("late cancel replaced sample".into());
    }
    picker.hide()?;
    eprintln!("PASS static brush tip actual shared selection with thumbnail {expected:?}");
    write_frame(&mut io::stdout().lock(), &expected)?;
    Ok(())
}
