use serde_json::{json, Value};
use std::sync::{
    atomic::{AtomicU64, Ordering},
    Arc, Mutex as StdMutex,
};
use std::time::Duration;
use std::{collections::HashMap, process::Stdio};
use tauri::{ipc::Channel, path::BaseDirectory, AppHandle, Emitter, Manager, State};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, Mutex};
use tokio::time::{sleep_until, timeout, Instant};

#[derive(Default)]
pub struct InventoryService {
    worker: Mutex<Option<Worker>>,
    // Form and shortcut requests never wait for the inventory cycle lock.
    live: StdMutex<Option<mpsc::WeakSender<Request>>>,
    next_lookup: AtomicU64,
    pending: StdMutex<PendingRefresh>,
    pub archives: ConfirmedArchives,
    group: Arc<StdMutex<ProcessGroup>>,
}

#[derive(Default)]
struct PendingRefresh {
    generation: u64,
    refresh: Refresh,
}

#[derive(Default)]
struct Refresh {
    mobile: bool,
    focus: bool,
    fresh: bool,
    away_ms: Option<u64>,
}

#[derive(Default)]
pub struct ConfirmedArchives(StdMutex<HashMap<String, Instant>>);

impl ConfirmedArchives {
    pub fn record(&self, provider: &str, id: String) {
        self.0
            .lock()
            .unwrap()
            .insert(format!("{provider}:{id}"), Instant::now());
    }

    pub fn ids(&self) -> Vec<String> {
        self.0.lock().unwrap().keys().cloned().collect()
    }

    fn reconcile(&self, provider: &str, column: &mut Value, started: Instant) {
        let live = column["error"].is_null() && column["archiveUnknown"] != true;
        let Some(rows) = column.get_mut("sessions").and_then(Value::as_array_mut) else {
            return;
        };
        let mut archived = self.0.lock().unwrap();
        if archived.is_empty() {
            return;
        }
        rows.retain(|row| {
            let Some(id) = row["id"].as_str() else {
                return true;
            };
            let key = format!("{provider}:{id}");
            let Some(confirmed) = archived.get(&key) else {
                return true;
            };
            if live && *confirmed < started {
                archived.remove(&key);
                return true;
            }
            false
        });
    }
}

#[derive(Default)]
struct ProcessGroup {
    pid: Option<u32>,
    exiting: bool,
}

impl ProcessGroup {
    fn stop(&mut self) {
        #[cfg(unix)]
        if let Some(pid) = self.pid.take() {
            // The private account server and pending git commands share this group.
            unsafe {
                libc::kill(-(pid as i32), libc::SIGKILL);
            }
        }
    }
}

struct Request {
    data: Value,
    replies: Option<mpsc::UnboundedSender<Value>>,
}

struct Lookup {
    id: u64,
    input: mpsc::Sender<Request>,
}

impl Drop for Lookup {
    fn drop(&mut self) {
        if self.id != 0 {
            let _ = self.input.try_send(Request {
                data: json!({ "cancel": self.id }),
                replies: None,
            });
        }
    }
}

// There is exactly one inventory cycle in flight. Route independent shortcut
// and form replies by lookup id, and deliver DB changes even between cycles.
async fn dispatch(
    mut stdin: ChildStdin,
    stdout: ChildStdout,
    mut requests: mpsc::Receiver<Request>,
    columns: mpsc::UnboundedSender<Value>,
    app: Option<AppHandle>,
) -> std::io::Result<()> {
    let mut lines = BufReader::new(stdout).lines();
    let mut lookups = HashMap::new();
    loop {
        tokio::select! {
            request = requests.recv() => {
                let Some(request) = request else { return Ok(()) };
                if let Some(tx) = request.replies {
                    lookups.insert(request.data["lookup"].as_u64().unwrap(), tx);
                } else if let Some(id) = request.data["cancel"].as_u64() {
                    lookups.remove(&id);
                }
                stdin.write_all(format!("{}\n", request.data).as_bytes()).await?;
            }
            line = lines.next_line() => {
                let Some(line) = line? else { return Ok(()) };
                let row: Value = serde_json::from_str(&line)?;
                if let Some(id) = row["lookup"].as_u64() {
                    let done = row.get("progress").is_none();
                    if let Some(tx) = lookups.get(&id) {
                        if tx.send(row).is_err() || done { lookups.remove(&id); }
                    }
                } else if let Some(change) = row.get("change") {
                    if let Some(app) = &app {
                        let _ = app.emit("baton-structure", change);
                    }
                } else if columns.send(row).is_err() {
                    return Ok(());
                }
            }
        }
    }
}

