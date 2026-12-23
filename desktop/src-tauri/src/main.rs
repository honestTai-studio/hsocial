// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(windows)]
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--lock-update")) {
        if hold_update_lock().is_err() {
            std::process::exit(1);
        }
        return;
    }
    hsocial_desktop_lib::run()
}

// The Bridge holds the pipe open from before its second hash until CreateProcess
// succeeds. Deny write/delete sharing on the EXE and deletion of its parents.
#[cfg(windows)]
fn hold_update_lock() -> std::io::Result<()> {
    use std::fs::OpenOptions;
    use std::io::{self, Read, Write};
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    use std::path::PathBuf;

    const FILE_SHARE_READ: u32 = 1;
    const FILE_SHARE_WRITE: u32 = 2;
    const FILE_FLAG_BACKUP_SEMANTICS: u32 = 0x02000000;
    const FILE_FLAG_OPEN_REPARSE_POINT: u32 = 0x00200000;
    const FILE_ATTRIBUTE_REPARSE_POINT: u32 = 0x400;
    let invalid = || io::Error::from(io::ErrorKind::InvalidInput);
    let path = PathBuf::from(std::env::args_os().nth(2).ok_or_else(invalid)?);
    let updates = path.parent().and_then(|p| p.parent()).ok_or_else(invalid)?;
    if !path.is_absolute()
        || path.extension() != Some("exe".as_ref())
        || updates.file_name() != Some("updates".as_ref())
    {
        return Err(invalid());
    }
    let mut handles = Vec::new();
    for entry in path
        .ancestors()
        .take(4)
        .collect::<Vec<_>>()
        .into_iter()
        .rev()
    {
        let is_dir = entry != path;
        let share = FILE_SHARE_READ | if is_dir { FILE_SHARE_WRITE } else { 0 };
        let file = OpenOptions::new()
            .read(true)
            .share_mode(share)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT | FILE_FLAG_BACKUP_SEMANTICS)
            .open(entry)?;
        let stat = file.metadata()?;
        if stat.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
            || stat.is_dir() != is_dir
            || (!is_dir && !stat.is_file())
        {
            return Err(invalid());
        }
        handles.push(file);
    }
    io::stdout().write_all(b"1")?;
    io::stdout().flush()?;
    io::stdin().read(&mut [0u8])?;
    drop(handles);
    Ok(())
}
