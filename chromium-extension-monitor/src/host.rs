use crate::{
    config::{Config, WatchdogMode},
    protocol::{read_frame, write_frame, Message},
    storage,
};
use serde_json::json;
use std::{
    io,
    os::windows::process::CommandExt,
    path::Path,
    process::{Command, Stdio},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

enum Input {
    Browser(Option<Message>),
    Watchdog(Option<Message>),
    Failed(io::Error),
}

/// stdin is read independently so EOF ends this host even during a pending IPC
/// response. One worker owns the synchronous Windows pipe: a cloned handle with
/// a blocking ReadFile can otherwise prevent the next WriteFile from running.
/// The guard is spawned on demand: without it the pipe does not exist and the
/// host used to fail outright, leaving the extension without a status channel.
/// stdout MUST stay detached — the host's own stdout is the native messaging
/// channel to Chrome, and an inherited handle would corrupt it.
fn spawn_guard(directory: &Path, config: &Config) -> io::Result<()> {
    let binary = match config.watchdog_mode {
        WatchdogMode::Lite => "bilibili-focus-watchdog-lite.exe",
        WatchdogMode::Standard => "bilibili-focus-watchdog.exe",
    };
    let path = crate::platform::binary(directory, binary);
    if !path.is_file() {
        return Err(io::Error::other(format!("guard binary is missing: {}", path.display())));
    }
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(directory.join("startup.log"))?;
    let mut command = Command::new(path);
    if config.watchdog_mode == WatchdogMode::Standard {
        command.arg("--background");
    }
    command
        .arg("--data-dir")
        .arg(directory)
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::from(log));
    crate::windows_runtime::spawn_detached(&mut command)?;
    Ok(())
}

fn open_guard_pipe(directory: &Path) -> io::Result<std::fs::File> {
  std::fs::OpenOptions::new()
    .read(true)
    .write(true)
    .open(storage::pipe_name(directory))
}

/// 拉起守护并等待其管道出现(转发线程在守护死亡后用它自愈)。
fn reopen_guard(directory: &Path, config: &Config) -> io::Result<std::fs::File> {
  spawn_guard(directory, config)?;
  let deadline = Instant::now() + Duration::from_secs(5);
  loop {
    match open_guard_pipe(directory) {
      Ok(pipe) => return Ok(pipe),
      Err(error) if Instant::now() >= deadline => return Err(error),
      Err(_) => thread::sleep(Duration::from_millis(100)),
    }
  }
}

/// 守护不可用且保护开启:fail-closed,终止登记的浏览器进程树。
fn fail_closed_close(config: &Config) -> io::Result<()> {
  eprintln!("[NativeHost] guard unavailable while protection is enabled; closing registered browser");
  let association = crate::daemon::association(std::process::id(), config)?;
  let pids = crate::windows_runtime::terminate(&association, &config.target)?;
  eprintln!("[NativeHost] browser closed: {pids:?}");
  Ok(())
}

