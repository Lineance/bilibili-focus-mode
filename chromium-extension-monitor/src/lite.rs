//! Transient remind-only guard (`watchdogMode: "lite"`).
//!
//! The native host spawns this binary when the extension connects; the guard
//! associates the browser through the pipe client's ancestor chain (same rule
//! as the standard daemon), holds a process handle after the first handshake,
//! and exits as soon as the next wake observes that handle signaling. Losing
//! the heartbeat shows one Windows notification per incident; with `closeOnLoss`
//! the browser is then closed after a grace period to force the extension back
//! on. A failed close (denied by security software, for example) is retried
//! instead of giving up, so the guard never dies silently mid-incident.
//!
//! There is no discovery loop, no event log, no fsync and no polling: every
//! wakeup is driven by a heartbeat, a pipe request, a deadline or the browser
//! handle, so the process sleeps between extension heartbeats and disappears
//! entirely once the browser closes.

use crate::{
    config::{Config, WatchdogMode, PROTOCOL_VERSION},
    daemon,
    engine::InstanceId,
    notices::{Notice, NoticeKind},
    notifications,
    platform::{self, Handle},
    protocol::{read_frame, write_frame, Message},
    storage,
    windows_runtime::{self, InstanceLock},
};
use serde_json::{json, Value};
use std::{
    fs::{self, File},
    io,
    path::Path,
    ptr::null_mut,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        mpsc,
        mpsc::Sender,
        Arc, Mutex,
    },
    thread,
    time::Duration,
};
use windows_sys::Win32::{
    Foundation::{HANDLE, WAIT_OBJECT_0},
    System::Threading::{
        CreateEventW, CreateWaitableTimerW, GetExitCodeProcess, OpenProcess,
        SetEvent, SetWaitableTimer, WaitForMultipleObjects, PROCESS_QUERY_LIMITED_INFORMATION,
        INFINITE,
    },
};

/// Without a browser association there is nothing to watch; the extension's
/// one-minute recovery alarm reconnects long before this window closes, so a
/// guard nobody ever handshook with cannot leak.
const IDLE_EXIT_MS: u64 = 10 * 60 * 1000;
/// Fallback cadence for browsers whose handle can only be polled (elevated
/// instances deny SYNCHRONIZE); keep the polling cheap and rare.
const POLL_MS: u64 = 2000;
/// How long a session may stay silent before the loss notification fires.
const NOTIFY_GRACE_MS: u64 = 45_000;
/// 提醒后的强制关闭宽限:期间重新启用扩展即取消。
const CLOSE_DELAY_MS: u64 = 30_000;

static SESSION_COUNTER: AtomicU64 = AtomicU64::new(1);

enum Watch {
    /// SYNCHRONIZE handle: the kernel signals exit through WaitForMultipleObjects.
    Signal(Handle),
    /// QUERY-only handle (elevated browser): exit is polled with GetExitCodeProcess.
    Poll(Handle),
}

struct State {
    instance: Option<InstanceId>,
    session: Option<String>,
    last_heartbeat: u64,
    incident: bool,
    close_deadline: Option<u64>,
    close_failed_notified: bool,
    watch: Option<Watch>,
}

impl State {
    fn new() -> Self {
        Self {
            instance: None,
            session: None,
            last_heartbeat: 0,
            incident: false,
            close_deadline: None,
            close_failed_notified: false,
            watch: None,
        }
    }
}

enum Event {
    Hello {
        instance: InstanceId,
        session: String,
        reply: Sender<io::Result<Message>>,
    },
    Heartbeat {
        session: String,
        sequence: u64,
        reply: Sender<io::Result<Message>>,
    },
    Disconnected {
        session: String,
    },
    Failed(String),
}

/// Kernel event shared by value with pipe threads; auto-reset, never closed
/// before every user thread is gone.
///
/// A HANDLE is a process-wide kernel handle, not a dereferenceable pointer, so
/// copying it to another thread of the same process is sound.
#[derive(Clone, Copy)]
struct Wake(HANDLE);
unsafe impl Send for Wake {}

