mod check;
use slint::{ComponentHandle, Image, Rgb8Pixel, SharedPixelBuffer};
use std::io::{Read, Write};
slint::include_modules!();

fn refresh(panel: &Panel, cmd: &str) {
    // A bounded toy frame via private pipes. The real editor must keep pixels on the GPU.
    println!("{cmd}");
    std::io::stdout().flush().unwrap();
    let mut input = std::io::stdin().lock();
    let mut meta = [0u8; 7];
    input.read_exact(&mut meta).unwrap();
    let mut rgb = SharedPixelBuffer::<Rgb8Pixel>::new(620, 400);
    input.read_exact(rgb.make_mut_bytes()).unwrap();
    panel.set_sheet(Image::from_rgb8(rgb));
    panel.set_brush(meta[4] as i32);
    panel.set_count(meta[5] as i32);
    panel.set_dirty(meta[5] > 0);
    panel.set_redo_ready(meta[6] > 0);
    panel.set_revision(i32::from_le_bytes(meta[..4].try_into().unwrap()));
}

fn main() {
    let mode = std::env::args().nth(1).expect("start via host");
    let pump = (mode != "demo").then(check::install);
    let panel = Panel::new().unwrap();
    let build = option_env!("SUTU_PANEL_GENERATION").unwrap_or("A");
    panel.set_build_id(build.into());
    let weak = panel.as_weak();
    panel.on_command(move |cmd| refresh(&weak.upgrade().unwrap(), &cmd));
    refresh(&panel, "read");
    if let Some(pump) = pump {
        panel.window().set_size(slint::PhysicalSize::new(936, 554));
        panel.show().unwrap();
        check::verify(&panel, &pump, &mode, build);
        panel.hide().unwrap();
    } else {
        panel.run().unwrap();
    }
}
