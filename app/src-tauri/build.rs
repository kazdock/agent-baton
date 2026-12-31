fn main() {
    for path in ["native", "scripts/check_stages.py", "assets/diagnostics.py"] {
        println!("cargo:rerun-if-changed=../../{path}");
    }
    println!("cargo:rerun-if-changed=../../Makefile");
    let status = std::process::Command::new("make")
        .args(["-C", "../..", "native"])
        .status()
        .expect("could not run make native");
    assert!(status.success(), "could not build desktop helper");
    tauri_build::build()
}
