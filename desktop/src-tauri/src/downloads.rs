//! The renderer holds a handle, never a writable path. Publish only verified bytes.
use base64::{engine::general_purpose::STANDARD, Engine};
use sha2::{Digest, Sha256};
use std::{collections::HashMap, io::Write, path::PathBuf, time::Instant};
use tauri::State;
use tempfile::NamedTempFile;
use tokio::sync::Mutex;

const LIMIT: usize = 64 * 1024 * 1024;
const BLOCK: usize = 65536;
const IO_ERROR: &str = "无法保存文件，请检查目标位置和可用空间";
const INVALID: &str = "文件校验失败，未保存";

fn hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Default)]
pub struct Downloads(Mutex<HashMap<String, Download>>);

struct Download {
    temp: NamedTempFile,
    destination: PathBuf,
    hash: Sha256,
    expected: String,
    size: usize,
    offset: usize,
    touched: Instant,
}

impl Download {
    fn new(destination: PathBuf, size: usize, expected: String) -> Result<Self, String> {
        let parent = destination.parent().ok_or(IO_ERROR)?;
        let temp = NamedTempFile::new_in(parent).map_err(|_| IO_ERROR)?;
        Ok(Self {
            temp,
            destination,
            hash: Sha256::new(),
            expected,
            size,
            offset: 0,
            touched: Instant::now(),
        })
    }

    fn write(&mut self, offset: usize, data: &str) -> Result<(), String> {
        if offset != self.offset || data.is_empty() || data.len() > BLOCK.div_ceil(3) * 4 {
            return Err(INVALID.into());
        }
        let bytes = STANDARD.decode(data).map_err(|_| INVALID)?;
        if bytes.len() > BLOCK || offset + bytes.len() > self.size {
            return Err(INVALID.into());
        }
        self.temp.write_all(&bytes).map_err(|_| IO_ERROR)?;
        self.hash.update(&bytes);
        self.offset += bytes.len();
        self.touched = Instant::now();
        Ok(())
    }

    fn finish(self) -> Result<(), String> {
        if self.offset != self.size || hex(&self.hash.finalize()) != self.expected {
            return Err(INVALID.into());
        }
        self.temp.as_file().sync_all().map_err(|_| IO_ERROR)?;
        self.temp.persist(self.destination).map_err(|_| IO_ERROR)?;
        Ok(())
    }
}

#[tauri::command]
pub async fn begin_download(
    id: String,
    name: String,
    size: usize,
    sha256: String,
    jobs: State<'_, Downloads>,
) -> Result<bool, String> {
    if id.len() != 36
        || size > LIMIT
        || sha256.len() != 64
        || !sha256.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return Err(INVALID.into());
    }
    let name = name.trim_matches(['.', ' ']);
    if name.is_empty()
        || name.len() > 512
        || name.contains(['/', '\\', ':'])
        || name.chars().any(char::is_control)
    {
        return Err("文件名无效".into());
    }
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_title("保存文件")
        .set_file_name(name)
        .save_file()
        .await
    else {
        return Ok(false);
    };
    let mut jobs = jobs.0.lock().await;
    jobs.retain(|_, job| job.touched.elapsed().as_secs() < 1800);
    if jobs.len() >= 8 || jobs.contains_key(&id) {
        return Err("同时保存的文件过多，请稍后重试".into());
    }
    jobs.insert(id, Download::new(file.path().to_owned(), size, sha256)?);
    Ok(true)
}

#[tauri::command]
pub async fn write_download(
    id: String,
    offset: usize,
    data: String,
    jobs: State<'_, Downloads>,
) -> Result<(), String> {
    jobs.0
        .lock()
        .await
        .get_mut(&id)
        .ok_or(INVALID)?
        .write(offset, &data)
}

#[tauri::command]
pub async fn end_download(
    id: String,
    commit: bool,
    jobs: State<'_, Downloads>,
) -> Result<(), String> {
    let file = jobs.0.lock().await.remove(&id).ok_or(INVALID)?;
    if commit {
        file.finish()?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn publish_only_complete_verified_chunks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("测试.json");
        std::fs::write(&path, b"original").unwrap();
        let bytes = vec![17u8; BLOCK + 1];
        let hash = hex(&Sha256::digest(&bytes));
        let start = || Download::new(path.clone(), bytes.len(), hash.clone()).unwrap();
        let mut partial = start();
        assert!(partial.write(5, "YQ==").is_err());
        assert!(partial.write(0, &STANDARD.encode(&bytes)).is_err());
        assert!(partial.finish().is_err());
        let mut corrupt = start();
        corrupt.write(0, &STANDARD.encode(&bytes[..BLOCK])).unwrap();
        corrupt.write(BLOCK, "YQ==").unwrap();
        assert!(corrupt.finish().is_err());
        drop(start());
        assert_eq!(dir.path().read_dir().unwrap().count(), 1);
        assert_eq!(std::fs::read(&path).unwrap(), b"original");
        let mut valid = start();
        valid.write(0, &STANDARD.encode(&bytes[..BLOCK])).unwrap();
        valid
            .write(BLOCK, &STANDARD.encode(&bytes[BLOCK..]))
            .unwrap();
        valid.finish().unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), bytes);
    }
}