/// Run the stdin/pipe bridge. `run` reads the registration, verifies the caller
/// and ensures a guard process exists before any request is forwarded.
pub fn run(directory: &Path, args: &[String]) -> io::Result<()> {
    let config = storage::read_config(directory)?;
    let origin = args
        .first()
        .ok_or_else(|| io::Error::other("missing caller origin"))?
        .to_owned();
    if origin.trim_end_matches('/') != format!("chrome-extension://{}", config.target.extension_id)
    {
        return Err(io::Error::other("caller origin is not registered"));
    }
    if args
        .iter()
        .skip(1)
        .any(|arg| !arg.starts_with("--parent-window="))
    {
        return Err(io::Error::other("unexpected native host argument"));
    }
    // 连接守护(必要时拉起)。10s 仍不可用:保护开启 → fail-closed 关闭登记
    // 的浏览器;保护关闭 → 维持旧行为直接退出。
    let mut pipe = {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match open_guard_pipe(directory) {
                Ok(pipe) => break Some(pipe),
                Err(_) => {
                    if let Err(error) = spawn_guard(directory, &config) {
                        eprintln!("[NativeHost] guard spawn failed: {error}");
                    }
                    if Instant::now() >= deadline {
                        break None;
                    }
                    thread::sleep(Duration::from_millis(200));
                }
            }
        }
    };
    if pipe.is_none() {
        if config.enabled {
            fail_closed_close(&config)?;
        }
        return Err(io::Error::other("guard unavailable"));
    }
    let (sender, receiver) = mpsc::sync_channel(16);
    let browser_sender = sender.clone();
    let (requests, pending) = mpsc::sync_channel::<Message>(16);
    thread::spawn(move || {
        let mut stdin = io::stdin().lock();
        loop {
            let value = read_frame::<Message>(&mut stdin);
            let done = !matches!(&value, Ok(Some(_)));
            let event = match value {
                Ok(value) => Input::Browser(value),
                Err(error) => Input::Failed(error),
            };
            if browser_sender.send(event).is_err() || done {
                break;
            }
        }
    });
    let worker_config = config.clone();
    let worker_directory = directory.to_owned();
    thread::spawn(move || {
        let mut pipe = pipe;
        let mut opened_at = Instant::now();
        for message in pending {
            // close-chrome 由 host 直接执行(不经 watchdog):保护模式下守护
            // 不可用时的 fail-closed 动作,必须独立可用。
            if message.kind == "close-chrome" {
                let result = (|| -> io::Result<serde_json::Value> {
                    let association = crate::daemon::association(std::process::id(), &worker_config)?;
                    let pids = crate::windows_runtime::terminate(&association, &worker_config.target)?;
                    Ok(json!({ "closed": true, "pids": pids }))
                })();
                match result {
                    Ok(payload) => eprintln!("[NativeHost] close-chrome executed: {payload}"),
                    Err(error) => eprintln!("[NativeHost] close-chrome failed: {error}"),
                }
                // 登记的浏览器进程树正在终止;host 随之退出
                std::process::exit(0);
            }
            let pipe_ref = pipe
                .as_mut()
                .expect("guard pipe must exist in forwarding phase");
            let response = (|| -> io::Result<Option<Message>> {
                write_frame(pipe_ref, &json!({"operation":"native","origin":origin,"message":message}))?;
                read_frame::<Message>(pipe_ref)
            })();
            let done = !matches!(&response, Ok(Some(_)));
            if done || response.is_err() {
                // 守护 EOF/管道错误:重开一次(自愈);开不出来或秒死(崩溃循环)
                // → 保护开启则 fail-closed 关闭浏览器,否则维持旧行为退出。
                if opened_at.elapsed() < Duration::from_secs(2) {
                    if worker_config.enabled {
                        let _ = fail_closed_close(&worker_config);
                    }
                    return;
                }
                match reopen_guard(&worker_directory, &worker_config) {
                    Ok(new_pipe) => {
                        pipe = Some(new_pipe);
                        opened_at = Instant::now();
                        continue;
                    }
                    Err(_) => {
                        if worker_config.enabled {
                            let _ = fail_closed_close(&worker_config);
                        }
                        return;
                    }
                }
            }
            let event = match response {
                Ok(value) => Input::Watchdog(value),
                Err(error) => Input::Failed(error),
            };
            if sender.send(event).is_err() {
                break;
            }
        }
    });
    let mut stdout = io::stdout().lock();
    let protection_on = config.enabled;
    for event in receiver {
        match event {
            Input::Browser(Some(message)) => requests
                .try_send(message)
                .map_err(|_| io::Error::other("too many pending native messages"))?,
            Input::Watchdog(Some(message)) => write_frame(&mut stdout, &message)?,
            // 守护 EOF:转发线程负责重开或上报,这里继续等它的结果
            Input::Watchdog(None) => {}
            Input::Browser(None) => return Ok(()),
            Input::Failed(error) => {
                // 保护开启 + 守护彻底不可用(重开失败/秒死)→ fail-closed
                if protection_on {
                    fail_closed_close(&config)?;
                }
                return Err(error);
            }
        }
    }
    Ok(())
}
