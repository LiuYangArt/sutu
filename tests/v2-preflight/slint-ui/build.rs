fn main() {
    println!("cargo:rerun-if-env-changed=SUTU_PANEL_SOURCE");
    let source = std::env::var("SUTU_PANEL_SOURCE").unwrap_or_else(|_| "ui/panel.slint".into());
    slint_build::compile(source).unwrap();
}
