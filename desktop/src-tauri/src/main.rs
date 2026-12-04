#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
use std::ffi::OsString;
use std::io::Read;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

mod browser;

use tauri::{Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};

const START_TIMEOUT: Duration = Duration::from_secs(300);
const SLOW_AFTER: Duration = Duration::from_secs(12);
const STDERR_KEEP: usize = 4000;

struct Server(Mutex<Option<Child>>);

fn free_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

fn output_with_timeout(mut cmd: Command, limit: Duration) -> Option<String> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let mut stdout = child.stdout.take()?;
    let reader = thread::spawn(move || {
        let mut out = String::new();
        let _ = stdout.read_to_string(&mut out);
        out
    });
    let deadline = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(40)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    reader.join().ok()
}

#[cfg(unix)]
fn login_shell_path() -> Option<OsString> {
    const OPEN: &str = "__PODYUM_PATH_OPEN__";
    const CLOSE: &str = "__PODYUM_PATH_CLOSE__";
    let shell = std::env::var_os("SHELL").unwrap_or_else(|| OsString::from("/bin/zsh"));
    let mut cmd = Command::new(shell);
    cmd.args(["-ilc", &format!("printf '%s%s%s' {OPEN} \"$PATH\" {CLOSE}")]);
    let out = output_with_timeout(cmd, Duration::from_secs(8))?;
    let start = out.rfind(OPEN)? + OPEN.len();
    let end = out[start..].find(CLOSE)? + start;
    let path = &out[start..end];
    if path.is_empty() {
        None
    } else {
        Some(OsString::from(path))
    }
}

#[cfg(not(unix))]
fn login_shell_path() -> Option<OsString> {
    None
}

fn find_in(path: &OsString, name: &str) -> Option<PathBuf> {
    let names: Vec<String> = if cfg!(windows) {
        ["exe", "cmd", "bat"].iter().map(|ext| format!("{name}.{ext}")).collect()
    } else {
        vec![name.to_string()]
    };
    std::env::split_paths(path)
        .flat_map(|dir| names.iter().map(move |n| dir.join(n)))
        .find(|candidate| candidate.is_file())
}

fn resolve_podyum() -> Result<(PathBuf, OsString), String> {
    let own_path = std::env::var_os("PATH").unwrap_or_default();
    if let Some(bin) = std::env::var_os("PODYUM_BIN") {
        let bin = PathBuf::from(bin);
        if bin.is_file() {
            return Ok((bin, login_shell_path().unwrap_or(own_path)));
        }
        return Err(format!("PODYUM_BIN points to {}, which does not exist.", bin.display()));
    }
    if let Some(bin) = find_in(&own_path, "podyum") {
        return Ok((bin, own_path));
    }
    if let Some(shell_path) = login_shell_path() {
        if let Some(bin) = find_in(&shell_path, "podyum") {
            return Ok((bin, shell_path));
        }
    }
    Err("The podyum command was not found. Install it so that `podyum` works in a terminal, then open this app again.".into())
}

