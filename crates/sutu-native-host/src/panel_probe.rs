//! Process-replacement test using actual Slint UI clients and the host-owned
//! CPU reference document. All input is generated; no real pen or canvas UI.
use std::{
    io::{BufReader, BufWriter},
    path::Path,
    process::{Child, Command, Stdio},
    sync::mpsc,
    time::Duration,
};
use sutu_input::types::{InputPhaseV3, InputSourceV3, NativeTabletEventV3};
use sutu_native_engine::{CanvasSize, Complete, Engine, Limits};
use sutu_native_host::{HostSession, PanelRequest, Viewport};
use sutu_native_protocol::{read_frame, write_frame};

struct OwnedChild(Child);
impl Drop for OwnedChild {
    fn drop(&mut self) {
        if self.0.try_wait().ok().flatten().is_none() {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

fn run_panel(
    host: &mut HostSession,
    panel: &Path,
    mode: &str,
    expected: usize,
) -> Result<u32, Box<dyn std::error::Error>> {
    let mut command = Command::new(panel);
    command
        .arg(mode)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        command.creation_flags(0x08000000);
    }
    let mut child = OwnedChild(command.spawn()?);
    let pid = child.0.id();
    let mut output = BufWriter::new(child.0.stdin.take().ok_or("missing child stdin")?);
    let input = child.0.stdout.take().ok_or("missing child stdout")?;
    let (tx, rx) = mpsc::sync_channel(4);
    let reader = std::thread::spawn(move || {
        let mut input = BufReader::new(input);
        loop {
            match read_frame::<PanelRequest>(&mut input) {
                Ok(Some(request)) => {
                    if tx.send(Ok(Some(request))).is_err() {
                        return;
                    }
                }
                Ok(None) => {
                    let _ = tx.send(Ok(None));
                    return;
                }
                Err(error) => {
                    let _ = tx.send(Err(error));
                    return;
                }
            }
        }
    });
    let initial = host.attach_panel().map_err(|e| format!("{e:?}"))?;
    write_frame(&mut output, &initial)?;
    for _ in 0..expected {
        let request = rx
            .recv_timeout(Duration::from_secs(15))??
            .ok_or("panel exited too early")?;
        let reply = host.panel(request);
        if !matches!(reply, sutu_native_protocol::PanelReply::Accepted { .. }) {
            return Err(format!("panel request rejected: {reply:?}").into());
        }
        write_frame(&mut output, &reply)?;
    }
    drop(output);
    if rx.recv_timeout(Duration::from_secs(15))??.is_some() {
        return Err("unexpected extra command".into());
    }
    reader.join().map_err(|_| "panel reader panicked")?;
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Some(status) = child.0.try_wait()? {
            if !status.success() {
                return Err(format!("panel exited: {status}").into());
            }
            break;
        }
        if std::time::Instant::now() >= deadline {
            return Err("panel close timeout".into());
        }
        std::thread::sleep(Duration::from_millis(10));
    }
    Ok(pid)
}

fn point(seq: u64, phase: InputPhaseV3, x: f32, y: f32) -> NativeTabletEventV3 {
    NativeTabletEventV3 {
        seq,
        stroke_id: 1,
        pointer_id: 3,
        device_id: "isolated-fixture".into(),
        source: InputSourceV3::WinTab,
        phase,
        x_px: x,
        y_px: y,
        pressure_0_1: if phase == InputPhaseV3::Up { 0. } else { 1. },
        raw_pressure: None,
        raw_pressure_max: None,
        tilt_x_deg: 0.,
        tilt_y_deg: 0.,
        rotation_deg: 0.,
        host_time_us: seq * 1000,
        device_time_us: None,
        driver_time_us: None,
        debug_coords: None,
    }
}

pub fn run(panel: &Path, replacement: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let size = CanvasSize::new(520, 260)?;
    let mut host = HostSession::new(
        Engine::new(7, size, Limits::default()),
        InputSourceV3::WinTab,
    );
    let viewport = Viewport {
        revision: 1,
        physical_origin_x: 0.,
        physical_origin_y: 0.,
        physical_per_document_pixel: 1.,
    };
    host.input(0, point(1, InputPhaseV3::Down, 250., 130.), viewport)
        .map_err(|e| format!("{e:?}"))?;
    let a = run_panel(&mut host, panel, "--probe-first", 2)?;
    // There is no connected panel process here; the very same host completes
    // the native reference input and publishes the committed document.
    host.input(0, point(2, InputPhaseV3::Move, 270., 130.), viewport)
        .map_err(|e| format!("{e:?}"))?;
    let result = host
        .input(0, point(3, InputPhaseV3::Up, 275., 130.), viewport)
        .map_err(|e| format!("{e:?}"))?;
    if result != Some(Complete::Published(1)) {
        return Err("stroke was not published".into());
    }
    let bytes = host.snapshot().rgba8(520 * 260 * 4)?;
    if !bytes.as_chunks::<4>().0.iter().any(|p| p[3] > 0) {
        return Err("empty reference drawing".into());
    }
    let b = run_panel(&mut host, replacement, "--probe-second", 2)?;
    if a == b
        || host.state().doc_revision != 3
        || host.state().brush_size != 100
        || host.snapshot().rgba8(520 * 260 * 4)? != bytes
    {
        return Err("replacement state or pixels differ".into());
    }
    println!("PASS panel processes {a} -> {b}, same host {}, same document 7; 540800 RGBA bytes recovered after undo/redo",std::process::id());
    Ok(())
}

pub fn run_layers(panel: &Path) -> Result<(), Box<dyn std::error::Error>> {
    let mut host = HostSession::new(
        Engine::new(7, CanvasSize::new(32, 32)?, Limits::default()),
        InputSourceV3::WinTab,
    );
    let _pid = run_panel(&mut host, panel, "--probe-layers", 9)?;
    let root = host.snapshot();
    let layer = root.layer_info().next().ok_or("missing remaining layer")?;
    if root.revision() != 8
        || root.layer_count() != 1
        || host.state().undo != 8
        || layer.id.get() == 1
        || layer.name != "墨线"
        || layer.blend != sutu_native_engine::LayerBlend::Screen
        || layer.visible
        || !layer.locked
        || !(115..=140).contains(&layer.opacity)
    {
        return Err("wrong actual LayerPanel authoritative state".into());
    }
    println!("PASS LayerPanel command process: 9 operations, rev8/undo8, drag/Unicode rename/Screen preserved, stable remaining layer ID={}, opacity={}, hidden/locked, no visible window",layer.id.get(),layer.opacity);
    Ok(())
}
