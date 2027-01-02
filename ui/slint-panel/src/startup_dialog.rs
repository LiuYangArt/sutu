//! Independent startup dialog. Only the validated choice leaves this peer.
use super::{enter_value, tap, StartupDialog};
use slint::{platform::WindowEvent, ComponentHandle};
use std::{cell::RefCell, io, rc::Rc};
use sutu_native_protocol::{
    write_frame, NewNativeSpec, NewPsdSpec, StartupDecision, NEW_PSD_MAX_AXIS, NEW_PSD_MAX_DPI,
};
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
type Decision = Rc<RefCell<Option<StartupDecision>>>;

fn spec(dialog: &StartupDialog) -> NewPsdSpec {
    NewPsdSpec {
        width: u32::try_from(dialog.get_canvas_width()).unwrap_or(0),
        height: u32::try_from(dialog.get_canvas_height()).unwrap_or(0),
        dpi: u32::try_from(dialog.get_dpi()).unwrap_or(0),
    }
}
fn validate(dialog: &StartupDialog) -> Option<StartupDecision> {
    let values = spec(dialog);
    let checked = match dialog.get_format_index() {
        0 => values
            .validate()
            .map(|()| StartupDecision::New { spec: values }),
        1 => {
            let spec = NewNativeSpec::from(values);
            spec.validate()
                .map(|()| StartupDecision::NewNative { spec })
        }
        _ => Err("Unknown document format"),
    };
    match checked {
        Ok(choice) => {
            dialog.set_validation_message("".into());
            Some(choice)
        }
        Err(error) => {
            dialog.set_validation_message(error.into());
            None
        }
    }
}
fn decide(decision: &Decision, choice: StartupDecision, finish: &dyn Fn()) {
    if decision.borrow().is_none() {
        decision.replace(Some(choice));
        finish();
    }
}
fn configure(dialog: &StartupDialog, finish: Rc<dyn Fn()>) -> Decision {
    let default = NewPsdSpec::default();
    dialog.set_canvas_width(default.width as i32);
    dialog.set_canvas_height(default.height as i32);
    dialog.set_dpi(default.dpi as i32);
    dialog.set_max_axis(NEW_PSD_MAX_AXIS as i32);
    dialog.set_max_dpi(NEW_PSD_MAX_DPI as i32);
    validate(dialog);
    let decision = Rc::new(RefCell::new(None));
    let weak = dialog.as_weak();
    dialog.on_spec_changed(move || {
        if let Some(dialog) = weak.upgrade() {
            validate(&dialog);
        }
    });
    let weak = dialog.as_weak();
    let result = decision.clone();
    let done = finish.clone();
    dialog.on_create_requested(move || {
        if let Some(dialog) = weak.upgrade() {
            if let Some(choice) = validate(&dialog) {
                decide(&result, choice, done.as_ref());
            }
        }
    });
    let result = decision.clone();
    let done = finish.clone();
    dialog.on_open_requested(move || decide(&result, StartupDecision::Open {}, done.as_ref()));
    let result = decision.clone();
    dialog
        .on_cancel_requested(move || decide(&result, StartupDecision::Cancel {}, finish.as_ref()));
    decision
}

#[cfg(feature = "native-window")]
pub fn live() -> Result<()> {
    let dialog = StartupDialog::new()?;
    let done = Rc::new(|| {
        let _ = slint::quit_event_loop();
    });
    let result = configure(&dialog, done.clone());
    let on_close = result.clone();
    dialog.window().on_close_requested(move || {
        decide(&on_close, StartupDecision::Cancel {}, done.as_ref());
        slint::CloseRequestResponse::HideWindow
    });
    dialog.show()?;
    slint::run_event_loop()?;
    let choice = result
        .borrow_mut()
        .take()
        .unwrap_or(StartupDecision::Cancel {});
    write_frame(&mut io::stdout().lock(), &choice)?;
    Ok(())
}

/// Real shared-component offscreen control interactions, not OS input.
pub fn probe(mode: &str) -> Result<()> {
    let dialog = StartupDialog::new()?;
    let decision = configure(&dialog, Rc::new(|| {}));
    let scale = if mode == "new-150" { 1.5 } else { 1.0 };
    dialog
        .window()
        .dispatch_event(WindowEvent::ScaleFactorChanged {
            scale_factor: scale,
        });
    dialog.window().set_size(slint::PhysicalSize::new(
        (440. * scale) as u32,
        (310. * scale) as u32,
    ));
    dialog.show()?;
    let w = dialog.window();
    let expected = match mode {
        "new" | "new-150" => {
            if spec(&dialog) != NewPsdSpec::default() {
                return Err("new defaults changed".into());
            }
            enter_value(w, 200., 79., "8192");
            enter_value(w, 200., 117., "8192");
            if dialog.get_validation_message().is_empty() {
                return Err("oversized PSD not visibly rejected".into());
            }
            tap(w, 352., 253.);
            if decision.borrow().is_some() {
                return Err("disabled create sent invalid dimensions".into());
            }
            enter_value(w, 200., 79., "1600");
            enter_value(w, 200., 117., "900");
            enter_value(w, 200., 155., "300");
            let expected_spec = NewPsdSpec {
                width: 1600,
                height: 900,
                dpi: 300,
            };
            if spec(&dialog) != expected_spec || !dialog.get_validation_message().is_empty() {
                return Err(format!(
                    "custom dimension slider/validation failed: {:?}",
                    spec(&dialog)
                )
                .into());
            }
            tap(w, 352., 253.);
            StartupDecision::New {
                spec: expected_spec,
            }
        }
        "new-native" => {
            enter_value(w, 200., 79., "8192");
            enter_value(w, 200., 117., "8192");
            enter_value(w, 200., 155., "300");
            if dialog.get_validation_message().is_empty() {
                return Err("PSD budget not rejected before format change".into());
            }
            tap(w, 330., 38.);
            tap(w, 320., 88.);
            if dialog.get_format_index() != 1 || !dialog.get_validation_message().is_empty() {
                return Err(format!(
                    "native format choice failed, index={} error={}",
                    dialog.get_format_index(),
                    dialog.get_validation_message()
                )
                .into());
            }
            tap(w, 352., 253.);
            StartupDecision::NewNative {
                spec: NewNativeSpec {
                    width: 8192,
                    height: 8192,
                    dpi: 300,
                },
            }
        }
        "open" => {
            tap(w, 182., 253.);
            StartupDecision::Open {}
        }
        "cancel" => {
            tap(w, 73., 253.);
            StartupDecision::Cancel {}
        }
        _ => return Err("unknown startup probe".into()),
    };
    if decision.borrow().as_ref() != Some(&expected) {
        return Err("actual startup button did not send intended decision".into());
    }
    // A late second hit cannot revise the already accepted choice.
    tap(w, 73., 253.);
    if decision.borrow().as_ref() != Some(&expected) {
        return Err("startup decision was replaced".into());
    }
    dialog.hide()?;
    eprintln!("PASS actual shared Slint startup decision: {expected:?}");
    write_frame(&mut io::stdout().lock(), &expected)?;
    Ok(())
}
