use super::{tap, LegacyPicker};
use slint::{ComponentHandle, ModelRc, SharedString, VecModel};
use std::{cell::RefCell, collections::HashSet, io, rc::Rc};
use sutu_native_protocol::{
    read_frame, write_frame, LegacyPickerDecision, LegacyPickerRow, MAX_LEGACY_PICKER_ROWS,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Decision = Rc<RefCell<Option<LegacyPickerDecision>>>;

fn rows() -> Result<Vec<LegacyPickerRow>> {
    let mut input = io::stdin().lock();
    let mut rows = Vec::new();
    let mut ids = HashSet::new();
    while let Some(row) = read_frame::<LegacyPickerRow>(&mut input)? {
        if rows.len() >= MAX_LEGACY_PICKER_ROWS
            || row.item_id.is_empty()
            || row.item_id.len() > 256
            || row.label.is_empty()
            || row.label.len() > 1024
            || !ids.insert(row.item_id.clone())
        {
            return Err("invalid or oversized legacy canvas choice list".into());
        }
        rows.push(row);
    }
    if rows.is_empty() {
        return Err("no eligible embedded canvases".into());
    }
    Ok(rows)
}
fn decide(result: &Decision, choice: LegacyPickerDecision, finish: &dyn Fn()) {
    if result.borrow().is_none() {
        result.replace(Some(choice));
        finish();
    }
}
fn configure(picker: &LegacyPicker, rows: Vec<LegacyPickerRow>, finish: Rc<dyn Fn()>) -> Decision {
    picker.set_options(ModelRc::new(VecModel::from(
        rows.iter()
            .map(|r| SharedString::from(r.label.as_str()))
            .collect::<Vec<_>>(),
    )));
    if rows.len() == 1 {
        picker.set_current_index(0);
    }
    let result = Rc::new(RefCell::new(None));
    let out = result.clone();
    let done = finish.clone();
    let weak = picker.as_weak();
    picker.on_confirm_requested(move || {
        if let Some(picker) = weak.upgrade() {
            if let Some(row) = usize::try_from(picker.get_current_index())
                .ok()
                .and_then(|i| rows.get(i))
            {
                decide(
                    &out,
                    LegacyPickerDecision::Select {
                        item_id: row.item_id.clone(),
                    },
                    done.as_ref(),
                );
            }
        }
    });
    let out = result.clone();
    picker.on_cancel_requested(move || {
        decide(&out, LegacyPickerDecision::Cancel {}, finish.as_ref())
    });
    result
}
#[cfg(feature = "native-window")]
pub fn live() -> Result<()> {
    let picker = LegacyPicker::new()?;
    let done = Rc::new(|| {
        let _ = slint::quit_event_loop();
    });
    let result = configure(&picker, rows()?, done.clone());
    let close = result.clone();
    picker.window().on_close_requested(move || {
        decide(&close, LegacyPickerDecision::Cancel {}, done.as_ref());
        slint::CloseRequestResponse::HideWindow
    });
    picker.show()?;
    slint::run_event_loop()?;
    let decision = result
        .borrow_mut()
        .take()
        .unwrap_or(LegacyPickerDecision::Cancel {});
    write_frame(&mut io::stdout().lock(), &decision)?;
    Ok(())
}
pub fn probe(mode: &str) -> Result<()> {
    let rows = rows()?;
    let expected = match mode {
        "second" => LegacyPickerDecision::Select {
            item_id: rows.get(1).ok_or("probe needs two rows")?.item_id.clone(),
        },
        "first" => LegacyPickerDecision::Select {
            item_id: rows[0].item_id.clone(),
        },
        "cancel" => LegacyPickerDecision::Cancel {},
        _ => return Err("unknown legacy picker probe".into()),
    };
    let picker = LegacyPicker::new()?;
    let result = configure(&picker, rows, Rc::new(|| {}));
    picker.window().set_size(slint::PhysicalSize::new(480, 328));
    picker.show()?;
    let w = picker.window();
    if mode == "cancel" {
        tap(w, 76., 280.);
    } else {
        if picker.get_current_index() < 0 {
            tap(w, 390., 280.);
            if result.borrow().is_some() {
                return Err("unselected legacy row accepted".into());
            }
            tap(w, 150., 122.);
            let y = if mode == "second" { 186. } else { 158. };
            tap(w, 150., y);
        }
        tap(w, 390., 280.);
    }
    if result.borrow().as_ref() != Some(&expected) {
        return Err(format!(
            "legacy picker emitted {:?}, expected {expected:?} (index {})",
            result.borrow(),
            picker.get_current_index()
        )
        .into());
    }
    tap(w, 76., 280.);
    if result.borrow().as_ref() != Some(&expected) {
        return Err("late hit replaced selection".into());
    }
    picker.hide()?;
    eprintln!("PASS actual shared legacy canvas picker: {expected:?}");
    write_frame(&mut io::stdout().lock(), &expected)?;
    Ok(())
}