impl InventoryService {
    fn ensure_worker(
        &self,
        app: &AppHandle,
        slot: &mut Option<Worker>,
        prepare: Option<&str>,
    ) -> Result<(), String> {
        if slot.is_none() {
            let worker = Worker::start(app, self.group.clone(), prepare)?;
            tauri::async_runtime::spawn(release_when_idle(app.clone(), worker.child.id()));
            *self.live.lock().unwrap() = worker.input.as_ref().map(mpsc::Sender::downgrade);
            *slot = Some(worker);
        }
        Ok(())
    }

    // After an idle shutdown, overlap startup with AX capture. Never queue a
    // shortcut behind an inventory refresh or a registry change.
    pub fn prepare_shortcut(&self, app: &AppHandle, provider: &str) -> bool {
        if self
            .live
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|tx| tx.upgrade())
            .is_some_and(|tx| !tx.is_closed())
        {
            return true;
        }
        let Ok(mut slot) = self.worker.try_lock() else {
            return false;
        };
        self.ensure_worker(app, &mut slot, Some(provider)).is_ok()
    }

    pub async fn lookup(
        &self,
        mut data: Value,
        mut progress: impl FnMut(Value),
    ) -> Option<Result<Value, String>> {
        let input = self.live.lock().unwrap().as_ref()?.upgrade()?;
        let id = self.next_lookup.fetch_add(1, Ordering::Relaxed) + 1;
        let (tx, mut replies) = mpsc::unbounded_channel();
        data["lookup"] = json!(id);
        input
            .try_send(Request {
                data,
                replies: Some(tx),
            })
            .ok()?;
        let mut lookup = Lookup { id, input };
        let mut started = false;
        // A canceled preview can still own an adapter channel. Bound the
        // queueing cost before falling back to an independent process.
        let mut limit = Duration::from_millis(250);
        while let Ok(Some(mut row)) = timeout(limit, replies.recv()).await {
            if let Some(update) = row.get_mut("progress") {
                progress(update.take());
                started = true;
                limit = Duration::from_secs(15);
            } else {
                lookup.id = 0;
                return Some(match row["error"].as_str() {
                    Some(message) => Err(message.to_owned()),
                    None => Ok(row["result"].take()),
                });
            }
        }
        // Replaying a completed primary could rehydrate an edited form.
        started.then(|| Err("転送情報の追加取得が中断されました。".into()))
    }

    fn queue(&self, focus: bool, fresh: bool, away_ms: Option<u64>) -> u64 {
        let mut pending = self.pending.lock().unwrap();
        pending.generation += 1;
        pending.refresh.fresh |= fresh;
        if focus {
            pending.refresh.focus = true;
            pending.refresh.away_ms = pending.refresh.away_ms.max(away_ms);
        }
        pending.generation
    }

    fn take_refresh(&self, id: u64) -> Result<(Refresh, Instant), String> {
        let mut pending = self.pending.lock().unwrap();
        if pending.generation != id {
            return Err("一覧取得は新しい要求に統合されました".into());
        }
        Ok((std::mem::take(&mut pending.refresh), Instant::now()))
    }

    pub fn record_archive(&self, provider: &str, id: String) {
        let mut pending = self.pending.lock().unwrap();
        self.archives.record(provider, id);
        pending.refresh.fresh = true;
    }

    pub async fn restart(&self) -> tokio::sync::MutexGuard<'_, Option<Worker>> {
        self.queue(false, true, None);
        // Let the bounded read finish so Python reaps standalone adapter
        // process groups before the inventory worker itself is dropped.
        let mut slot = self.worker.lock().await;
        self.live.lock().unwrap().take();
        slot.take();
        slot
    }

    pub fn shutdown(&self) {
        let mut group = self.group.lock().unwrap();
        group.exiting = true;
        group.stop();
    }
}

const IDLE: Duration = Duration::from_secs(60);

pub(crate) struct Worker {
    group: Arc<StdMutex<ProcessGroup>>,
    child: Child,
    input: Option<mpsc::Sender<Request>>,
    columns: mpsc::UnboundedReceiver<Value>,
    last_used: Instant,
}

impl Drop for Worker {
    fn drop(&mut self) {
        let mut group = self.group.lock().unwrap();
        if self.child.id().is_some() {
            group.stop();
        } else {
            group.pid = None;
        }
    }
}

