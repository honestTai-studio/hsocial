use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, Command};
use tokio::sync::{mpsc, oneshot, Mutex};
use tokio::time::timeout;

const MAX_FRAME: u64 = 16 * 1024 * 1024;
const MAX_PENDING: usize = 64;
type Reply = Result<Value, Value>;

async fn read_frame(
    input: &mut (impl tokio::io::AsyncBufRead + Unpin),
    frame: &mut Vec<u8>,
) -> Result<(), &'static str> {
    frame.clear();
    match input.take(MAX_FRAME + 1).read_until(b'\n', frame).await {
        Ok(0) | Err(_) => Err("Bridge 连接中断"),
        Ok(count) if count as u64 > MAX_FRAME => Err("Bridge 响应超过 16 MiB，请减少条数"),
        Ok(_) if frame.last() != Some(&b'\n') => Err("Bridge 响应不完整"),
        Ok(_) => Ok(()),
    }
}

struct BridgeProcess {
    writer: mpsc::Sender<()>,
    writer_task: tokio::task::AbortHandle,
    queue: VecDeque<(String, Vec<u8>)>,
    pending: HashMap<String, oneshot::Sender<Reply>>,
    generation: u64,
    child: Child,
}

impl BridgeProcess {
    fn remove(&mut self, id: &str) -> Option<oneshot::Sender<Reply>> {
        self.queue.retain(|(queued, _)| queued != id);
        self.pending.remove(id)
    }

    fn disconnect(self, reason: &str) -> Child {
        // A blocked write must release stdin immediately so Node sees EOF before reap.
        self.writer_task.abort();
        drop(self.writer);
        for reply in self.pending.into_values() {
            let _ = reply.send(Err(json!({"code":"BRIDGE_EXITED","message":reason})));
        }
        self.child
    }
}

async fn reap(mut child: Child) {
    if !matches!(
        timeout(Duration::from_millis(1300), child.wait()).await,
        Ok(Ok(_))
    ) {
        let _ = child.start_kill();
        let _ = child.wait().await;
    }
}

#[derive(Clone)]
pub struct BridgeClient {
    emit: Arc<dyn Fn(Value) + Send + Sync>,
    on_exit_request: Arc<dyn Fn() + Send + Sync>,
    proc: Arc<Mutex<Option<BridgeProcess>>>,
    early_cancels: Arc<Mutex<VecDeque<String>>>,
    closing: Arc<AtomicBool>,
    seq: Arc<AtomicU64>,
    workbench_profile: bool,
    preview_profile: bool,
}

impl BridgeClient {
    pub fn new(app: AppHandle) -> Self {
        let preview_profile = app.config().identifier == "studio.honesttai.hsocial.preview";
        let workbench_profile =
            preview_profile || app.config().identifier == "studio.honesttai.hsocial.workbench";
        let exit_app = app.clone();
        let mut client = Self::with_callbacks(
            move |event| {
                if app.emit("hsocial:event", event).is_err() {
                    eprintln!("[hsocial-tauri] event delivery failed");
                }
            },
            move || {
                exit_app.exit(0);
            },
        );
        client.workbench_profile = workbench_profile;
        client.preview_profile = preview_profile;
        client
    }

    #[cfg(test)]
    fn with_events(emit: impl Fn(Value) + Send + Sync + 'static) -> Self {
        Self::with_callbacks(emit, || {})
    }

    fn with_callbacks(
        emit: impl Fn(Value) + Send + Sync + 'static,
        on_exit_request: impl Fn() + Send + Sync + 'static,
    ) -> Self {
        Self {
            emit: Arc::new(emit),
            on_exit_request: Arc::new(on_exit_request),
            proc: Arc::new(Mutex::new(None)),
            early_cancels: Arc::new(Mutex::new(VecDeque::new())),
            closing: Arc::new(AtomicBool::new(false)),
            seq: Arc::new(AtomicU64::new(1)),
            workbench_profile: false,
            preview_profile: false,
        }
    }

    fn request_app_exit(&self) {
        if !self.closing.swap(true, Ordering::AcqRel) {
            (self.on_exit_request)();
        }
    }

    pub async fn warmup(&self) {
        let mut guard = self.proc.lock().await;
        let _ = self.ensure_started(&mut guard);
    }