impl Wake {
    fn new() -> io::Result<Self> {
        // SAFETY: null security attributes, auto-reset, unnamed event.
        let handle = unsafe { CreateEventW(null_mut(), 0, 0, null_mut()) };
        if handle.is_null() {
            return Err(io::Error::last_os_error());
        }
        Ok(Self(handle))
    }
    fn signal(&self) {
        unsafe {
            SetEvent(self.0);
        }
    }
}

fn snapshot(state: &State, timeout_ms: u64, now: u64) -> Value {
    let incident = state.incident;
    let connected = state.session.is_some();
    let state_name = if state.instance.is_none() {
        "awaitingExtension"
    } else if incident {
        "gracePeriod"
    } else {
        "monitoring"
    };
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "watchdogRunning": true,
        "watchdogPid": std::process::id(),
        "lite": true,
        "state": state_name,
        "enabled": true,
        "dryRun": false,
        "targetPid": state.instance.as_ref().map(|id| id.pid),
        "extensionConnected": connected,
        "remainingMs": if state.instance.is_some() && !incident {
            Some(state.last_heartbeat.saturating_add(timeout_ms).saturating_sub(now))
        } else {
            None
        },
        "closePending": state.close_deadline.is_some(),
        "reason": if incident { Some("connectionLost") } else { None },
        "armed": true,
        "strictMode": false,
        "verified": state.instance.is_some(),
        "updatedAt": storage::timestamp(),
    })
}

fn watch_browser(id: &InstanceId) -> io::Result<Watch> {
    // SYNCHRONIZE (0x00100000) lets the kernel wake us on exit; elevated
    // browsers deny it, so fall back to a polled QUERY handle.
    let sync = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | 0x00100000, 0, id.pid) };
    if !sync.is_null() {
        return Ok(Watch::Signal(Handle(sync)));
    }
    let query = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, id.pid) };
    if query.is_null() {
        return Err(io::Error::last_os_error());
    }
    Ok(Watch::Poll(Handle(query)))
}

fn watch_exited(watch: &Watch) -> bool {
    match watch {
        Watch::Signal(_) => false, // surfaced through WaitForMultipleObjects
        Watch::Poll(handle) => {
            let mut code = 0u32;
            // SAFETY: valid handle owned by this process. A failed query must
            // not read as an exit (code would stay 0): keep watching and let
            // the next poll retry.
            // 259 = STILL_ACTIVE
            unsafe { GetExitCodeProcess(handle.0, &mut code) != 0 && code != 259 }
        }
    }
}

/// Validate and apply a hello without ever unwinding `run`: every failure is
/// returned to the pipe thread as the handshake reply. The clock is read
/// first so a failure leaves the state completely untouched and the
/// extension's retry hello reruns the whole sequence.
fn accept_hello(
    state: &mut State,
    instance: InstanceId,
    session: &str,
    timeout_ms: u64,
) -> io::Result<Message> {
    let now = windows_runtime::active_time()?;
    if state.instance.as_ref() != Some(&instance) {
        state.watch = Some(watch_browser(&instance)?);
    }
    state.instance = Some(instance);
    state.session = Some(session.to_owned());
    state.last_heartbeat = now;
    state.incident = false;
    state.close_deadline = None;
    state.close_failed_notified = false;
    Ok(Message::new(
        "ready",
        json!({"protocolVersion":PROTOCOL_VERSION,"watchdogReady":true,
               "sessionId":session,
               "monitor":snapshot(state,timeout_ms,now)}),
    ))
}

