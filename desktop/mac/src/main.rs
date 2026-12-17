#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{SocketAddr, TcpStream},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc, Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};
use tauri::{
    menu::{Menu, MenuItem},
    tray::TrayIconBuilder,
    webview::NewWindowResponse,
    Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_shell::{
    process::{CommandChild, CommandEvent},
    ShellExt,
};
use tauri_plugin_updater::UpdaterExt;

/// One supervised native `open-harness` process, plus a flag the event pump sets when it exits.
struct Supervised {
    name: &'static str,
    child: CommandChild,
    exited: Arc<AtomicBool>,
}

struct RuntimeState {
    processes: Mutex<Vec<Supervised>>,
    quitting: AtomicBool,
    port: Mutex<u16>,
}

fn is_dashboard(url: &tauri::Url, port: u16) -> bool {
    url.scheme() == "http"
        && url.host_str() == Some("127.0.0.1")
        && url.port_or_known_default() == Some(port)
}

fn open_externally(url: &tauri::Url) {
    if !matches!(url.scheme(), "http" | "https" | "mailto") {
        return;
    }
    if let Err(error) = open::that_detached(url.as_str()) {
        eprintln!("Could not open {url} in the browser: {error}");
    }
}

fn http_exchange(port: u16, request: &str) -> Result<String, String> {
    let mut stream = TcpStream::connect_timeout(
        &SocketAddr::from(([127, 0, 0, 1], port)),
        Duration::from_secs(2),
    )
    .map_err(|error| error.to_string())?;
    stream
        .set_read_timeout(Some(Duration::from_secs(3)))
        .map_err(|error| error.to_string())?;
    stream
        .set_write_timeout(Some(Duration::from_secs(3)))
        .map_err(|error| error.to_string())?;
    stream
        .write_all(request.as_bytes())
        .map_err(|error| error.to_string())?;
    let mut body = String::new();
    stream
        .take(65_536)
        .read_to_string(&mut body)
        .map_err(|error| error.to_string())?;
    Ok(body)
}

fn bootstrap_token(port: u16) -> Option<String> {
    let response = http_exchange(
        port,
        &format!(
            "GET /v1/bootstrap HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n"
        ),
    )
    .ok()?;
    let (_, body) = response.split_once("\r\n\r\n")?;
    let value: serde_json::Value = serde_json::from_str(body.trim()).ok()?;
    value.get("token")?.as_str().map(str::to_owned)
}

fn spawn_open_harness(
    app: &tauri::App,
    name: &'static str,
    args: &[String],
    env: HashMap<String, String>,
) -> Result<(Supervised, mpsc::Receiver<u16>), String> {
    let (mut receiver, child) = app
        .shell()
        .sidecar("open-harness")
        .map_err(|error| error.to_string())?
        .args(args)
        .envs(env)
        .spawn()
        .map_err(|error| error.to_string())?;
    let exited = Arc::new(AtomicBool::new(false));
    let flag = exited.clone();
    let (ready, port) = mpsc::channel();
    tauri::async_runtime::spawn(async move {
        while let Some(event) = receiver.recv().await {
            match event {
                CommandEvent::Stdout(bytes) => {
                    let line = String::from_utf8_lossy(&bytes);
                    if let Some(port) = line
                        .strip_prefix("Open Harness ")
                        .and_then(|s| s.split_once(" serving http://127.0.0.1:"))
                        .and_then(|(_, address)| address.split_whitespace().next())
                        .and_then(|p| p.parse::<u16>().ok())
                    {
                        let _ = ready.send(port);
                    }
                    println!("[{name}] {}", line.trim_end());
                }
                CommandEvent::Stderr(bytes) => {
                    eprintln!("[{name}] {}", String::from_utf8_lossy(&bytes).trim_end())
                }
                CommandEvent::Terminated(payload) => {
                    flag.store(true, Ordering::SeqCst);
                    eprintln!("[{name}] stopped with code {:?}", payload.code);
                }
                _ => {}
            }
        }
        flag.store(true, Ordering::SeqCst);
    });
    Ok((
        Supervised {
            name,
            child,
            exited,
        },
        port,
    ))
}

/// Ask the coordinator to stop cleanly over loopback, then wait before force-killing.
///
/// The native binary does not listen on stdin. `CommandChild::kill` is SIGKILL and would skip
/// worker cleanup, so prefer `/v1/shutdown` (loopback bootstrap + operator token) first.
fn stop_runtime(handle: &tauri::AppHandle) {
    let state = handle.state::<RuntimeState>();
    let Ok(mut children) = state.processes.lock() else {
        return;
    };
    if children
        .iter()
        .all(|worker| worker.exited.load(Ordering::SeqCst))
    {
        return;
    }
    let port = state.port.lock().ok().map(|guard| *guard).unwrap_or(0);
    if port != 0 {
        if let Some(token) = bootstrap_token(port) {
            let _ = http_exchange(port, &format!(
                "POST /v1/shutdown HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
            ));
        }
    }
    let deadline = Instant::now() + Duration::from_secs(225);
    while Instant::now() < deadline
        && children
            .iter()
            .any(|entry| !entry.exited.load(Ordering::SeqCst))
    {
        thread::sleep(Duration::from_millis(100));
    }
    for entry in children.drain(..) {
        if entry.exited.load(Ordering::SeqCst) {
            continue;
        }
        eprintln!(
            "{} did not stop in time; forcing it. Agent containers may still be running.",
            entry.name
        );
        let _ = entry.child.kill();
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .manage(RuntimeState {
            processes: Mutex::new(Vec::new()),
            quitting: AtomicBool::new(false),
            port: Mutex::new(0),
        })
        .setup(|app| {
            let data = match std::env::var_os("OPEN_HARNESS_STATE_DIR")
                .filter(|value| !value.is_empty())
            {
                Some(path) => std::path::PathBuf::from(path),
                None => app.path().app_data_dir()?,
            };
            std::fs::create_dir_all(&data)?;
            let shared = app.path().app_config_dir()?.join("shared-coordinator-port");
            let control_port = match std::fs::read_to_string(&shared) {
                Ok(value) => {
                    let port = value.trim().parse::<u16>()?;
                    if port == 0 || bootstrap_token(port).is_none() {
                        return Err(std::io::Error::other(format!(
                            "Start the shared Open Harness coordinator on loopback port {port} before opening the desktop app."
                        )).into());
                    }
                    port
                }
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                    let mut service_env = HashMap::new();
                    #[cfg(target_os = "macos")]
                    {
                        // Apps opened from Finder often lack both the Homebrew and Docker Desktop CLI paths.
                        let path = std::env::var_os("PATH")
                            .unwrap_or_else(|| "/usr/bin:/bin:/usr/sbin:/sbin".into());
                        let mut paths: Vec<_> = std::env::split_paths(&path).collect();
                        for candidate in [
                            "/opt/homebrew/bin",
                            "/usr/local/bin",
                            "/Applications/Docker.app/Contents/Resources/bin",
                        ] {
                            let directory = std::path::PathBuf::from(candidate);
                            if !paths.contains(&directory) {
                                paths.push(directory);
                            }
                        }
                        // Only resume an existing, dedicated profile. Never switch the user's default Docker context.
                        if let (Some(tools), Some(home)) = (std::env::var_os("OPEN_HARNESS_ENGINE_DIR"),std::env::var_os("HOME")) {
                            let bin = std::path::PathBuf::from(tools).join("bin");
                            let profile = std::path::PathBuf::from(home).join(".colima/open-harness");
                            if bin.is_absolute() && bin.join("colima").is_file() && profile.join("colima.yaml").is_file() {
                                paths.insert(0,bin.clone());
                                service_env.insert("DOCKER_CONTEXT".into(),"colima-open-harness".into());
                                service_env.insert("OPEN_HARNESS_MANAGED_ENGINE".into(),"colima".into());
                                if std::os::unix::net::UnixStream::connect(profile.join("docker.sock")).is_err() {
                                    let path=std::env::join_paths(&paths)?;
                                    thread::spawn(move || {
                                        let _=std::process::Command::new(bin.join("colima"))
                                            .args(["start","open-harness","--activate=false","--ssh-config=false"])
                                            .env("PATH",path).stdin(std::process::Stdio::null()).status();
                                    });
                                }
                            }
                        }
                        service_env.insert(
                            "PATH".into(),
                            std::env::join_paths(paths)?.to_string_lossy().into_owned(),
                        );
                    }
                    service_env.insert("OPEN_HARNESS_PORT".into(), "0".into());
                    service_env.insert("OPEN_HARNESS_BIND".into(), "127.0.0.1".into());
                    service_env.insert(
                        "OPEN_HARNESS_STATE_DIR".into(),
                        data.to_string_lossy().into_owned(),
                    );
                    // A desktop install must never inherit the deterministic test adapter
                    // from a shell or launcher environment. Installed chats are always live.
                    service_env.insert("OPEN_HARNESS_MOCK".into(), "0".into());
                    let args = vec![
                        "serve".into(),
                        "--port".into(),
                        "0".into(),
                        "--bind".into(),
                        "127.0.0.1".into(),
                        "--state-dir".into(),
                        data.to_string_lossy().into_owned(),
                    ];
                    let (service, ready) = spawn_open_harness(app, "coordinator", &args, service_env)
                        .map_err(std::io::Error::other)?;
                    let control_port = match ready.recv_timeout(Duration::from_secs(45)) {
                        Ok(port) => port,
                        Err(error) => {
                            let _ = service.child.kill();
                            return Err(std::io::Error::other(format!(
                                "The coordinator could not start: {error}"
                            ))
                            .into());
                        }
                    };
                    {
                        let state = app.state::<RuntimeState>();
                        *state
                            .port
                            .lock()
                            .map_err(|_| std::io::Error::other("runtime lock failed"))? = control_port;
                        state
                            .processes
                            .lock()
                            .map_err(|_| std::io::Error::other("runtime lock failed"))?
                            .push(service);
                    }
                    control_port
                }
                Err(error) => return Err(error.into()),
            };
            // The native binary serves the embedded dashboard on the same loopback port.
            let url = format!("http://127.0.0.1:{control_port}/?setup=auto").parse()?;
            WebviewWindowBuilder::new(app, "main", WebviewUrl::External(url))
                // Also follow turns when attached to a coordinator with the older dashboard.
                .initialization_script(include_str!("../../../runtime/native/src/dashboard/conversation.js"))
                .initialization_script(include_str!("shared-upload.js"))
                .title("Open Harness")
                .inner_size(1440.0, 960.0)
                .min_inner_size(390.0, 640.0)
                .on_new_window(move |url, _features| {
                    if !is_dashboard(&url, control_port) {
                        open_externally(&url);
                    }
                    NewWindowResponse::Deny
                })
                .on_navigation(move |url| {
                    if is_dashboard(url, control_port) {
                        return true;
                    }
                    open_externally(url);
                    false
                })
                .build()?;
            let open = MenuItem::with_id(app, "open", "Open Open Harness", true, None::<&str>)?;
            let quit = MenuItem::with_id(
                app,
                "quit",
                "Quit and stop local services",
                true,
                None::<&str>,
            )?;
            let menu = Menu::with_items(app, &[&open, &quit])?;
            TrayIconBuilder::new()
                .icon(app.default_window_icon().cloned().unwrap())
                .menu(&menu)
                .on_menu_event(|app, event| match event.id.as_ref() {
                    "open" => {
                        if let Some(window) = app.get_webview_window("main") {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    "quit" => {
                        let handle = app.clone();
                        thread::spawn(move || {
                            stop_runtime(&handle);
                            handle.exit(0);
                        });
                    }
                    _ => {}
                })
                .build(app)?;
            if let (Some(endpoint), Some(pubkey)) = (
                option_env!("OPEN_HARNESS_UPDATE_ENDPOINT"),
                option_env!("OPEN_HARNESS_UPDATE_PUBKEY"),
            ) {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    let url = match endpoint.parse() {
                        Ok(value) => value,
                        Err(error) => {
                            eprintln!("Invalid update endpoint: {error}");
                            return;
                        }
                    };
                    let builder = match handle.updater_builder().endpoints(vec![url]) {
                        Ok(value) => value.pubkey(pubkey),
                        Err(error) => {
                            eprintln!("Could not configure updates: {error}");
                            return;
                        }
                    };
                    let updater = match builder.build() {
                        Ok(value) => value,
                        Err(error) => {
                            eprintln!("Could not initialize updates: {error}");
                            return;
                        }
                    };
                    match updater.check().await {
                        Ok(Some(update)) => {
                            if let Err(error) = update.download_and_install(|_, _| {}, || {}).await
                            {
                                eprintln!("Could not install update: {error}");
                            } else {
                                stop_runtime(&handle);
                                handle.restart();
                            }
                        }
                        Ok(None) => {}
                        Err(error) => eprintln!("Could not check for updates: {error}"),
                    }
                });
            }
            Ok(())
        })
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                let _ = window.hide();
            }
        })
        .build(tauri::generate_context!())
        .expect("failed to build Open Harness desktop");
    app.run(|handle, event| match event {
        RunEvent::ExitRequested {
            code: None, api, ..
        } => {
            api.prevent_exit();
            if !handle
                .state::<RuntimeState>()
                .quitting
                .swap(true, Ordering::SeqCst)
            {
                let handle = handle.clone();
                thread::spawn(move || {
                    stop_runtime(&handle);
                    handle.exit(0);
                });
            }
        }
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => {
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        }
        RunEvent::Exit => stop_runtime(handle),
        _ => {}
    });
}