    fn ensure_started<'a>(
        &self,
        guard: &'a mut Option<BridgeProcess>,
    ) -> Result<&'a mut BridgeProcess, Value> {
        if self.closing.load(Ordering::Acquire) {
            return Err(json!({"code":"BRIDGE_CLOSED","message":"应用正在退出"}));
        }
        if guard.as_mut().is_some_and(|process| {
            matches!(process.child.try_wait(), Ok(None)) && !process.writer.is_closed()
        }) {
            return Ok(guard.as_mut().unwrap());
        }
        if let Some(previous) = guard.take() {
            self.finish(previous, "Bridge 进程已退出");
        }

        let bridge_script = resolve_bridge_script().ok_or_else(|| {
            json!({
                "code": "BRIDGE_NOT_FOUND",
                "message": "未找到 desktop/bridge/server.mjs，请检查工作区路径或设置 HSOCIAL_BRIDGE_PATH"
            })
        })?;

        let work_dir = bridge_script
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| PathBuf::from("."));

        let node_bin = resolve_node_binary(Some(&work_dir)).map_err(|message| {
            json!({
                "code": "NODE_NOT_FOUND",
                "message": message
            })
        })?;

        let mut cmd = Command::new(&node_bin);
        // The optional workbench bundle can run alongside the installed client.
        if self.workbench_profile {
            cmd.env("HSOCIAL_APP_PROFILE", "workbench");
        } else {
            cmd.env_remove("HSOCIAL_APP_PROFILE");
        }
        if self.workbench_profile && std::env::var_os("HSOCIAL_HOME").is_none() {
            let home = std::env::var_os("HOME")
                .or_else(|| std::env::var_os("USERPROFILE"))
                .ok_or_else(|| json!({"message":"找不到用户目录"}))?;
            let profile = if self.preview_profile {
                ".hsocial-preview"
            } else {
                ".hsocial-workbench"
            };
            cmd.env("HSOCIAL_HOME", PathBuf::from(home).join(profile));
        }
        cmd.arg(&bridge_script)
            .arg("--stdio")
            .arg("--host-exe")
            .arg(std::env::current_exe().map_err(|_| json!({"message":"无法定位桌面宿主"}))?)
            .env_remove("NODE_OPTIONS")
            .env_remove("NODE_PATH")
            .current_dir(&work_dir)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);

        #[cfg(windows)]
        {
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }

        // Preserve user's PATH; append bundled runtime/node at the tail so any externally installed
        // Node.js (Homebrew / nvm / fnm / Volta / Windows nodejs) stays preferred in child shells,
        // while fresh machines without Node seamlessly fall back to the bundled runtime.
        let is_bundled = resolve_bundled_node(Some(&work_dir)).as_deref() == Some(node_bin.as_path());
        if let Some(parent) = node_bin.parent() {
            let existing = std::env::var("PATH").unwrap_or_default();
            cmd.env("PATH", merge_node_path(parent, &existing, is_bundled));
        }

        // Ensure Node's native fetch() honors env/OS system proxies (e.g. Clash/V2Ray on Windows/macOS)
        // while keeping local loopback (Chrome CDP / local bridge) direct.
        apply_proxy_env(&mut cmd);

        let child = cmd.spawn().map_err(|e| {
            json!({
                "code": "BRIDGE_SPAWN_FAILED",
                "message": format!("启动 hsocial Node Bridge 失败: {e}")
            })
        })?;

        Ok(guard.insert(self.connect(child)?))
    }

    fn connect(&self, mut child: Child) -> Result<BridgeProcess, Value> {
        let mut stdin = child.stdin.take().ok_or_else(|| {
            json!({
                "code": "BRIDGE_PIPE_ERROR",
                "message": "无法打开 Bridge stdin 管道"
            })
        })?;

        let stdout = child.stdout.take().ok_or_else(|| {
            json!({
                "code": "BRIDGE_PIPE_ERROR",
                "message": "无法打开 Bridge stdout 管道"
            })
        })?;

        let generation = self.seq.fetch_add(1, Ordering::Relaxed);
        let (writer, mut wake) = mpsc::channel(1);
        let sender = self.clone();
        let writer_task = tokio::spawn(async move {
            while wake.recv().await.is_some() {
                loop {
                    let next = sender
                        .proc
                        .lock()
                        .await
                        .as_mut()
                        .filter(|process| process.generation == generation)
                        .and_then(|process| process.queue.pop_front());
                    let Some((_, payload)) = next else { break };
                    if !matches!(
                        timeout(Duration::from_secs(5), stdin.write_all(&payload)).await,
                        Ok(Ok(()))
                    ) {
                        drop(stdin);
                        sender.retire(generation, "Bridge 写入失败或超时").await;
                        return;
                    }
                }
            }
        });

        let reader = self.clone();
        tokio::spawn(async move {
            let mut input = BufReader::with_capacity(65536, stdout);
            let mut frame = Vec::new();
            let reason = loop {
                if let Err(reason) = read_frame(&mut input, &mut frame).await {
                    break reason;
                }
                let parsed = if frame.len() > 256 * 1024 {
                    let large = std::mem::take(&mut frame);
                    match tokio::task::spawn_blocking(move || {
                        serde_json::from_slice::<Value>(&large)
                    })
                    .await
                    {
                        Ok(result) => result,
                        Err(_) => break "Bridge 响应解析失败",
                    }
                } else {
                    serde_json::from_slice::<Value>(&frame)
                };
                let Ok(mut msg) = parsed else { continue };
                let mut current = reader.proc.lock().await;
                let Some(process) = current
                    .as_mut()
                    .filter(|process| process.generation == generation)
                else {
                    return;
                };
                if msg.get("channel").is_some() {
                    drop(current);
                    if msg["channel"] == "updater:status" && msg["status"]["phase"] == "restarting"
                    {
                        reader.request_app_exit();
                        continue;
                    }
                    (reader.emit)(msg);
                    continue;
                }
                let Some(id) = msg.get("id").and_then(Value::as_str) else {
                    continue;
                };
                let reply = process.pending.remove(id);
                drop(current);
                if let Some(reply) = reply {
                    let result = if msg["ok"] == true {
                        Ok(msg["result"].take())
                    } else {
                        Err(msg.get_mut("error").map(Value::take).unwrap_or_else(
                            || json!({"code":"ERROR","message":"Bridge 返回未知错误"}),
                        ))
                    };
                    let _ = reply.send(result);
                }
            };
            reader.retire(generation, reason).await;
        });
        Ok(BridgeProcess {
            child,
            writer,
            writer_task: writer_task.abort_handle(),
            queue: VecDeque::new(),
            pending: HashMap::new(),
            generation,
        })
    }

    fn finish(&self, process: BridgeProcess, reason: &str) {
        let unexpected = !self.closing.load(Ordering::SeqCst);
        let gen = process.generation;
        let child = process.disconnect(reason);
        tokio::spawn(reap(child));
        if unexpected {
            #[cfg(not(test))]
            crate::record_native_crash(
                "bridge_exit",
                reason,
                &format!("Bridge exited unexpectedly (generation={gen}): {reason}"),
            );
            #[cfg(test)]
            let _ = gen;
        }
        (self.emit)(json!({"type":"event","channel":"bridge:exit"}));
    }

    async fn retire(&self, generation: u64, reason: &str) {
        let mut guard = self.proc.lock().await;
        if guard
            .as_ref()
            .is_some_and(|process| process.generation == generation)
        {
            if let Some(process) = guard.take() {
                drop(guard);
                self.finish(process, reason);
            }
        }
    }

    pub async fn cancel(&self, id: String) {
        let mut guard = self.proc.lock().await;
        if let Some(reply) = guard.as_mut().and_then(|process| process.remove(&id)) {
            let _ = reply.send(Err(json!({"code":"CANCELLED","message":"已取消"})));
        } else {
            let mut cancelled = self.early_cancels.lock().await;
            if cancelled.len() >= MAX_PENDING {
                cancelled.pop_front();
            }
            cancelled.push_back(id);
        }
    }

    async fn request(&self, id: String, method: &str, params: Value) -> Reply {
        let deadline = if matches!(method, "updater.download" | "updater.install") {
            1900
        } else if method == "command.run" && params["action"] == "search" {
            30
        } else if matches!(
            method,
            "meta.catalog" | "meta.history" | "command.stream.stop"
        ) {
            10
        } else {
            120
        };
        let mut payload =
            serde_json::to_vec(&json!({"id": id, "method": method, "params": params}))
                .map_err(|err| json!({"code":"ENCODE_ERROR","message":err.to_string()}))?;
        payload.push(b'\n');
        if payload.len() as u64 > MAX_FRAME {
            return Err(json!({"code":"FRAME_TOO_LARGE","message":"Bridge 请求超过 16 MiB"}));
        }
        let (reply, receiver) = oneshot::channel();
        let generation = {
            let mut guard = self.proc.lock().await;
            let mut cancelled = self.early_cancels.lock().await;
            if let Some(index) = cancelled.iter().position(|entry| entry == &id) {
                cancelled.remove(index);
                return Err(json!({"code":"CANCELLED","message":"已取消"}));
            }
            drop(cancelled);
            let process = self.ensure_started(&mut guard)?;
            if process.pending.len() >= MAX_PENDING || process.pending.contains_key(&id) {
                return Err(json!({"code":"BRIDGE_BUSY","message":"Bridge 繁忙，请稍后重试"}));
            }
            if let Err(mpsc::error::TrySendError::Closed(_)) = process.writer.try_send(()) {
                return Err(json!({"code":"BRIDGE_EXITED","message":"Bridge 已退出"}));
            }
            process.queue.push_back((id.clone(), payload));
            process.pending.insert(id.clone(), reply);
            process.generation
        };
        match timeout(Duration::from_secs(deadline), receiver).await {
            Ok(Ok(result)) => result,
            Ok(Err(_)) => Err(json!({"code":"BRIDGE_DROPPED","message":"Bridge 连接中断"})),
            Err(_) => {
                let mut guard = self.proc.lock().await;
                if let Some(process) = guard
                    .as_mut()
                    .filter(|process| process.generation == generation)
                {
                    process.remove(&id);
                }
                drop(guard);
                if matches!(method, "meta.catalog" | "meta.history") {
                    self.retire(generation, "Bridge 无响应，已断开连接").await;
                }
                Err(json!({"code":"BRIDGE_TIMEOUT","message":"请求超时，请先核实操作结果"}))
            }
        }
    }

    pub async fn call(&self, request_id: String, method: &str, params: Value) -> Reply {
        let t0 = std::time::Instant::now();
        let id = self.seq.fetch_add(1, Ordering::Relaxed);
        eprintln!("[hsocial-tauri] rpc #{id} {method} start");
        let res = self.request(request_id, method, params).await;
        let status = match &res {
            Ok(_) => "ok",
            Err(error) if error["code"] == "CANCELLED" => "cancelled",
            Err(_) => "err",
        };
        eprintln!(
            "[hsocial-tauri] rpc #{id} {} {} ({}ms)",
            method,
            status,
            t0.elapsed().as_millis()
        );
        if method == "updater.install"
            && matches!(&res, Ok(value) if value["phase"] == "restarting")
        {
            self.request_app_exit();
        }
        res
    }

    pub async fn shutdown(&self) {
        self.closing.store(true, Ordering::Release);
        let maybe_proc = { self.proc.lock().await.take() };
        if let Some(process) = maybe_proc {
            let child = process.disconnect("应用正在退出");
            let _ = timeout(Duration::from_millis(1600), reap(child)).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(debug_assertions)]
    #[test]
    fn development_uses_the_current_workspace_bridge() {
        if std::env::var_os("HSOCIAL_BRIDGE_PATH").is_none() {
            let workspace = Path::new(env!("CARGO_MANIFEST_DIR")).parent().unwrap();
            assert_eq!(
                resolve_bridge_script(),
                Some(workspace.join("bridge/server.mjs"))
            );
        }
    }

    #[cfg(unix)]
    async fn attach(client: &BridgeClient, command: &mut Command) -> u64 {
        let child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut guard = client.proc.lock().await;
        let process = client.connect(child).unwrap();
        guard.insert(process).generation
    }

    #[cfg(unix)]
    #[test]
    fn cancellation_frees_slots_and_removes_queued_frames() {
        tauri::async_runtime::block_on(async {
            let client = BridgeClient::with_events(|_| {});
            attach(&client, Command::new("/bin/sleep").arg("20")).await;
            let mut tasks = Vec::new();
            for index in 0..MAX_PENDING {
                let bridge = client.clone();
                tasks.push(tokio::spawn(async move {
                    bridge.request(index.to_string(), "test", json!({})).await
                }));
            }
            timeout(Duration::from_secs(2), async {
                loop {
                    if client.proc.lock().await.as_ref().unwrap().pending.len() == MAX_PENDING {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            let busy = client.request("busy".into(), "test", json!({})).await;
            assert_eq!(busy.unwrap_err()["code"], "BRIDGE_BUSY");
            for (index, task) in tasks.into_iter().enumerate() {
                client.cancel(index.to_string()).await;
                assert_eq!(task.await.unwrap().unwrap_err()["code"], "CANCELLED");
            }
            client.cancel("early".into()).await;
            let early = client.request("early".into(), "test", json!({})).await;
            assert_eq!(early.unwrap_err()["code"], "CANCELLED");
            {
                let guard = client.proc.lock().await;
                let process = guard.as_ref().unwrap();
                assert!(process.pending.is_empty());
                assert!(process.queue.is_empty());
            }
            client.shutdown().await;
        });
    }

    #[cfg(unix)]
    #[test]
    fn stalled_writer_retires_and_replacement_recovers() {
        tauri::async_runtime::block_on(async {
            let (events, mut received) = mpsc::unbounded_channel();
            let client = BridgeClient::with_events(move |event| events.send(event).unwrap());
            let old = attach(&client, Command::new("/bin/sleep").arg("20")).await;
            let bridge = client.clone();
            let stalled = tokio::spawn(async move {
                let data = json!({"payload": "x".repeat(1024 * 1024)});
                bridge.request("blocked".into(), "test", data).await
            });
            tokio::time::sleep(Duration::from_millis(150)).await;
            let bridge = client.clone();
            let queued =
                tokio::spawn(
                    async move { bridge.request("queued".into(), "test", json!({})).await },
                );
            timeout(Duration::from_secs(1), async {
                loop {
                    if client.proc.lock().await.as_ref().unwrap().queue.len() == 1 {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
                client.cancel("queued".into()).await;
                assert_eq!(queued.await.unwrap().unwrap_err()["code"], "CANCELLED");
                assert!(client.proc.lock().await.as_ref().unwrap().queue.is_empty());
            })
            .await
            .unwrap();
            let result = timeout(Duration::from_secs(7), stalled).await.unwrap();
            assert_eq!(result.unwrap().unwrap_err()["code"], "BRIDGE_EXITED");
            assert_eq!(received.recv().await.unwrap()["channel"], "bridge:exit");
            let mut responder = Command::new("/bin/sh");
            responder
                .arg("-c")
                .arg(r#"read -r line; echo '{"id":"new","ok":true,"result":42}'; cat >/dev/null"#);
            attach(&client, &mut responder).await;
            client.retire(old, "late exit").await;
            let result = client.request("new".into(), "test", json!({})).await;
            assert_eq!(result.unwrap(), 42);
            client.shutdown().await;
        });
    }

    #[cfg(unix)]
    #[test]
    fn updater_restarting_triggers_host_exit_once_and_blocks_respawn() {
        tauri::async_runtime::block_on(async {
            let exits = Arc::new(AtomicU64::new(0));
            let exits_cb = exits.clone();
            let client = BridgeClient::with_callbacks(
                |_| {},
                move || {
                    exits_cb.fetch_add(1, Ordering::AcqRel);
                },
            );
            let mut responder = Command::new("/bin/sh");
            responder.arg("-c").arg(
                r#"read -r line; echo '{"channel":"updater:status","status":{"phase":"restarting"}}'; echo '{"id":"u1","ok":true,"result":{"phase":"restarting"}}'; cat >/dev/null"#,
            );
            attach(&client, &mut responder).await;
            let res = client
                .call("u1".into(), "updater.install", json!({}))
                .await
                .unwrap();
            assert_eq!(res["phase"], "restarting");
            assert_eq!(exits.load(Ordering::Acquire), 1);
            assert!(client.closing.load(Ordering::Acquire));
            client.shutdown().await;
        });
    }

    #[cfg(unix)]
    #[test]
    fn updater_install_restarting_reply_triggers_host_exit_even_without_event() {
        tauri::async_runtime::block_on(async {
            let exits = Arc::new(AtomicU64::new(0));
            let exits_cb = exits.clone();
            let client = BridgeClient::with_callbacks(
                |_| {},
                move || {
                    exits_cb.fetch_add(1, Ordering::AcqRel);
                },
            );
            let mut responder = Command::new("/bin/sh");
            responder.arg("-c").arg(
                r#"read -r line; echo '{"id":"u2","ok":true,"result":{"phase":"restarting"}}'; cat >/dev/null"#,
            );
            attach(&client, &mut responder).await;
            let res = client
                .call("u2".into(), "updater.install", json!({}))
                .await
                .unwrap();
            assert_eq!(res["phase"], "restarting");
            assert_eq!(exits.load(Ordering::Acquire), 1);
            assert!(client.closing.load(Ordering::Acquire));
            client.shutdown().await;
        });
    }

    #[test]
    fn bounded_frames() {
        tauri::async_runtime::block_on(async {
            let mut frame = vec![];
            let mut input = &b"one\ntwo\npartial"[..];
            read_frame(&mut input, &mut frame).await.unwrap();
            assert_eq!(frame, b"one\n");
            read_frame(&mut input, &mut frame).await.unwrap();
            assert_eq!(frame, b"two\n");
            assert!(read_frame(&mut input, &mut frame).await.is_err());
            let huge = vec![b'x'; MAX_FRAME as usize + 100];
            assert!(read_frame(&mut huge.as_slice(), &mut frame).await.is_err());
            assert_eq!(frame.len() as u64, MAX_FRAME + 1);
        });
    }

    #[test]
    fn windows_proxy_parsing_and_no_proxy_merge() {
        assert_eq!(
            parse_windows_proxy_server("127.0.0.1:7897"),
            (
                Some("http://127.0.0.1:7897".into()),
                Some("http://127.0.0.1:7897".into()),
            )
        );
        assert_eq!(
            parse_windows_proxy_server(
                "http=127.0.0.1:7897;https=127.0.0.1:7898;socks=127.0.0.1:7899"
            ),
            (
                Some("http://127.0.0.1:7897".into()),
                Some("http://127.0.0.1:7898".into()),
            )
        );
        assert_eq!(
            parse_windows_proxy_server("socks=127.0.0.1:7899"),
            (None, None)
        );
        let reg_sample = "\
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\n\
    ProxyEnable    REG_DWORD    0x1\n\
    ProxyServer    REG_SZ    127.0.0.1:7897\n\
    ProxyOverride    REG_SZ    localhost;127.*;*.internal.local;<local>;gname.com\n";
        let detected = parse_windows_reg_proxy(reg_sample).unwrap();
        assert_eq!(
            detected.http_proxy.as_deref(),
            Some("http://127.0.0.1:7897")
        );
        assert_eq!(
            detected.https_proxy.as_deref(),
            Some("http://127.0.0.1:7897")
        );
        let merged = merge_no_proxy(
            Some("localhost,example.org"),
            detected.proxy_override.as_deref(),
        );
        assert_eq!(
            merged,
            "127.0.0.1,localhost,::1,example.org,.internal.local,gname.com"
        );

        let reg_disabled =
            "    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    127.0.0.1:7897\n";
        assert!(parse_windows_reg_proxy(reg_disabled).is_none());

        let scutil_sample = "<dictionary> {\n  HTTPEnable : 1\n  HTTPPort : 7897\n  HTTPProxy : 127.0.0.1\n  HTTPSEnable : 1\n  HTTPSPort : 7897\n  HTTPSProxy : 127.0.0.1\n}\n";
        let mac = parse_macos_scutil_proxy(scutil_sample).unwrap();
        assert_eq!(mac.http_proxy.as_deref(), Some("http://127.0.0.1:7897"));
        assert_eq!(mac.https_proxy.as_deref(), Some("http://127.0.0.1:7897"));
    }

    #[test]
    fn node_version_parsing_and_support_checks() {
        assert_eq!(parse_node_version("v24.16.0\n"), Some((24, 16, 0)));
        assert_eq!(parse_node_version("v22.22.2-nightly.1"), Some((22, 22, 2)));
        assert_eq!(parse_node_version("invalid"), None);

        assert!(!is_supported_node_version(20, 19, 0));
        assert!(!is_supported_node_version(22, 22, 1));
        assert!(is_supported_node_version(22, 22, 2));
        assert!(is_supported_node_version(22, 23, 0));
        assert!(!is_supported_node_version(23, 11, 0));
        assert!(!is_supported_node_version(24, 14, 9));
        assert!(is_supported_node_version(24, 15, 0));
        assert!(is_supported_node_version(24, 16, 0));
        assert!(!is_supported_node_version(25, 0, 0));
        assert!(is_supported_node_version(26, 0, 0));
    }

    #[test]
    fn windows_registry_path_parsing_and_env_expansion() {
        let reg_out = "\
HKEY_CURRENT_USER\\Environment\n\
    Path    REG_EXPAND_SZ    %USERPROFILE%\\scoop\\shims;C:\\Program Files\\nodejs;\n";
        let parsed = parse_windows_reg_path(reg_out);
        assert_eq!(
            parsed,
            vec![
                PathBuf::from(r"%USERPROFILE%\scoop\shims"),
                PathBuf::from(r"C:\Program Files\nodejs"),
            ]
        );
        let expanded = expand_windows_env_vars_with(r"%USERPROFILE%\scoop\shims", |key| {
            if key.eq_ignore_ascii_case("USERPROFILE") {
                Some(r"C:\Users\Alice".into())
            } else {
                None
            }
        });
        assert_eq!(expanded, r"C:\Users\Alice\scoop\shims");
    }

    #[test]
    fn bundled_node_resolves_inside_runtime_dir_and_honors_override() {
        let dir = tempfile::tempdir().unwrap();
        let node_dir = dir.path().join("node");
        std::fs::create_dir_all(&node_dir).unwrap();
        let bundled = node_dir.join(node_binary_name());
        std::fs::write(&bundled, b"#!/bin/sh\necho v24.16.0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&bundled, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
        assert_eq!(resolve_bundled_node_in_dir(dir.path()), Some(bundled.clone()));
        assert_eq!(
            resolve_node_binary_with_override(Some(dir.path()), None).unwrap(),
            bundled
        );

        let override_bin = dir.path().join(format!("custom-{}", node_binary_name()));
        std::fs::write(&override_bin, b"#!/bin/sh\necho v24.16.0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&override_bin, std::fs::Permissions::from_mode(0o755))
                .unwrap();
        }
        assert_eq!(
            resolve_node_binary_with_override(Some(dir.path()), Some(&override_bin)).unwrap(),
            override_bin
        );
    }

    #[test]
    fn merge_node_path_appends_bundled_node_as_fallback() {
        let sep = if cfg!(windows) { ";" } else { ":" };
        let bundled = Path::new("/app/runtime/node");
        let existing = format!("/opt/homebrew/bin{sep}/usr/bin");
        assert_eq!(
            merge_node_path(bundled, &existing, true),
            format!("{existing}{sep}/app/runtime/node")
        );
        assert_eq!(
            merge_node_path(bundled, &existing, false),
            format!("/app/runtime/node{sep}{existing}")
        );
        assert_eq!(merge_node_path(bundled, "", true), "/app/runtime/node");
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
struct DetectedSystemProxy {
    http_proxy: Option<String>,
    https_proxy: Option<String>,
    proxy_override: Option<String>,
}

fn normalize_http_proxy_url(raw: &str) -> Option<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.chars().any(char::is_whitespace) {
        return None;
    }
    if let Some((scheme, _)) = trimmed.split_once("://") {
        let lower = scheme.to_ascii_lowercase();
        if lower == "http" || lower == "https" {
            return Some(trimmed.to_string());
        }
        return None;
    }
    Some(format!("http://{trimmed}"))
}

#[cfg(any(test, windows))]
fn parse_windows_proxy_server(raw: &str) -> (Option<String>, Option<String>) {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return (None, None);
    }
    if trimmed.contains('=') {
        let mut http_proxy = None;
        let mut https_proxy = None;
        for part in trimmed.split(';') {
            if let Some((key, value)) = part.trim().split_once('=') {
                match key.trim().to_ascii_lowercase().as_str() {
                    "http" => http_proxy = normalize_http_proxy_url(value),
                    "https" => https_proxy = normalize_http_proxy_url(value),
                    _ => {}
                }
            }
        }
        if https_proxy.is_none() {
            https_proxy = http_proxy.clone();
        }
        return (http_proxy, https_proxy);
    }
    let single = normalize_http_proxy_url(trimmed);
    (single.clone(), single)
}

#[cfg(any(test, windows))]
fn parse_windows_reg_proxy(output: &str) -> Option<DetectedSystemProxy> {
    let mut enabled = false;
    let mut server: Option<String> = None;
    let mut override_val: Option<String> = None;

    for line in output.lines() {
        let trimmed = line.trim();
        if let Some(rest) = trimmed.strip_prefix("ProxyEnable") {
            let last = rest.split_whitespace().last().unwrap_or_default();
            enabled = last == "0x1" || last == "1";
        } else if let Some(rest) = trimmed.strip_prefix("ProxyServer") {
            if let Some((_, val)) = rest.split_once("REG_SZ") {
                let v = val.trim();
                if !v.is_empty() {
                    server = Some(v.to_string());
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("ProxyOverride") {
            if let Some((_, val)) = rest.split_once("REG_SZ") {
                let v = val.trim();
                if !v.is_empty() {
                    override_val = Some(v.to_string());
                }
            }
        }
    }

    if !enabled {
        return None;
    }
    let (http_proxy, https_proxy) = parse_windows_proxy_server(server.as_deref()?);
    if http_proxy.is_none() && https_proxy.is_none() {
        return None;
    }
    Some(DetectedSystemProxy {
        http_proxy,
        https_proxy,
        proxy_override: override_val,
    })
}

#[cfg(any(test, target_os = "macos"))]
fn parse_macos_scutil_proxy(output: &str) -> Option<DetectedSystemProxy> {
    let mut map: HashMap<String, String> = HashMap::new();
    for line in output.lines() {
        if let Some((k, v)) = line.split_once(':') {
            map.insert(k.trim().to_string(), v.trim().to_string());
        }
    }
    let build = |enable_key: &str, host_key: &str, port_key: &str| -> Option<String> {
        if map.get(enable_key).map(String::as_str) != Some("1") {
            return None;
        }
        let host = map.get(host_key)?.trim();
        let port = map.get(port_key)?.trim();
        if host.is_empty() || port.is_empty() || port == "0" {
            return None;
        }
        normalize_http_proxy_url(&format!("{host}:{port}"))
    };
    let http_proxy = build("HTTPEnable", "HTTPProxy", "HTTPPort");
    let https_proxy =
        build("HTTPSEnable", "HTTPSProxy", "HTTPSPort").or_else(|| http_proxy.clone());
    if http_proxy.is_none() && https_proxy.is_none() {
        return None;
    }
    Some(DetectedSystemProxy {
        http_proxy,
        https_proxy,
        proxy_override: None,
    })
}

fn merge_no_proxy(existing: Option<&str>, extra_override: Option<&str>) -> String {
    let mut entries: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut push = |raw: &str| {
        let item = raw.trim();
        if item.is_empty() || item.eq_ignore_ascii_case("<local>") {
            return;
        }
        let normalized = if let Some(suffix) = item.strip_prefix("*.") {
            format!(".{suffix}")
        } else if item.contains('*') {
            return;
        } else {
            item.to_string()
        };
        let key = normalized.to_ascii_lowercase();
        if seen.insert(key) {
            entries.push(normalized);
        }
    };

    for base in ["127.0.0.1", "localhost", "::1"] {
        push(base);
    }
    if let Some(ex) = existing {
        for part in ex.split(|c| c == ',' || c == ';') {
            push(part);
        }
    }
    if let Some(ov) = extra_override {
        for part in ov.split(|c| c == ';' || c == ',') {
            push(part);
        }
    }
    entries.join(",")
}

fn detect_system_proxy() -> Option<DetectedSystemProxy> {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        let reg = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
            .join(r"System32\reg.exe");
        let output = std::process::Command::new(reg)
            .args([
                "query",
                r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            ])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        return parse_windows_reg_proxy(&text);
    }
    #[cfg(target_os = "macos")]
    {
        let output = std::process::Command::new("/usr/sbin/scutil")
            .arg("--proxy")
            .output()
            .ok()?;
        if !output.status.success() {
            return None;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        return parse_macos_scutil_proxy(&text);
    }
    #[cfg(all(not(windows), not(target_os = "macos")))]
    {
        None
    }
}

fn has_env_http_proxy() -> bool {
    ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"]
        .iter()
        .any(|k| {
            std::env::var(k)
                .map(|v| !v.trim().is_empty())
                .unwrap_or(false)
        })
}

fn apply_proxy_env(cmd: &mut Command) {
    if std::env::var_os("NODE_USE_ENV_PROXY").is_none() {
        cmd.env("NODE_USE_ENV_PROXY", "1");
    }
    let mut proxy_override: Option<String> = None;
    if !has_env_http_proxy() {
        if let Some(sys) = detect_system_proxy() {
            if let Some(http_p) = sys.http_proxy {
                cmd.env("HTTP_PROXY", &http_p);
                cmd.env("http_proxy", &http_p);
            }
            if let Some(https_p) = sys.https_proxy {
                cmd.env("HTTPS_PROXY", &https_p);
                cmd.env("https_proxy", &https_p);
            }
            proxy_override = sys.proxy_override;
        }
    }
    let existing_no_proxy = std::env::var("NO_PROXY")
        .ok()
        .filter(|v| !v.trim().is_empty())
        .or_else(|| {
            std::env::var("no_proxy")
                .ok()
                .filter(|v| !v.trim().is_empty())
        });
    let merged_no_proxy = merge_no_proxy(existing_no_proxy.as_deref(), proxy_override.as_deref());
    cmd.env("NO_PROXY", &merged_no_proxy);
    cmd.env("no_proxy", &merged_no_proxy);
}

fn is_executable(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn node_binary_name() -> &'static str {
    if cfg!(windows) {
        "node.exe"
    } else {
        "node"
    }
}

fn parse_node_version(raw: &str) -> Option<(u32, u32, u32)> {
    let trimmed = raw.trim().trim_start_matches('v');
    let core = trimmed.split(['-', '+', ' ', '\r', '\n']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u32>().ok()?;
    let minor = parts.next()?.parse::<u32>().ok()?;
    let patch = parts.next()?.parse::<u32>().ok()?;
    Some((major, minor, patch))
}

fn is_supported_node_version(major: u32, minor: u32, patch: u32) -> bool {
    (major == 22 && (minor > 22 || (minor == 22 && patch >= 2)))
        || (major == 24 && minor >= 15)
        || major >= 26
}

fn probe_node_version(path: &Path) -> Option<(u32, u32, u32)> {
    let mut cmd = std::process::Command::new(path);
    cmd.arg("-v")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    let output = cmd.output().ok()?;
    if !output.status.success() {
        return None;
    }
    let text = String::from_utf8_lossy(&output.stdout);
    parse_node_version(&text)
}

fn merge_node_path(parent: &Path, existing: &str, is_bundled: bool) -> String {
    let sep = if cfg!(windows) { ";" } else { ":" };
    let dir = parent.display().to_string();
    if existing.is_empty() {
        return dir;
    }
    if is_bundled {
        format!("{existing}{sep}{dir}")
    } else {
        format!("{dir}{sep}{existing}")
    }
}

fn resolve_bundled_node_in_dir(runtime_dir: &Path) -> Option<PathBuf> {
    let candidate = runtime_dir.join("node").join(node_binary_name());
    is_executable(&candidate).then_some(candidate)
}

fn resolve_bundled_node(bridge_dir: Option<&Path>) -> Option<PathBuf> {
    if let Some(dir) = bridge_dir {
        if let Some(found) = resolve_bundled_node_in_dir(dir) {
            return Some(found);
        }
    }

    #[cfg(not(debug_assertions))]
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..6 {
            let Some(dir) = cur else { break };
            for rel in ["Resources/runtime", "runtime"] {
                if let Some(found) = resolve_bundled_node_in_dir(&dir.join(rel)) {
                    return Some(found);
                }
            }
            cur = dir.parent();
        }
    }

    None
}

#[cfg(any(test, windows))]
fn parse_windows_reg_path(output: &str) -> Vec<PathBuf> {
    for line in output.lines() {
        let trimmed = line.trim();
        if trimmed.len() >= 4 && trimmed[..4].eq_ignore_ascii_case("path") {
            for marker in ["REG_EXPAND_SZ", "REG_SZ"] {
                if let Some((_, val)) = trimmed.split_once(marker) {
                    return val
                        .trim()
                        .split(';')
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .map(PathBuf::from)
                        .collect();
                }
            }
        }
    }
    Vec::new()
}

#[cfg(any(test, windows))]
fn expand_windows_env_vars_with(raw: &str, lookup: impl Fn(&str) -> Option<String>) -> String {
    let mut out = String::with_capacity(raw.len());
    let mut rest = raw;
    while let Some(start) = rest.find('%') {
        out.push_str(&rest[..start]);
        let after = &rest[start + 1..];
        if let Some(end) = after.find('%') {
            let name = &after[..end];
            if !name.is_empty() {
                if let Some(val) = lookup(name) {
                    out.push_str(&val);
                    rest = &after[end + 1..];
                    continue;
                }
            }
            out.push('%');
            out.push_str(name);
            out.push('%');
            rest = &after[end + 1..];
        } else {
            out.push('%');
            rest = after;
        }
    }
    out.push_str(rest);
    out
}

#[cfg(windows)]
fn read_windows_registry_path_dirs() -> Vec<PathBuf> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    let reg = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join(r"System32\reg.exe");
    let mut dirs = Vec::new();
    for key in [
        r"HKCU\Environment",
        r"HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Environment",
    ] {
        let Ok(output) = std::process::Command::new(&reg)
            .args(["query", key, "/v", "Path"])
            .creation_flags(CREATE_NO_WINDOW)
            .output()
        else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let text = String::from_utf8_lossy(&output.stdout);
        for raw_dir in parse_windows_reg_path(&text) {
            let expanded = expand_windows_env_vars_with(&raw_dir.to_string_lossy(), |name| {
                std::env::var(name).ok()
            });
            if !expanded.trim().is_empty() {
                dirs.push(PathBuf::from(expanded));
            }
        }
    }
    dirs
}

fn collect_system_node_candidates() -> Vec<PathBuf> {
    let bin_name = node_binary_name();
    let home = std::env::var("HOME")
        .or_else(|_| std::env::var("USERPROFILE"))
        .ok()
        .map(PathBuf::from);
    let mut candidates: Vec<PathBuf> = Vec::new();

    if let Some(ref h) = home {
        candidates.push(h.join(".local/bin").join(bin_name));
        candidates.push(h.join(".volta/bin").join(bin_name));
        candidates.push(h.join(".asdf/shims").join(bin_name));
        candidates.push(h.join(".local/share/mise/shims").join(bin_name));
        #[cfg(not(windows))]
        {
            candidates.push(h.join(".fnm/aliases/default/bin").join(bin_name));
            candidates.push(h.join(".local/share/fnm/aliases/default/bin").join(bin_name));
            candidates.push(
                h.join("Library/Application Support/fnm/aliases/default/bin")
                    .join(bin_name),
            );
            // Scan nvm installations sorted by descending semver so newer Node wins.
            if let Ok(entries) = std::fs::read_dir(h.join(".nvm/versions/node")) {
                let mut nvm_bins: Vec<((u32, u32, u32), PathBuf)> = entries
                    .flatten()
                    .filter_map(|e| {
                        let ver = parse_node_version(&e.file_name().to_string_lossy())?;
                        Some((ver, e.path().join("bin").join(bin_name)))
                    })
                    .collect();
                nvm_bins.sort_by(|a, b| b.0.cmp(&a.0));
                candidates.extend(nvm_bins.into_iter().map(|(_, p)| p));
            }
        }
    }

    #[cfg(windows)]
    {
        if let Ok(pf) = std::env::var("ProgramFiles") {
            candidates.push(PathBuf::from(pf).join("nodejs").join(bin_name));
        }
        if let Ok(lad) = std::env::var("LOCALAPPDATA") {
            let lad_path = PathBuf::from(&lad);
            candidates.push(lad_path.join("Programs/nodejs").join(bin_name));
            candidates.push(lad_path.join("mise/shims").join(bin_name));
            if let Ok(entries) = std::fs::read_dir(lad_path.join("fnm_multishells")) {
                for entry in entries.flatten() {
                    candidates.push(entry.path().join(bin_name));
                }
            }
        }
        if let Ok(appdata) = std::env::var("APPDATA") {
            candidates.push(PathBuf::from(appdata).join("fnm/aliases/default").join(bin_name));
        }
        if let Ok(nvm) = std::env::var("NVM_SYMLINK") {
            candidates.push(PathBuf::from(nvm).join(bin_name));
        }
        if let Some(ref h) = home {
            candidates.push(h.join("scoop/shims").join(bin_name));
        }
        candidates.push(PathBuf::from(r"C:\nvm4w\nodejs\node.exe"));
        candidates.push(PathBuf::from(r"C:\Program Files\nodejs\node.exe"));
    }

    // Scan current PATH entries
    if let Ok(path_var) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_var) {
            candidates.push(dir.join(bin_name));
        }
    }

    // On Windows, also consult the live registry PATH so newly installed Node is found on Retry.
    #[cfg(windows)]
    for dir in read_windows_registry_path_dirs() {
        candidates.push(dir.join(bin_name));
    }

    #[cfg(not(windows))]
    {
        candidates.push(PathBuf::from("/opt/homebrew/bin/node"));
        candidates.push(PathBuf::from("/usr/local/bin/node"));
        candidates.push(PathBuf::from("/usr/bin/node"));
    }

    let mut seen = std::collections::HashSet::new();
    candidates.retain(|p| seen.insert(p.clone()));
    candidates
}

fn resolve_node_binary_with_override(
    bridge_dir: Option<&Path>,
    override_bin: Option<&Path>,
) -> Result<PathBuf, String> {
    if let Some(p) = override_bin {
        if is_executable(p) {
            return Ok(p.to_path_buf());
        }
    }

    // Packaged desktop builds ship a verified standalone Node.js runtime under runtime/node/.
    if let Some(bundled) = resolve_bundled_node(bridge_dir) {
        return Ok(bundled);
    }

    let mut unsupported_found: Option<(u32, u32, u32)> = None;
    for candidate in collect_system_node_candidates() {
        if !is_executable(&candidate) {
            continue;
        }
        if let Some((major, minor, patch)) = probe_node_version(&candidate) {
            if is_supported_node_version(major, minor, patch) {
                return Ok(candidate);
            }
            if unsupported_found.is_none() {
                unsupported_found = Some((major, minor, patch));
            }
        }
    }

    if let Some((major, minor, patch)) = unsupported_found {
        return Err(format!(
            "检测到 Node.js v{major}.{minor}.{patch}，版本过低（需要 >=22.22.2 / >=24.15.0），请重新安装最新版 hsocial 或升级 Node.js"
        ));
    }
    Err("未找到可用的 Node.js (>=22/24) 运行时，请重新安装最新版 hsocial，或手动安装 Node.js 24 LTS 后点击重新连接".into())
}

fn resolve_node_binary(bridge_dir: Option<&Path>) -> Result<PathBuf, String> {
    let env_bin = std::env::var("HSOCIAL_NODE_BIN")
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from);
    resolve_node_binary_with_override(bridge_dir, env_bin.as_deref())
}

fn resolve_bridge_script() -> Option<PathBuf> {
    #[cfg(debug_assertions)]
    if let Ok(env_path) = std::env::var("HSOCIAL_BRIDGE_PATH") {
        let p = PathBuf::from(env_path);
        if p.is_file() {
            return Some(p);
        }
    }

    // Tauri copies bundled resources into target/debug even during development.
    // A stale bridge there can otherwise silently mask new workspace RPCs.
    #[cfg(debug_assertions)]
    if let Some(desktop_dir) = Path::new(env!("CARGO_MANIFEST_DIR")).parent() {
        let dev_bridge = desktop_dir.join("bridge/server.mjs");
        if dev_bridge.is_file() {
            return Some(dev_bridge);
        }
    }

    // Release builds resolve the packaged runtime only.
    if let Ok(exe) = std::env::current_exe() {
        let mut cur = exe.parent();
        for _ in 0..6 {
            let Some(dir) = cur else { break };
            for rel in [
                "Resources/runtime/bridge.js",
                "runtime/bridge.js",
                "Resources/bridge/server.mjs",
            ] {
                let candidate = dir.join(rel);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
            cur = dir.parent();
        }
    }

    None
}
