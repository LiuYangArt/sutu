//! Standalone Rust document probe. No Slint, Cargo or Sutu runtime dependency.
use std::io::{BufRead, Write};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Instant;

const W: usize = 620;
const H: usize = 400;

struct Document {
    brush: u8,
    strokes: Vec<u8>,
    redo: Vec<u8>,
    rev: u32,
}

impl Document {
    fn apply(&mut self, cmd: &str) {
        match cmd {
            "read" => return,
            "plus" => {
                self.brush = (self.brush + 8).min(160);
                return;
            }
            "minus" => {
                self.brush = self.brush.saturating_sub(8).max(8);
                return;
            }
            "stroke" if self.strokes.len() < 3 => {
                self.redo.clear();
                self.strokes.push(self.brush);
            }
            "undo" => self.redo.push(self.strokes.pop().unwrap()),
            "redo" => self.strokes.push(self.redo.pop().unwrap()),
            _ => panic!("invalid command {cmd}"),
        }
        self.rev += 1;
    }

    // Deterministic test image. These three curves only exercise view replacement.
    fn pixels(&self) -> Vec<u8> {
        let mut pixels = vec![0; W * H * 3];
        for (i, pixel) in pixels.chunks_exact_mut(3).enumerate() {
            let x = (i % W) as f32;
            let y = (i / W) as f32;
            let grain = |seed: u32| {
                let t = (i as u32).wrapping_add(seed).wrapping_mul(0x847ac53d);
                let h = (t ^ (t >> 15)).wrapping_mul(0x94d049bb);
                (h >> 16) as f32 / 65535.0
            };
            let mut rgb = [247.0, 243.0, 230.0];
            for (j, &width) in self.strokes.iter().enumerate() {
                let t = (x - [66., 105., 98.][j]) / [492., 407., 399.][j];
                let (line, ink) = match j {
                    0 => (
                        282. - 173. * t + 37. * (6.28 * t + 0.13).sin(),
                        [232., 72., 33.],
                    ),
                    1 => (
                        101. + 181. * t - 38. * (6.28 * t + 0.2).sin(),
                        [44., 83., 183.],
                    ),
                    _ => (224. - 58. * (t * 5.4 - 0.6).sin(), [28., 155., 132.]),
                };
                let spread = width as f32 * 0.48 * (0.82 + 0.17 * (t * 9.0).sin() - 0.28 * t);
                let d = (y - line) / spread.max(1.);
                let strand = (d * 31. + 0.8 * (t * 6.).sin()).floor();
                let fiber = (strand * 15.347).sin() * 0.5 + 0.5;
                let edge = grain(71) * 0.09 + fiber * 0.08;
                let fade = (1. - d.abs() - edge).clamp(0., 0.1) * 10.;
                let start = 0.024 * d * d + 0.045 * fiber;
                let tail = 1. - 0.08 * fiber - 0.04 * d * d;
                if t < start || t > tail {
                    continue;
                }
                let a = fade * (0.91 - 0.27 * fiber.powi(5) - 0.08 * grain(284));
                for k in 0..3 {
                    rgb[k] += a * (ink[k] - rgb[k]);
                }
            }
            for k in 0..3 {
                pixel[k] = (rgb[k] + grain(32) * 7. - 3.5) as u8
            }
        }
        pixels
    }

    fn serve(&mut self, binary: &Path, mode: &str) {
        let mut child = Command::new(binary)
            .arg(mode)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        eprintln!(
            "host_pid={} ui_pid={} mode={mode}",
            std::process::id(),
            child.id()
        );
        let mut output = child.stdin.take().unwrap();
        let input = std::io::BufReader::new(child.stdout.take().unwrap());
        for request in input.lines() {
            let request = request.unwrap();
            self.apply(&request);
            eprintln!(
                "command={request} rev={} undo={} redo={} brush={}",
                self.rev,
                self.strokes.len(),
                self.redo.len(),
                self.brush
            );
            output.write_all(&self.rev.to_le_bytes()).unwrap();
            output
                .write_all(&[self.brush, self.strokes.len() as u8, self.redo.len() as u8])
                .unwrap();
            output.write_all(&self.pixels()).unwrap();
            output.flush().unwrap();
        }
        assert!(child.wait().unwrap().success(), "panel failed");
    }
}

fn main() {
    let mut args = std::env::args_os().skip(1);
    let binary = args.next().expect("provide panel path");
    let mut doc = Document {
        brush: 112,
        strokes: vec![],
        redo: vec![],
        rev: 0,
    };
    if args.next().as_deref() == Some(std::ffi::OsStr::new("--demo")) {
        doc.serve(Path::new(&binary), "demo");
        return;
    }
    doc.serve(Path::new(&binary), "check");
    assert_eq!(doc.strokes, [112, 120]);
    assert_eq!(doc.redo, [120]);
    let retained = (doc.rev, doc.pixels());
    let timer = Instant::now();
    // Recompile just the Slint client with a different compile-time UI label.
    let mut compiler = Command::new("cargo")
        .args([
            "build",
            "--offline",
            "--locked",
            "--features",
            "slint/live-preview",
        ])
        .env("SUTU_PANEL_GENERATION", "B")
        .stdout(Stdio::inherit())
        .spawn()
        .unwrap();
    // Replay two operations while no UI process is connected.
    assert!(compiler.try_wait().unwrap().is_none());
    doc.apply("stroke");
    assert_ne!(doc.pixels(), retained.1);
    doc.apply("undo");
    assert_eq!(doc.pixels(), retained.1);
    assert_eq!(doc.redo, [120]);
    let in_flight = compiler.try_wait().unwrap().is_none();
    assert!(compiler.wait().unwrap().success());
    assert!(in_flight, "could not confirm overlap with compilation");
    eprintln!(
        "PASS host painted and undid during panel build; rev={}",
        doc.rev
    );
    eprintln!("panel_rebuild_ms={}", timer.elapsed().as_millis());
    assert_eq!(doc.rev, retained.0 + 2);
    assert_eq!(retained.1, doc.pixels());
    doc.serve(Path::new(&binary), "resume");
    assert_eq!(doc.strokes, [112, 120, 120]);
    assert_eq!(doc.rev, retained.0 + 3);
    eprintln!("PASS independent panel rebuild; same host and redo stack");
}