fn spawn_server(port: u16) -> Result<(Child, Arc<Mutex<String>>), String> {
    let (bin, path) = resolve_podyum()?;
    let mut cmd = Command::new(&bin);
    cmd.args(["web", "--port", &port.to_string()])
        .env("PATH", path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        if PathBuf::from(&home).is_dir() {
            cmd.current_dir(home);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start {}: {e}", bin.display()))?;

    let tail = Arc::new(Mutex::new(String::new()));
    if let Some(mut stderr) = child.stderr.take() {
        let tail = Arc::clone(&tail);
        thread::spawn(move || {
            let mut buf = [0u8; 2048];
            while let Ok(n) = stderr.read(&mut buf) {
                if n == 0 {
                    break;
                }
                if let Ok(mut t) = tail.lock() {
                    t.push_str(&String::from_utf8_lossy(&buf[..n]));
                    let len = t.len();
                    if len > STDERR_KEEP {
                        let mut cut = len - STDERR_KEEP;
                        while !t.is_char_boundary(cut) {
                            cut += 1;
                        }
                        t.drain(..cut);
                    }
                }
            }
        });
    }
    Ok((child, tail))
}

fn wait_ready(port: u16, server: &Server, tail: &Arc<Mutex<String>>, on_slow: impl Fn()) -> Result<(), String> {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let started = Instant::now();
    let deadline = started + START_TIMEOUT;
    let mut told = false;
    loop {
        if !told && started.elapsed() >= SLOW_AFTER {
            told = true;
            on_slow();
        }
        if TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok() {
            return Ok(());
        }
        let exited = match server.0.lock() {
            Ok(mut guard) => match guard.as_mut() {
                Some(child) => matches!(child.try_wait(), Ok(Some(_))),
                None => true,
            },
            Err(_) => true,
        };
        if exited || Instant::now() >= deadline {
            let said = tail.lock().map(|t| t.trim().to_string()).unwrap_or_default();
            let what = if exited { "Podyum stopped while starting." } else { "Podyum did not start in time." };
            return Err(if said.is_empty() { what.to_string() } else { format!("{what}\n\n{said}") });
        }
        thread::sleep(Duration::from_millis(120));
    }
}

fn stop_server(server: &Server) {
    let Ok(mut guard) = server.0.lock() else { return };
    let Some(mut child) = guard.take() else { return };
    #[cfg(unix)]
    {
        let _ = Command::new("kill")
            .args(["-TERM", &format!("-{}", child.id())])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        let deadline = Instant::now() + Duration::from_millis(1500);
        while Instant::now() < deadline {
            if matches!(child.try_wait(), Ok(Some(_))) {
                return;
            }
            thread::sleep(Duration::from_millis(40));
        }
        let _ = Command::new("kill")
            .args(["-KILL", &format!("-{}", child.id())])
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = Command::new("taskkill")
            .args(["/T", "/F", "/PID", &child.id().to_string()])
            .creation_flags(0x0800_0000)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn open_external(url: &Url) {
    if url.scheme() != "http" && url.scheme() != "https" {
        return;
    }
    #[cfg(target_os = "macos")]
    let mut cmd = Command::new("open");
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = Command::new("rundll32");
        c.arg("url.dll,FileProtocolHandler");
        c
    };
    #[cfg(all(unix, not(target_os = "macos")))]
    let mut cmd = Command::new("xdg-open");
    let _ = cmd.arg(url.as_str()).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).spawn();
}

fn is_own_page(url: &Url, port: u16) -> bool {
    match url.scheme() {
        "tauri" | "about" => true,
        "http" | "https" => match url.host_str() {
            Some("tauri.localhost") => true,
            Some("127.0.0.1") | Some("localhost") => url.port().is_some_and(|p| p == port || (47100..=47199).contains(&p)),
            _ => false,
        },
        _ => false,
    }
}

const LINK_SCRIPT: &str = r#"
document.addEventListener("click", function (event) {
  var a = event.target && event.target.closest ? event.target.closest("a[href]") : null;
  if (!a || a.target !== "_blank") return;
  if (!/^https?:/i.test(a.href)) return;
  event.preventDefault();
  window.location.href = a.href;
}, true);
"#;

fn main() {
    let app = tauri::Builder::default()
        .manage(Server(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![
            browser::browser_open,
            browser::browser_ensure,
            browser::browser_navigate,
            browser::browser_shot,
            browser::browser_desktop,
            browser::browser_eval,
            browser::browser_place,
            browser::browser_hide_all,
            browser::browser_go,
            browser::browser_close
        ])
        .setup(|app| {
            let port = free_port()?;
            app.manage(browser::OwnPort(port));
            app.manage(browser::DesktopTabs::default());
            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("start.html".into()))
                .title("Podyum")
                .inner_size(1360.0, 860.0)
                .min_inner_size(900.0, 600.0)
                .initialization_script(LINK_SCRIPT)
                .disable_drag_drop_handler()
                .on_navigation(move |url| {
                    if is_own_page(url, port) {
                        return true;
                    }
                    open_external(url);
                    false
                });
            #[cfg(target_os = "macos")]
            let builder = builder
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .initialization_script(r#"document.documentElement.classList.add("desktop-mac");"#);
            let window = builder.build()?;

            let handle = app.handle().clone();
            thread::spawn(move || {
                let server = handle.state::<Server>();
                let started = spawn_server(port).and_then(|(child, tail)| {
                    if let Ok(mut guard) = server.0.lock() {
                        *guard = Some(child);
                    }
                    let slow = window.clone();
                    wait_ready(port, &server, &tail, move || {
                        let _ = slow.eval("window.podyumStillStarting && window.podyumStillStarting()");
                    })
                });
                match started {
                    Ok(()) => {
                        if let Ok(url) = Url::parse(&format!("http://127.0.0.1:{port}/")) {
                            let _ = window.navigate(url);
                        }
                    }
                    Err(message) => {
                        stop_server(&server);
                        let arg = serde_json::to_string(&message).unwrap_or_else(|_| "\"\"".into());
                        let _ = window.eval(&format!("window.podyumStartFailed({arg})"));
                    }
                }
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("failed to build the Podyum window");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            stop_server(&handle.state::<Server>());
        }
    });
}
