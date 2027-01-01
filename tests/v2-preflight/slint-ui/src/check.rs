//! Exercise the real Slint interpreter and file watcher without a native window.
use super::Panel;
use slint::platform::software_renderer::{MinimalSoftwareWindow, RepaintBufferType};
use slint::platform::{EventLoopProxy, Platform, PointerEventButton, WindowAdapter, WindowEvent};
use slint::{ComponentHandle, EventLoopError, LogicalPosition, PlatformError};
use std::fs;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::mpsc::{self, Receiver, Sender};
use std::time::{Duration, Instant};

type Job = Box<dyn FnOnce() + Send>;
#[derive(Clone)]
struct Queue(Sender<Job>);
impl EventLoopProxy for Queue {
    fn quit_event_loop(&self) -> Result<(), EventLoopError> {
        Ok(())
    }
    fn invoke_from_event_loop(&self, job: Job) -> Result<(), EventLoopError> {
        self.0
            .send(job)
            .map_err(|_| EventLoopError::EventLoopTerminated)
    }
}
impl Platform for Queue {
    fn create_window_adapter(&self) -> Result<Rc<dyn WindowAdapter>, PlatformError> {
        Ok(MinimalSoftwareWindow::new(RepaintBufferType::NewBuffer))
    }
    fn new_event_loop_proxy(&self) -> Option<Box<dyn EventLoopProxy>> {
        Some(Box::new(self.clone()))
    }
}
pub fn install() -> Receiver<Job> {
    let (tx, rx) = mpsc::channel();
    slint::platform::set_platform(Box::new(Queue(tx))).unwrap();
    rx
}

fn tick(rx: &Receiver<Job>) {
    slint::platform::update_timers_and_animations();
    if let Ok(job) = rx.recv_timeout(Duration::from_millis(3)) {
        job()
    }
}

fn tap(panel: &Panel, x: f32, y: f32) {
    let position = LogicalPosition::new(x, y);
    let button = PointerEventButton::Left;
    for event in [
        WindowEvent::PointerMoved { position },
        WindowEvent::PointerPressed { position, button },
        WindowEvent::PointerReleased { position, button },
    ] {
        panel.window().dispatch_event(event);
    }
}

fn frame(panel: &Panel, dir: &Path, name: &str) -> Vec<u8> {
    let pixels = panel.window().take_snapshot().unwrap();
    assert_eq!((pixels.width(), pixels.height()), (936, 554));
    let bytes = pixels.as_bytes();
    let mut encoder = png::Encoder::new(
        fs::File::create(dir.join(format!("{name}.png"))).unwrap(),
        936,
        554,
    );
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    encoder
        .write_header()
        .unwrap()
        .write_image_data(bytes)
        .unwrap();
    let x = if panel.get_left_dock() { 280 } else { 36 };
    (91..491)
        .flat_map(|y| {
            let off = (y * 936 + x) * 4;
            bytes[off..off + 620 * 4].iter().copied()
        })
        .collect()
}

fn assert_state(panel: &Panel, revision: i32, redo: bool) {
    assert_eq!(panel.get_revision(), revision);
    assert_eq!(panel.get_count(), 2);
    assert_eq!(panel.get_brush(), 120);
    assert!(panel.get_dirty());
    assert_eq!(panel.get_redo_ready(), redo);
}

pub fn verify(panel: &Panel, rx: &Receiver<Job>, mode: &str, build: &str) {
    let file = PathBuf::from(std::env::var_os("SUTU_PANEL_SOURCE").unwrap());
    assert_eq!(file.file_name().unwrap(), "sandbox.slint");
    let dir = file.parent().unwrap();
    for _ in 0..4 {
        tick(rx)
    }
    if mode == "resume" {
        assert_eq!(build, "B");
        assert_state(panel, 6, true);
        assert!(panel.get_left_dock());
        let restored = frame(panel, dir, "04-restart");
        assert_eq!(restored, fs::read(dir.join("expected.rgba")).unwrap());
        tap(panel, 865., 29.);
        assert_eq!(panel.get_count(), 3);
        assert_eq!(panel.get_revision(), 7);
        assert_ne!(restored, frame(panel, dir, "05-redo"));
        eprintln!("PASS unsaved pixels, brush, undo and redo restored after UI restart");
        return;
    }
    assert_eq!(mode, "check");
    assert_eq!(build, "A");
    let original = fs::read_to_string(&file).unwrap();
    let alternate = original
        .replace("left-dock: false", "left-dock: true")
        .replace("#ffa478", "#73d8c5")
        .replace("画下一笔", "继续绘制");
    assert_ne!(original, alternate);
    let blank = frame(panel, dir, "00-blank");
    tap(panel, 812., 474.);
    tap(panel, 861., 229.);
    tap(panel, 812., 474.);
    assert_state(panel, 2, false);
    let expected = frame(panel, dir, "01-before");
    assert_ne!(blank, expected);
    fs::write(dir.join("expected.rgba"), &expected).unwrap();
    let mut times = Vec::new();
    for n in 0..7 {
        let left = n % 2 == 0;
        let start = Instant::now();
        fs::write(&file, if left { &alternate } else { &original }).unwrap();
        while panel.get_left_dock() != left {
            assert!(
                start.elapsed() < Duration::from_secs(8),
                "Slint did not reload"
            );
            tick(rx);
        }
        let elapsed = start.elapsed().as_secs_f64() * 1000.;
        times.push(elapsed);
        assert_state(panel, 2, false);
        assert_eq!(expected, frame(panel, dir, "02-after"));
        eprintln!(
            "reload={} applied_ms={elapsed:.1} retained_pixels=248000",
            n + 1
        );
    }
    times.sort_by(f64::total_cmp);
    eprintln!(
        "layout_median_ms={:.1} min_ms={:.1} max_ms={:.1}",
        times[3], times[0], times[6]
    );
    fs::write(
        &file,
        "export component Panel inherits Window { broken syntax !",
    )
    .unwrap();
    let start = Instant::now();
    while start.elapsed() < Duration::from_secs(2) {
        tick(rx)
    }
    assert_state(panel, 2, false);
    assert_eq!(expected, frame(panel, dir, "03-error"));
    tap(panel, 122., 474.);
    assert_eq!(panel.get_count(), 3);
    tap(panel, 766., 29.);
    assert_state(panel, 4, true);
    let fixed = alternate
        .replace("#73d8c5", "#a2d16b")
        .replace("left-dock: true", "left-dock: false");
    fs::write(&file, &fixed).unwrap();
    let start = Instant::now();
    while panel.get_left_dock() {
        assert!(start.elapsed() < Duration::from_secs(8));
        tick(rx);
    }
    assert_eq!(expected, frame(panel, dir, "03-repaired"));
    fs::write(&file, &alternate).unwrap();
    while !panel.get_left_dock() {
        assert!(start.elapsed() < Duration::from_secs(10));
        tick(rx);
    }
    assert_state(panel, 4, true);
    assert_eq!(expected, frame(panel, dir, "03-undo"));
    eprintln!(
        "PASS invalid edit retained last working panel, callbacks and undo; reload recovered"
    );
}
