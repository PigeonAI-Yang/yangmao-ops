fn main() {
    // Release builds embed the installed application root documented in
    // docs/operations/workbench-release-build.md. Debug and test builds keep
    // the real manifest directory so checkouts and CI resolve paths inside
    // their own repository tree.
    let root = if std::env::var("PROFILE").as_deref() == Ok("release") {
        "J:/PigeonYang/yangmao-ops".to_owned()
    } else {
        std::env::var("CARGO_MANIFEST_DIR").expect("Cargo provides CARGO_MANIFEST_DIR to build scripts")
    };
    println!("cargo:rustc-env=CARGO_MANIFEST_DIR={root}");
}
