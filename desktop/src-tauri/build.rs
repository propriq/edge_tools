use std::process::Command;

fn main() {
    println!("cargo:rerun-if-env-changed=TAURI_SIGNING_PUBLIC_KEY");
    println!("cargo:rerun-if-env-changed=EDGE_TOOLS_GIT_COMMIT");
    println!("cargo:rerun-if-changed=../../.git/HEAD");

    let git_commit = std::env::var("EDGE_TOOLS_GIT_COMMIT")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .or_else(|| {
            Command::new("git")
                .args(["rev-parse", "--short=7", "HEAD"])
                .output()
                .ok()
                .filter(|o| o.status.success())
                .and_then(|o| String::from_utf8(o.stdout).ok())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .unwrap_or_else(|| "dev".to_string());
    println!("cargo:rustc-env=EDGE_TOOLS_GIT_COMMIT={git_commit}");

    let pubkey = std::env::var("TAURI_SIGNING_PUBLIC_KEY")
        .unwrap_or_default()
        .trim()
        .to_string();
    println!("cargo:rustc-env=EDGE_TOOLS_UPDATER_PUBKEY={pubkey}");

    tauri_build::build()
}