fn notify_lost(directory: &Path) {
    eprintln!("[LiteGuard] connection lost beyond the grace window; submitting reminder toast");
    let notice = Notice {
        kind: NoticeKind::Lost,
        title: "Bilibili 专注守护".into(),
        body: "专注扩展连接已断开：扩展可能被禁用、卸载或通信超时。重新启用扩展即可恢复提醒。".into(),
    };
    match notifications::show(directory, &notice) {
        Ok(()) => eprintln!("[LiteGuard] reminder toast submitted to Windows"),
        Err(error) => eprintln!("[LiteGuard] notification failed: {error}"),
    }
}

fn notify_close_failed(directory: &Path, error: &io::Error) {
    eprintln!("[LiteGuard] submitting close-failure toast");
    let notice = Notice {
        kind: NoticeKind::Fault,
        title: "Bilibili 专注守护".into(),
        body: format!(
            "强制关闭浏览器被系统拒绝({error})，守护会继续每 30 秒重试。若安装了安全软件，请将守护加入信任或关闭其“浏览器保护”。"
        ),
    };
    if let Err(notify_error) = notifications::show(directory, &notice) {
        eprintln!("[LiteGuard] notification failed: {notify_error}");
    }
}

fn serve(
    mut pipe: File,
    pid: u32,
    config: Arc<Config>,
    status: Arc<Mutex<Value>>,
    stop: Arc<AtomicBool>,
    wake: Wake,
    sender: Sender<Event>,
) -> io::Result<()> {
    let mut session = None;
    let mut sequence = 0u64;
    let result = (|| -> io::Result<()> {
        while let Some(request) = read_frame::<Value>(&mut pipe)? {
            match request["operation"].as_str() {
                Some("status") => {
                    write_frame(
                        &mut pipe,
                        &*status
                            .lock()
                            .map_err(|_| io::Error::other("status lock poisoned"))?,
                    )?;
                }
                Some("show") => {
                    // lite has no window; the manager page keeps its own status.
                    write_frame(&mut pipe, &json!({"shown":false}))?;
                }
                Some("stop") => {
                    // 回复先落到管道再置位:置位后 run 可能立刻退出,顺序反了回复会随进程一起丢
                    let reply = write_frame(&mut pipe, &json!({"stopping":true}));
                    stop.store(true, Ordering::SeqCst);
                    wake.signal();
                    return reply;
                }
                Some("native") => {
                    if request["origin"]
                        .as_str()
                        .unwrap_or("")
                        .trim_end_matches('/')
                        != format!("chrome-extension://{}", config.target.extension_id)
                    {
                        return Err(io::Error::other(
                            "caller origin does not match registration",
                        ));
                    }
                    let message: Message = serde_json::from_value(request["message"].clone())
                        .map_err(io::Error::other)?;
                    if message.kind == "hello"
                        && session.is_none()
                        && message.payload["protocolVersion"] == PROTOCOL_VERSION
                    {
                        let instance = daemon::association(pid, &config)?;
                        session = Some(format!(
                            "{}-{}-{}",
                            std::process::id(),
                            pid,
                            SESSION_COUNTER.fetch_add(1, Ordering::Relaxed)
                        ));
                        let (reply, receiver) = mpsc::channel();
                        sender
                            .send(Event::Hello {
                                instance,
                                session: session.clone().unwrap_or_default(),
                                reply,
                            })
                            .map_err(io::Error::other)?;
                        wake.signal();
                        let response = receiver
                            .recv_timeout(Duration::from_secs(3))
                            .map_err(io::Error::other)??;
                        write_frame(&mut pipe, &response)?;
                    } else if message.kind == "heartbeat" && session.is_some() {
                        let next = message.payload["sequence"]
                            .as_u64()
                            .ok_or_else(|| io::Error::other("invalid heartbeat sequence"))?;
                        if message.payload["sessionId"].as_str() != session.as_deref()
                            || next <= sequence
                        {
                            return Err(io::Error::other("stale or invalid heartbeat"));
                        }
                        sequence = next;
                        let (reply, receiver) = mpsc::channel();
                        sender
                            .send(Event::Heartbeat {
                                session: session.clone().unwrap_or_default(),
                                sequence: next,
                                reply,
                            })
                            .map_err(io::Error::other)?;
                        wake.signal();
                        let response = receiver
                            .recv_timeout(Duration::from_secs(3))
                            .map_err(io::Error::other)??;
                        write_frame(&mut pipe, &response)?;
                    } else if message.kind == "status-request" && session.is_some() {
                        write_frame(
                            &mut pipe,
                            &*status
                                .lock()
                                .map_err(|_| io::Error::other("status lock poisoned"))?,
                        )?;
                    } else {
                        return Err(io::Error::other("invalid message or handshake"));
                    }
                }
                _ => return Err(io::Error::other("unknown local operation")),
            }
        }
        Ok(())
    })();
    if let Some(session) = session {
        let _ = sender.send(Event::Disconnected { session });
        wake.signal();
    }
    result
}

