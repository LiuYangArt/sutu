//! Native message pump and document-owner dispatch, separate from tool state.
use super::*;
use std::sync::mpsc::Receiver;

pub(super) fn run_loop(
    hwnd: HWND,
    ctx: &Context,
    rx: &Receiver<Event>,
    gpu: &mut GpuWorker,
    app: &mut Option<Application>,
    options: RunOptions,
) -> Result<()> {
    let RunOptions {
        path,
        hidden,
        launch,
        export,
        save_as_target,
        restored,
        new_spec,
        new_native,
        new_capacity,
        #[cfg(feature = "gpu-psd-copy")]
        opened,
    } = options;
    let mut probe = HiddenProbe::default();
    probe.layer_probe = launch.as_ref().is_some_and(|v| v.layer_probe);
    #[cfg(all(test, feature = "gpu-psd-copy"))]
    if hidden {
        probe.floating_save = save_as_target
            .as_ref()
            .and_then(|path| super::probe::floating_save::FloatingSaveProof::for_target(path));
    }
    let mut msg = MSG::default();
    loop {
        ctx.set_waiting_message(true);
        let status = unsafe { GetMessageW(&mut msg, None, 0, 0) }.0;
        ctx.set_waiting_message(false);
        if status <= 0 {
            return Err("native application message loop stopped".into());
        }
        unsafe {
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
        loop {
            if let Some(source) = ctx.take_overflow() {
                if let Some(owner) = app.as_mut() {
                    if owner.frozen.is_none() {
                        if let Err(error) = owner.live.fence(gpu, ctx.bump()) {
                            if hidden {
                                return Err(error);
                            }
                            owner.frozen = Some(error.to_string());
                        }
                    }
                    owner.capture_warning =
                        Some(format!("Input queue overflow ({source}); stream fenced"));
                    eprintln!("Native input queue overflow: {source}");
                    ctx.set_input(owner.admits_edit());
                } else {
                    return Err("startup event overflow".into());
                }
            }
            let Some(event) = ctx.recv(rx) else { break };
            if let Some(owner) = app.as_mut() {
                let kind = event.kind();
                let began = std::time::Instant::now();
                let close = match owner.event(event, hwnd, ctx, gpu) {
                    Ok(close) => close,
                    Err(error) if hidden => return Err(error),
                    Err(error) => {
                        ctx.set_input(false);
                        owner.frozen = Some(error.to_string());
                        owner.frozen_close = false;
                        owner.update_title(hwnd)?;
                        owner.publish_panel();
                        false
                    }
                };
                ctx.refresh_hardware_cursor(hwnd, owner);
                if !hidden && began.elapsed().as_millis() >= 40 {
                    eprintln!(
                        "Native owner slow event: {kind} duration_us={}",
                        began.elapsed().as_micros()
                    );
                }
                if close {
                    if hidden {
                        probe.verify(owner, hwnd, launch.is_some(), export.is_some())?;
                    }
                    return Ok(());
                }
                if hidden {
                    probe.advance(owner, hwnd, ctx, gpu, launch.is_some(), export.is_some())?;
                }
            } else {
                match event {
                    Event::Wake => {
                        if gpu.poll_ready()?.is_some() {
                            let root = gpu.take_startup_root();
                            let seed = gpu.take_startup_seed();
                            let mut owner = Application::create(
                                hwnd,
                                gpu,
                                path.clone(),
                                launch.clone(),
                                (export.clone(), save_as_target.clone()),
                                StartupRoot {
                                    hidden,
                                    root,
                                    mode: NativePaintMode {
                                        input: ctx.backend,
                                        brush: ctx.brush.clone(),
                                    },
                                    restored: restored.clone(),
                                    seed,
                                    new_spec,
                                    new_native,
                                    new_capacity,
                                },
                                #[cfg(feature = "gpu-psd-copy")]
                                opened.clone(),
                            )?;
                            owner.live.fence(gpu, ctx.epoch.get())?;
                            ctx.placement.set(Some(owner.live.geometry().placement()));
                            if !hidden {
                                unsafe {
                                    let _ = ShowWindow(hwnd, SW_SHOW);
                                }
                            }
                            ctx.refresh_hardware_cursor(hwnd, &owner);
                            *app = Some(owner);
                        }
                    }
                    Event::Close if !hidden => return Ok(()),
                    Event::Timeout => return Err("GPU startup watchdog".into()),
                    _ => {}
                }
            }
        }
    }
}
