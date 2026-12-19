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
    let mut pipe = match open_guard_pipe(directory) {
        Ok(pipe) => pipe,
        Err(_) => {
            spawn_guard(directory, &config)?;
            let deadline = Instant::now() + Duration::from_secs(5);
            loop {
                match open_guard_pipe(directory) {
                    Ok(pipe) => break pipe,
                    Err(error) if Instant::now() >= deadline => return Err(error),
                    Err(_) => thread::sleep(Duration::from_millis(100)),
                }
            }
        }
    };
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
    thread::spawn(move || {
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
            let response = (|| -> io::Result<Option<Message>> {
                write_frame(&mut pipe, &json!({"operation":"native","origin":origin,"message":message}))?;
                read_frame::<Message>(&mut pipe)
            })();
            let done = !matches!(&response, Ok(Some(_)));
            let event = match response {
                Ok(value) => Input::Watchdog(value),
                Err(error) => Input::Failed(error),
            };
            if sender.send(event).is_err() || done {
                break;
            }
        }
    });
    let mut stdout = io::stdout().lock();
    for event in receiver {
        match event {
            Input::Browser(Some(message)) => requests
                .try_send(message)
                .map_err(|_| io::Error::other("too many pending native messages"))?,
            Input::Watchdog(Some(message)) => write_frame(&mut stdout, &message)?,
            Input::Browser(None) | Input::Watchdog(None) => return Ok(()),
            Input::Failed(error) => return Err(error),
        }
    }
    Ok(())
}