/// Persist `value` only when its content changed; callers serialize the same
/// snapshot every wake, and the comparison keeps idle guards from touching disk.
fn write_status(directory: &Path, value: &Value, previous: &mut String) -> io::Result<()> {
    let text = serde_json::to_string(value)?;
    if &text == previous {
        return Ok(());
    }
    storage::write_json_relaxed(&directory.join("status.json"), value)?;
    *previous = text;
    Ok(())
}

pub fn run(directory: &Path) -> io::Result<()> {
    fs::create_dir_all(directory)?;
    let config = storage::read_config(directory)?;
    if config.watchdog_mode != WatchdogMode::Lite {
        return Err(io::Error::other(
            "lite guard requires \"watchdogMode\": \"lite\" in config.json",
        ));
    }
    let pipe_name = storage::pipe_name(directory);
    let lock = InstanceLock::acquire(&format!(r"Local\{}", pipe_name.replace('\\', "_")))?;
    assert!(lock.is_held());
    // A logon entry would resurrect the standard guard to fight over this pipe;
    // lite is spawned by the host on demand and owns no registry state.
    let _ = crate::install::autostart(directory, false);
    // 首次来自新应用的 toast 可能被 Windows 静默吞掉,显式钉住通知开关
    if let Err(error) = notifications::ensure_toasts_enabled(directory) {
        eprintln!("[LiteGuard] cannot pin toast setting: {error}");
    }

    let stop = Arc::new(AtomicBool::new(false));
    let status = Arc::new(Mutex::new(Value::Null));
    let (sender, receiver) = mpsc::channel::<Event>();
    let wake = Wake::new()?;

    // Toasts are raised on the main thread; the apartment must outlive the loop.
    let _apartment = notifications::Apartment::new()?;

    let timeout_ms = config.timing.heartbeat_timeout_ms.max(NOTIFY_GRACE_MS);
    let started_at = windows_runtime::active_time()?;
    let mut state = State::new();
    let initial = snapshot(&state, timeout_ms, started_at);
    // Publish the first snapshot BEFORE the acceptor thread exists: a racing
    // pre-handshake "status" query then reads real state instead of the null
    // placeholder, and the first disk write lands before any client connects.
    *status
        .lock()
        .map_err(|_| io::Error::other("status lock poisoned"))? = initial.clone();
    let mut written = String::new();
    write_status(directory, &initial, &mut written)?;

    let timer = unsafe { CreateWaitableTimerW(null_mut(), 0, null_mut()) };
    if timer.is_null() {
        return Err(io::Error::last_os_error());
    }
    let timer = Handle(timer);

    // All fallible setup is done; the acceptor is spawned last so an early
    // error above never leaves a live pipe thread behind.
    let accept_config = Arc::new(config.clone());
    let accept_status = status.clone();
    let accept_stop = stop.clone();
    let accept_sender = sender.clone();
    let accept_pipe_name = pipe_name.clone();
    thread::spawn(move || loop {
        match platform::accept_pipe(&accept_pipe_name) {
            Ok((pipe, pid)) => {
                let config = accept_config.clone();
                let status = accept_status.clone();
                let stop = accept_stop.clone();
                let sender = accept_sender.clone();
                thread::spawn(move || {
                    if let Err(error) =
                        serve(pipe, pid, config, status, stop, wake, sender.clone())
                    {
                        let _ = sender.send(Event::Failed(error.to_string()));
                        wake.signal();
                    }
                });
            }
            Err(error) => {
                let _ = accept_sender.send(Event::Failed(format!("pipe server failed: {error}")));
                accept_stop.store(true, Ordering::SeqCst);
                wake.signal();
                break;
            }
        }
        if accept_stop.load(Ordering::SeqCst) {
            break;
        }
    });

    loop {
        let now = windows_runtime::active_time()?;
        let mut deadline = if state.instance.is_some() {
            if state.incident {
                // 失联已提醒:下一个事件就是强制关闭,过期的心跳 deadline 不再参与。
                // 无 closeOnLoss 时没有关闭期限:等重连(事件唤醒)或浏览器退出
                // (SYNCHRONIZE 句柄唤醒),只有轮询型句柄才需要定时自查;u64::MAX 表示无期限。
                state.close_deadline.unwrap_or(u64::MAX)
            } else {
                state.last_heartbeat.saturating_add(timeout_ms)
            }
        } else {
            started_at.saturating_add(IDLE_EXIT_MS)
        };
        if let Some(cd) = state.close_deadline {
            deadline = deadline.min(cd);
        }
        let polling = matches!(state.watch, Some(Watch::Poll(_)));
        if polling {
            deadline = deadline.min(now.saturating_add(POLL_MS));
        }
        // 到期时间已过时 due=0 立即唤醒:取消计时器会让过期排程陷入无限等待。
        // 相对值上限 24h:再大会在内核换算绝对时间时逼近 i64 溢出;现有路径最长 10min
        let due = if deadline > now {
            -((deadline - now).min(24 * 60 * 60 * 1000) as i64) * 10_000
        } else {
            0
        };
        // 计时器排程失败(句柄有效时几乎不可能)退化为 1s 切片等待,
        // 保证心跳超时检测不会静默挂死
        let timer_armed = unsafe { SetWaitableTimer(timer.0, &due, 0, None, null_mut(), 0) };

        // SYNCHRONIZE 句柄进等待集:浏览器退出立即唤醒,不再等下一次心跳或 deadline
        let mut wait: [HANDLE; 3] = [wake.0, timer.0, null_mut()];
        let watch_count = match state.watch.as_ref() {
            Some(Watch::Signal(handle)) => {
                wait[2] = handle.0;
                3
            }
            _ => 2,
        };
        unsafe {
            WaitForMultipleObjects(
                watch_count,
                wait.as_ptr(),
                0,
                if timer_armed != 0 { INFINITE } else { 1000 },
            )
        };

        while let Ok(event) = receiver.try_recv() {
            match event {
                Event::Hello {
                    instance,
                    session,
                    reply,
                } => {
                    // 失败(如 association 与 OpenProcess 之间浏览器退出)只拒绝这次
                    // 握手并把原因回给管道线程,绝不把错误抛出 run:那会跳过收尾,
                    // 留下“运行中”的终态快照,还会杀掉整个守护
                    let outcome = if stop.load(Ordering::SeqCst) {
                        Err(io::Error::other("lite guard is stopping"))
                    } else {
                        accept_hello(&mut state, instance, &session, timeout_ms)
                    };
                    let _ = reply.send(outcome);
                }
                Event::Heartbeat {
                    session,
                    sequence,
                    reply,
                } => {
                    // 失败同样只回给管道线程:时钟失败时本次心跳视为未收到,
                    // 扩展会因收不到 pong 重连,守护全程存活
                    let outcome = windows_runtime::active_time().map(|now| {
                        if state.session.as_deref() == Some(session.as_str()) {
                            state.last_heartbeat = now;
                            state.incident = false;
                            state.close_deadline = None;
                            state.close_failed_notified = false;
                        }
                        Message::new(
                            "pong",
                            json!({"sessionId":session,"sequence":sequence,
                                   "monitor":snapshot(&state,timeout_ms,now)}),
                        )
                    });
                    let _ = reply.send(outcome);
                }
                Event::Disconnected { session } => {
                    if state.session.as_deref() == Some(session.as_str()) {
                        state.session = None;
                    }
                }
                Event::Failed(error) => {
                    eprintln!("[LiteGuard] {error}");
                }
            }
        }

        let now = windows_runtime::active_time()?;
        if stop.load(Ordering::SeqCst) {
            break;
        }
        if let Some(watch) = state.watch.as_ref() {
            let exited = match watch {
                // A zero-timeout wait also catches a handle that signaled while
                // this wake was triggered by the event or the deadline.
                Watch::Signal(handle) => poll_signal(handle),
                Watch::Poll(_) => watch_exited(watch),
            };
            if exited {
                break;
            }
            if !state.incident && now.saturating_sub(state.last_heartbeat) >= timeout_ms {
                state.incident = true;
                notify_lost(directory);
                // 提醒后仍未恢复 → 宽限 30s 关闭浏览器,强制重新启用扩展
                if config.close_on_loss {
                    state.close_deadline = Some(now.saturating_add(CLOSE_DELAY_MS));
                    eprintln!(
                        "[LiteGuard] close scheduled in {CLOSE_DELAY_MS}ms unless the extension reconnects"
                    );
                }
            }
        }
        // 提醒宽限到期仍未恢复:关闭浏览器强制重新启用扩展。成功后不直接退出:
        // 被终止的浏览器会在下一轮唤醒触发句柄信号,走统一 break 收尾(写终态)。
        // 失败(常见于安全软件拦截终止浏览器)时不能放弃:重新排程重试,期间扩展
        // 重连仍会取消关闭;每次事故只弹一次失败提醒,避免 30s 一条的 toast 轰炸。
        if let Some(cd) = state.close_deadline {
            if now >= cd {
                match state.instance.clone() {
                    Some(instance) => {
                        match crate::windows_runtime::terminate(&instance, &config.target) {
                            Ok(pids) => eprintln!(
                                "[LiteGuard] browser closed to force re-enable: {pids:?}"
                            ),
                            Err(error) => {
                                eprintln!(
                                    "[LiteGuard] browser close failed, retry in {CLOSE_DELAY_MS}ms: {error}"
                                );
                                if !state.close_failed_notified {
                                    state.close_failed_notified = true;
                                    notify_close_failed(directory, &error);
                                }
                                state.close_deadline =
                                    Some(now.saturating_add(CLOSE_DELAY_MS));
                            }
                        }
                    }
                    None => eprintln!("[LiteGuard] no browser instance to close"),
                }
            }
        }
        let current = snapshot(&state, timeout_ms, now);
        // Pipe "status" replies read this shared copy; keep it in lockstep with
        // the persisted snapshot.
        *status
            .lock()
            .map_err(|_| io::Error::other("status lock poisoned"))? = current.clone();
        write_status(directory, &current, &mut written)?;
    }

    let stopped = json!({"watchdogRunning":false,"stopped":true,"lite":true,"updatedAt":storage::timestamp()});
    *status.lock().map_err(|_| io::Error::other("status lock poisoned"))? = stopped.clone();
    storage::write_json_relaxed(&directory.join("status.json"), &stopped)?;
    Ok(())
}

/// Zero-timeout wait so exit is detected even when this wake was triggered by
/// the event or the deadline instead of the browser handle.
fn poll_signal(handle: &Handle) -> bool {
    unsafe { WaitForMultipleObjects(1, [handle.0].as_ptr(), 0, 0) == WAIT_OBJECT_0 }
}