impl Worker {
    fn start(
        app: &AppHandle,
        group: Arc<StdMutex<ProcessGroup>>,
        prepare: Option<&str>,
    ) -> Result<Self, String> {
        let script = app
            .path()
            .resolve("backend/session_inventory.py", BaseDirectory::Resource)
            .map_err(|e| e.to_string())?;
        let mut command = super::backend_command();
        command.arg(script).args(["--worker", "--baton", "--live"]);
        if let Some(provider) = prepare {
            command.arg("--prepare").arg(provider);
        }
        Self::connect(command, group, Some(app.clone()))
    }

    #[cfg(test)]
    fn spawn(command: Command, group: Arc<StdMutex<ProcessGroup>>) -> Result<Self, String> {
        Self::connect(command, group, None)
    }

    fn connect(
        mut command: Command,
        group: Arc<StdMutex<ProcessGroup>>,
        app: Option<AppHandle>,
    ) -> Result<Self, String> {
        #[cfg(unix)]
        command.process_group(0);
        let mut registered = group.lock().unwrap();
        if registered.exiting {
            return Err("アプリを終了しています".into());
        }
        let mut child = command
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .map_err(|e| e.to_string())?;
        registered.pid = child.id();
        drop(registered);
        let (input, rx) = mpsc::channel(16);
        let (tx, columns) = mpsc::unbounded_channel();
        tokio::spawn(dispatch(
            child.stdin.take().unwrap(),
            child.stdout.take().unwrap(),
            rx,
            tx,
            app,
        ));
        Ok(Self {
            group,
            child,
            input: Some(input),
            columns,
            last_used: Instant::now(),
        })
    }

    async fn read(
        &mut self,
        id: u64,
        refresh: Refresh,
        started: Instant,
        column: Channel<Value>,
        archives: &ConfirmedArchives,
    ) -> Result<Value, String> {
        let mut data = json!({
            "id": id, "focus": refresh.focus, "fresh": refresh.fresh, "awayMs": refresh.away_ms
        });
        if refresh.mobile {
            data["mobile"] = Value::Bool(true);
        }
        self.input
            .as_ref()
            .unwrap()
            .send(Request {
                data,
                replies: None,
            })
            .await
            .map_err(|e| e.to_string())?;
        while let Some(mut value) = self.columns.recv().await {
            if value["id"].as_u64() != Some(id) {
                return Err("一覧の取得世代が一致しません".into());
            }
            if value.get("provider").is_some() || value.get("baton").is_some() {
                if let Some(name) = value["provider"].as_str().map(str::to_owned) {
                    archives.reconcile(&name, &mut value["data"], started);
                }
                column.send(value).map_err(|e| e.to_string())?;
            } else if let Some(columns) = value["snapshot"].as_object_mut() {
                for (provider, column) in columns {
                    archives.reconcile(provider, column, started);
                }
                return Ok(value["snapshot"].take());
            } else {
                return Err("一覧の応答形式が不正です".into());
            }
        }
        Err("一覧取得ワーカーが終了しました".into())
    }
}

async fn release_when_idle(app: AppHandle, pid: Option<u32>) {
    let mut deadline = Instant::now() + IDLE;
    loop {
        sleep_until(deadline).await;
        let state = app.state::<InventoryService>();
        let mut slot = state.worker.lock().await;
        let Some(worker) = slot.as_ref() else { return };
        if worker.child.id() != pid {
            return;
        }
        deadline = worker.last_used + IDLE;
        if Instant::now() >= deadline {
            {
                let mut live = state.live.lock().unwrap();
                if worker
                    .input
                    .as_ref()
                    .is_some_and(|input| input.strong_count() > 1)
                {
                    deadline = Instant::now() + IDLE;
                    continue;
                }
                live.take();
            }
            if let Some(mut worker) = slot.take() {
                drop(worker.input.take());
                // EOF lets Python close the account RPC gracefully. Drop kills a stuck group.
                let _ = timeout(Duration::from_secs(2), worker.child.wait()).await;
            }
            return;
        }
    }
}

#[tauri::command]
pub async fn session_inventory(
    app: AppHandle,
    state: State<'_, InventoryService>,
    on_column: Channel<Value>,
    focus: Option<bool>,
    fresh: Option<bool>,
    away_ms: Option<u64>,
) -> Result<Value, String> {
    let id = state.queue(focus.unwrap_or(false), fresh.unwrap_or(false), away_ms);
    let mut slot = state.worker.lock().await;
    let (refresh, started) = state.take_refresh(id)?;
    read_snapshot(&app, &state, &mut slot, id, refresh, started, on_column).await
}

