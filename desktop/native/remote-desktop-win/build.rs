// Embeds the conversion shader as bytecode, so the helper needs no compiler or d3dcompiler at runtime.
// Uses the fxc that ships with the Windows SDK (the one Rust's MSVC toolchain already requires).
use std::path::PathBuf;
use std::process::Command;
use std::{env, fs};

fn exists(path: &str) -> bool {
    PathBuf::from(path).is_file()
}

fn from_kits() -> Option<String> {
    let mut roots: Vec<PathBuf> = Vec::new();
    if let Ok(p) = env::var("WindowsSdkVerBinPath") {
        roots.push(PathBuf::from(p).join("x64").join("fxc.exe"));
    }
    if let Ok(p) = env::var("WindowsSdkDir") {
        let root = PathBuf::from(&p);
        roots.push(root.join("bin").join("x64").join("fxc.exe"));
        if let Ok(dir) = fs::read_dir(root.join("bin")) {
            let mut versions: Vec<(u64, PathBuf)> = dir
                .filter_map(|e| e.ok())
                .map(|e| e.path())
                .filter_map(|p| {
                    let name = p.file_name()?.to_str()?.to_string();
                    let version: u64 = name.split('.').filter_map(|n| n.parse::<u64>().ok()).fold(0u64, |acc, n| acc.saturating_mul(1000).saturating_add(n));
                    Some((version, p.join("x64").join("fxc.exe")))
                })
                .collect();
            versions.sort_by(|a, b| b.0.cmp(&a.0));
            roots.extend(versions.into_iter().map(|(_, p)| p));
        }
    }
    let pf86 = env::var("ProgramFiles(x86)").unwrap_or_else(|_| r"C:\Program Files (x86)".into());
    let kits = PathBuf::from(pf86).join("Windows Kits").join("10").join("bin");
    if let Ok(dir) = fs::read_dir(&kits) {
        let mut versions: Vec<(u64, PathBuf)> = dir
            .filter_map(|e| e.ok())
            .map(|e| e.path())
            .filter_map(|p| {
                let name = p.file_name()?.to_str()?.to_string();
                let version: u64 = name.split('.').filter_map(|n| n.parse::<u64>().ok()).fold(0u64, |acc, n| acc.saturating_mul(1000).saturating_add(n));
                Some((version, p.join("x64").join("fxc.exe")))
            })
            .collect();
        versions.sort_by(|a, b| b.0.cmp(&a.0));
        roots.extend(versions.into_iter().map(|(_, p)| p));
    }
    roots.into_iter().filter_map(|p| p.to_str().map(str::to_string)).find(|p| exists(p))
}

fn find_fxc() -> String {
    if let Ok(p) = env::var("FXC") {
        return p;
    }
    if let Some(p) = from_kits() {
        return p;
    }
    "fxc.exe".into()
}

fn main() {
    let out = PathBuf::from(env::var("OUT_DIR").unwrap());
    let src = "src/convert.hlsl";
    let dst = out.join("convert.cso");
    println!("cargo:rerun-if-changed={src}");
    println!("cargo:rerun-if-env-changed=FXC");
    let fxc = find_fxc();
    let profiles = [("VSMain", "vs_5_0"), ("LumaMain", "ps_5_0"), ("ChromaMain", "ps_5_0")];
    let mut blob = Vec::new();
    for (entry, profile) in profiles {
        let part = out.join(format!("{entry}.cso"));
        let status = Command::new(&fxc)
            .args(["/nologo", "/O3", "/T", profile, "/E", entry, "/Fo"])
            .arg(&part)
            .arg(src)
            .status()
            .unwrap_or_else(|e| panic!("cannot run {fxc} ({e}); set FXC to the Windows SDK fxc.exe"));
        assert!(status.success(), "fxc failed for {entry}");
        let bytes = fs::read(&part).unwrap();
        blob.extend_from_slice(&(bytes.len() as u32).to_le_bytes());
        blob.extend_from_slice(&bytes);
    }
    fs::write(dst, blob).unwrap();
}
