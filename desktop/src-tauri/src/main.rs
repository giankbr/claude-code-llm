// Desktop window for maestro.
//
// The app is a thin shell: it starts `maestro web` on a free local port, waits
// for it to answer, and shows that page in a window. The page is the same one
// the browser gets, so there is one GUI to maintain. The web server belongs to
// this app and stops with it; the maestro daemon is a separate process and
// keeps running, so threads survive closing the window.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::ffi::OsString;
use std::io::Read;
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use tauri::{Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};

/// How long a start may take while maestro is still running. The first launch of a new
/// build can sit behind a macOS check or a permission prompt for well over half a minute.
const START_TIMEOUT: Duration = Duration::from_secs(300);
/// After this long the start screen says that it is taking a while, and what to look for.
const SLOW_AFTER: Duration = Duration::from_secs(12);
const STDERR_KEEP: usize = 4000;

/// The `maestro web` process this app started.
struct Server(Mutex<Option<Child>>);

fn free_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind(("127.0.0.1", 0))?.local_addr()?.port())
}

/// Run a command and give up after `limit`; returns its stdout.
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

/// PATH as the user's login shell sees it. An app started from the Dock or
/// Finder gets a bare PATH without Homebrew, `~/.local/bin` and the like, so
/// neither `maestro`, `node` nor the agent CLIs would be found.
#[cfg(unix)]
fn login_shell_path() -> Option<OsString> {
    const OPEN: &str = "__PODYUM_PATH_OPEN__";
    const CLOSE: &str = "__PODYUM_PATH_CLOSE__";
    let shell = std::env::var_os("SHELL").unwrap_or_else(|| OsString::from("/bin/zsh"));
    let mut cmd = Command::new(shell);
    // Markers, because an interactive shell may print a banner around it.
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
    std::env::split_paths(path)
        .map(|dir| dir.join(name))
        .find(|candidate| candidate.is_file())
}

/// Where `podyum` is (or `maestro`, its name before the rename), and the PATH to run it with.
fn resolve_maestro() -> Result<(PathBuf, OsString), String> {
    let own_path = std::env::var_os("PATH").unwrap_or_default();
    if let Some(bin) = std::env::var_os("PODYUM_BIN").or_else(|| std::env::var_os("MAESTRO_BIN")) {
        let bin = PathBuf::from(bin);
        if bin.is_file() {
            return Ok((bin, login_shell_path().unwrap_or(own_path)));
        }
        return Err(format!("PODYUM_BIN points to {}, which does not exist.", bin.display()));
    }
    if let Some(bin) = find_in(&own_path, "podyum").or_else(|| find_in(&own_path, "maestro")) {
        return Ok((bin, own_path));
    }
    if let Some(shell_path) = login_shell_path() {
        if let Some(bin) = find_in(&shell_path, "podyum").or_else(|| find_in(&shell_path, "maestro")) {
            return Ok((bin, shell_path));
        }
    }
    Err("The podyum command was not found. Install it so that `podyum` works in a terminal, then open this app again.".into())
}

fn spawn_server(port: u16) -> Result<(Child, Arc<Mutex<String>>), String> {
    let (bin, path) = resolve_maestro()?;
    let mut cmd = Command::new(&bin);
    cmd.args(["web", "--port", &port.to_string()])
        .env("PATH", path)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    // An app opened from the Dock runs in `/`. The server (and the daemon it may
    // start) should live in the home folder, where a thread with no folder belongs.
    if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
        if PathBuf::from(&home).is_dir() {
            cmd.current_dir(home);
        }
    }
    // Its own process group, so stopping it also stops the node process the
    // launcher script starts (see stop_server).
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start {}: {e}", bin.display()))?;

    // Keep the end of stderr: it is the only explanation when startup fails.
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

/// Wait until the server accepts connections, or say why it will not.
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
        // Negative pid = the whole process group.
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
    let _ = child.kill();
    let _ = child.wait();
}

/// Open a link in the user's browser. Only web links: nothing else from a page
/// should reach the system opener.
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

/// The window may show the bundled start page and maestro's own page; every
/// other address belongs in the browser.
fn is_own_page(url: &Url, port: u16) -> bool {
    match url.scheme() {
        "tauri" | "about" => true,
        "http" | "https" => match url.host_str() {
            Some("tauri.localhost") => true,
            Some("127.0.0.1") | Some("localhost") => url.port() == Some(port),
            _ => false,
        },
        _ => false,
    }
}

/// Links that ask for a new window (pull request links, links in agent output)
/// are turned into a normal navigation, which the handler above sends to the browser.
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
        .setup(|app| {
            let port = free_port()?;
            let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("start.html".into()))
                .title("Podyum")
                .inner_size(1360.0, 860.0)
                .min_inner_size(900.0, 600.0)
                .initialization_script(LINK_SCRIPT)
                .on_navigation(move |url| {
                    if is_own_page(url, port) {
                        return true;
                    }
                    open_external(url);
                    false
                });
            // macOS: the page draws up to the top edge and the traffic lights sit
            // over the sidebar header. The page leaves room for them and marks its
            // empty header areas as drag regions when it sees the `desktop-mac` class.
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
                        let _ = slow.eval("window.maestroStillStarting && window.maestroStillStarting()");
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
                        // JSON-encoded, so the text cannot break out of the call.
                        let arg = serde_json::to_string(&message).unwrap_or_else(|_| "\"\"".into());
                        let _ = window.eval(&format!("window.maestroStartFailed({arg})"));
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