pub async fn mobile_snapshot(app: &AppHandle) -> Result<Value, String> {
    let state = app.state::<InventoryService>();
    let mut slot = state.worker.lock().await;
    let refresh = Refresh {
        mobile: true,
        fresh: true,
        ..Default::default()
    };
    read_snapshot(
        app,
        &state,
        &mut slot,
        0,
        refresh,
        Instant::now(),
        Channel::new(|_| Ok(())),
    )
    .await
}

async fn read_snapshot(
    app: &AppHandle,
    state: &InventoryService,
    slot: &mut Option<Worker>,
    id: u64,
    refresh: Refresh,
    started: Instant,
    on_column: Channel<Value>,
) -> Result<Value, String> {
    state.ensure_worker(app, slot, None)?;
    let worker = slot.as_mut().unwrap();
    let result = timeout(
        Duration::from_secs(20),
        worker.read(id, refresh, started, on_column, &state.archives),
    )
    .await
    .unwrap_or_else(|_| Err("一覧の取得がタイムアウトしました（20秒）。".into()));
    if result.is_ok() {
        worker.last_used = Instant::now()
    } else {
        state.live.lock().unwrap().take();
        slot.take();
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn shutdown_stops_an_in_flight_worker_and_prevents_restart() {
        tauri::async_runtime::block_on(async {
            let service = InventoryService::default();
            let mut command = Command::new(super::super::PYTHON);
            command.args(["-c", "import time; time.sleep(30)"]);
            let mut slot = service.worker.lock().await;
            *slot = Some(Worker::spawn(command, service.group.clone()).unwrap());
            service.shutdown();
            let status = timeout(Duration::from_secs(3), slot.as_mut().unwrap().child.wait())
                .await
                .unwrap()
                .unwrap();
            assert!(!status.success());
            assert!(
                Worker::spawn(Command::new(super::super::PYTHON), service.group.clone()).is_err()
            );
        });
    }

    #[test]
    fn a_live_worker_completes_each_snapshot_and_rejects_a_stale_response() {
        tauri::async_runtime::block_on(async {
            let mut command = Command::new(super::super::PYTHON);
            command.args([
                "-u",
                "-c",
                r#"
import json, sys
for line in sys.stdin:
    req = json.loads(line)
    n = req["id"]
    print(json.dumps({"id": n, "provider": "Claude", "data": {"sessions": []}}))
    print(json.dumps({"id": n if n < 3 else 1, "snapshot": {"sequence": n}}))
"#,
            ]);
            let mut worker = Worker::spawn(command, Default::default()).unwrap();
            for n in 1..=3 {
                let (send, receive) = std::sync::mpsc::channel();
                let column = Channel::new(move |_| {
                    send.send(()).unwrap();
                    Ok(())
                });
                let result = timeout(
                    Duration::from_secs(3),
                    worker.read(
                        n,
                        Refresh::default(),
                        Instant::now(),
                        column,
                        &ConfirmedArchives::default(),
                    ),
                )
                .await
                .unwrap();
                receive.try_recv().unwrap();
                if n < 3 {
                    assert_eq!(result.unwrap()["sequence"], n);
                } else {
                    assert!(result.is_err());
                }
            }
        });
    }

    #[test]
    fn a_form_can_finish_during_a_slow_inventory_without_crossing_canceled_replies() {
        tauri::async_runtime::block_on(async {
            let service = InventoryService::default();
            let mut command = Command::new(super::super::PYTHON);
            command.args([
                "-u",
                "-c",
                r#"
import json, sys
read = lambda: json.loads(sys.stdin.readline())
cycle = read()
first = read()
print(json.dumps({"lookup": first["lookup"], "progress": "editable"}))
while True:
    request = read()
    if "lookup" in request: break
print(json.dumps({"lookup": first["lookup"], "result": "obsolete"}))
print(json.dumps({"lookup": request["lookup"], "result": "current"}))
print(json.dumps({"id": cycle["id"], "snapshot": {"ready": True}}))
"#,
            ]);
            let mut worker = Worker::spawn(command, service.group.clone()).unwrap();
            *service.live.lock().unwrap() = worker.input.as_ref().map(mpsc::Sender::downgrade);
            let columns = Channel::new(|_| Ok(()));
            let cycle = worker.read(
                1,
                Refresh::default(),
                Instant::now(),
                columns,
                &service.archives,
            );
            let open = async {
                let (tx, mut rx) = mpsc::unbounded_channel();
                {
                    let first = service.lookup(json!({"operation": "form"}), |value| {
                        let _ = tx.send(value);
                    });
                    tokio::select! {
                        _ = first => panic!("canceled form completed early"),
                        note = rx.recv() => assert_eq!(note.unwrap(), "editable"),
                    }
                }
                service
                    .lookup(json!({"operation": "form"}), |_| {})
                    .await
                    .unwrap()
                    .unwrap()
            };
            let (board, current) = timeout(Duration::from_secs(5), async {
                tokio::join!(biased; cycle, open)
            })
            .await
            .unwrap();
            assert_eq!(current, "current");
            assert_eq!(board.unwrap()["ready"], true);
        });
    }

    #[test]
    fn a_stalled_worker_allows_shortcut_fallback_and_discards_its_late_reply() {
        tauri::async_runtime::block_on(async {
            let service = InventoryService::default();
            let mut command = Command::new(super::super::PYTHON);
            command.args([
                "-u",
                "-c",
                r#"
import json, sys
for request in map(json.loads, sys.stdin):
    if "cancel" in request:
        print(json.dumps({"lookup": request["cancel"], "result": "obsolete"}))
    elif request["operation"] == "form":
        print(json.dumps({"lookup": request["lookup"], "result": "current"}))
"#,
            ]);
            let worker = Worker::spawn(command, service.group.clone()).unwrap();
            *service.live.lock().unwrap() = worker.input.as_ref().map(mpsc::Sender::downgrade);
            let lookup = service.lookup(json!({"operation": "focus"}), |_| {});
            assert!(timeout(Duration::from_secs(2), lookup)
                .await
                .unwrap()
                .is_none());
            let next = service.lookup(json!({"operation": "form"}), |_| {}).await;
            assert_eq!(next.unwrap().unwrap(), "current");
        });
    }

    #[test]
    fn worker_receives_archive_invalidation_and_longest_absence_after_coalescing() {
        tauri::async_runtime::block_on(async {
            let service = InventoryService::default();
            let mut command = Command::new(super::super::PYTHON);
            command.args([
                "-u",
                "-c",
                r#"
import json, sys
for request in map(json.loads, sys.stdin):
    print(json.dumps({"id": request["id"], "snapshot": request}))
"#,
            ]);
            let mut worker = Worker::spawn(command, service.group.clone()).unwrap();
            service.record_archive("Example", "chat".into());
            let first = service.queue(true, false, Some(35000));
            let latest = service.queue(true, false, Some(3000));
            assert!(service.take_refresh(first).is_err());
            let (refresh, started) = service.take_refresh(latest).unwrap();
            let result = worker
                .read(
                    latest,
                    refresh,
                    started,
                    Channel::new(|_| Ok(())),
                    &service.archives,
                )
                .await
                .unwrap();
            assert_eq!(
                result,
                json!({"id":latest, "focus":true, "fresh":true, "awayMs":35000})
            );
        });
    }

    #[test]
    fn disk_fallback_cannot_restore_an_archived_chat_to_the_board() {
        tauri::async_runtime::block_on(async {
            let mut command = Command::new(super::super::PYTHON);
            command.args([
                "-u",
                "-c",
                r#"
import json, sys
for line in sys.stdin:
    request = json.loads(line)
    column = {"sessions": [{"id": "chat"}], "archiveUnknown": request["id"] == 2}
    if request["id"] == 1:
        print(json.dumps({"id": 1, "provider": "Claude", "data": {"sessions": []}}))
    print(json.dumps({"id": request["id"], "snapshot": {"Antigravity": column}}))
"#,
            ]);
            let mut worker = Worker::spawn(command, Default::default()).unwrap();
            let archives = Arc::new(ConfirmedArchives::default());
            for (generation, expected) in
                [(1, json!([])), (2, json!([])), (3, json!([{"id": "chat"}]))]
            {
                let pending = archives.clone();
                let column = Channel::new(move |_| {
                    pending.record("Antigravity", "chat".into());
                    Ok(())
                });
                let response = timeout(
                    Duration::from_secs(3),
                    worker.read(
                        generation,
                        Refresh::default(),
                        Instant::now(),
                        column,
                        &archives,
                    ),
                )
                .await
                .unwrap()
                .unwrap();
                assert_eq!(response["Antigravity"]["sessions"], expected);
            }
        });
    }
}
