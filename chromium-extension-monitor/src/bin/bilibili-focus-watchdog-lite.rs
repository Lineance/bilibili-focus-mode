#![windows_subsystem = "windows"]
//! Remind-only guard spawned by the native host (`watchdogMode: "lite"`).
//! Lifecycle is bound to the registered browser process; see `lite::run`.
use chromium_extension_monitor::{lite, storage};
use clap::Parser;

#[derive(Parser)]
struct Args {
    /// Override the data directory; shared with the standard guard's config.
    #[arg(long)]
    data_dir: Option<std::path::PathBuf>,
    /// Accepted for spawn-site compatibility with the standard guard; ignored.
    #[arg(long)]
    background: bool,
    #[arg(long)]
    dry_run: bool,
    #[arg(long)]
    no_notify: bool,
}

fn main() {
    let args = Args::parse();
    let directory = match storage::data_dir(args.data_dir) {
        Ok(dir) => dir,
        Err(error) => {
            // stderr lands in startup.log for spawn sites that redirect it.
            eprintln!("[LiteGuard] cannot resolve data directory: {error}");
            return;
        }
    };
    if let Err(error) = lite::run(&directory) {
        eprintln!("[LiteGuard] {error}");
    }
}
