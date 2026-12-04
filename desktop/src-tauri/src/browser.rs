use serde::Deserialize;
use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, LogicalPosition, LogicalSize, Manager, Rect, Runtime, Url, Webview, WebviewBuilder, WebviewUrl};

pub struct OwnPort(pub u16);

#[derive(Default)]
pub struct DesktopTabs(pub std::sync::Mutex<std::collections::HashSet<String>>);

const PANEL_UA: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";
const DESKTOP_UA: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15";

#[derive(Deserialize)]
pub struct Bounds {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
}

fn label(id: &str) -> Result<String, String> {
    if id.is_empty() || id.len() > 40 || !id.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("bad tab id".into());
    }
    Ok(format!("browser-{id}"))
}

fn allowed<R: Runtime>(caller: &Webview<R>) -> Result<(), String> {
    let port = caller.app_handle().state::<OwnPort>().0;
    let ok = caller.label() == "main"
        && caller.url().is_ok_and(|u| matches!(u.host_str(), Some("127.0.0.1") | Some("localhost")) && u.port() == Some(port));
    if ok { Ok(()) } else { Err("not allowed".into()) }
}

fn web_url(raw: &str) -> Result<Url, String> {
    let url = Url::parse(raw).map_err(|e| e.to_string())?;
    match url.scheme() {
        "http" | "https" => Ok(url),
        _ => Err("only http and https pages open here".into()),
    }
}

fn rect(b: &Bounds) -> Rect {
    Rect {
        position: LogicalPosition::new(b.x.max(0.0), b.y.max(0.0)).into(),
        size: LogicalSize::new(b.w.max(1.0), b.h.max(1.0)).into(),
    }
}

fn tell<R: Runtime>(app: &AppHandle<R>, value: serde_json::Value) {
    if let Some(main) = app.get_webview("main") {
        let _ = main.eval(format!("window.podyumBrowser && window.podyumBrowser({value})"));
    }
}

#[tauri::command]
pub async fn browser_open<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, id: String, url: String, bounds: Bounds) -> Result<(), String> {
    allowed(&webview)?;
    let name = label(&id)?;
    let url = web_url(&url)?;
    for (other, view) in app.webviews() {
        if other.starts_with("browser-") && other != name {
            let _ = view.hide();
        }
    }
    if let Some(view) = app.get_webview(&name) {
        if view.url().map(|u| u != url).unwrap_or(true) {
            view.navigate(url).map_err(|e| e.to_string())?;
        }
        view.set_bounds(rect(&bounds)).map_err(|e| e.to_string())?;
        view.show().map_err(|e| e.to_string())?;
        return Ok(());
    }
    create(&app, &name, &id, url, rect(&bounds))?;
    Ok(())
}

fn create<R: Runtime>(app: &AppHandle<R>, name: &str, id: &str, url: Url, b: Rect) -> Result<Webview<R>, String> {
    let window = app.get_window("main").ok_or("no main window")?;
    let (id, name) = (id.to_string(), name.to_string());
    let (on_load, on_title, on_new) = (id.clone(), id.clone(), (app.clone(), name.clone()));
    let desktop = app.try_state::<DesktopTabs>().is_some_and(|d| d.0.lock().is_ok_and(|set| set.contains(&id)));
    let builder = WebviewBuilder::new(&name, WebviewUrl::External(url))
        .user_agent(if desktop { DESKTOP_UA } else { PANEL_UA })
        .on_page_load(move |view, payload| {
            let loading = matches!(payload.event(), PageLoadEvent::Started);
            tell(view.app_handle(), serde_json::json!({ "id": on_load, "url": payload.url().as_str(), "loading": loading }));
        })
        .on_document_title_changed(move |view, title| {
            tell(view.app_handle(), serde_json::json!({ "id": on_title, "title": title }));
        })
        .on_new_window(move |url, _| {
            if matches!(url.scheme(), "http" | "https") {
                if let Some(view) = on_new.0.get_webview(&on_new.1) {
                    let _ = view.navigate(url);
                }
            }
            NewWindowResponse::Deny
        })
        .on_navigation(|url| matches!(url.scheme(), "http" | "https" | "about" | "blob" | "data"));
    window.add_child(builder, b.position, b.size).map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_ensure<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, id: String, url: Option<String>) -> Result<(), String> {
    allowed(&webview)?;
    let name = label(&id)?;
    let view = match app.get_webview(&name) {
        Some(view) => view,
        None => {
            let start = web_url(url.as_deref().unwrap_or("about:blank")).unwrap_or_else(|_| Url::parse("about:blank").unwrap());
            let view = create(&app, &name, &id, start, Rect { position: LogicalPosition::new(0.0, 0.0).into(), size: LogicalSize::new(1280.0, 800.0).into() })?;
            let _ = view.hide();
            return Ok(());
        }
    };
    if let Some(raw) = url {
        let next = web_url(&raw)?;
        if view.url().map(|u| u != next).unwrap_or(true) {
            view.navigate(next).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_eval<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, id: String, js: String) -> Result<String, String> {
    allowed(&webview)?;
    let view = app.get_webview(&label(&id)?).ok_or("that tab is closed")?;
    let (tx, rx) = std::sync::mpsc::channel::<String>();
    view.eval_with_callback(js, move |out| { let _ = tx.send(out); }).map_err(|e| e.to_string())?;
    tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(10)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "the page did not answer".to_string())
}

#[tauri::command]
pub async fn browser_navigate<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, id: String, url: String) -> Result<bool, String> {
    allowed(&webview)?;
    let url = web_url(&url)?;
    match app.get_webview(&label(&id)?) {
        Some(view) => {
            view.navigate(url).map_err(|e| e.to_string())?;
            Ok(true)
        }
        None => Ok(false),
    }
}

#[tauri::command]
pub async fn browser_desktop<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, id: String, on: bool) -> Result<(), String> {
    allowed(&webview)?;
    let name = label(&id)?;
    if let Ok(mut set) = app.state::<DesktopTabs>().0.lock() {
        if on { set.insert(id.clone()); } else { set.remove(&id); }
    }
    let Some(view) = app.get_webview(&name) else { return Ok(()) };
    set_agent(&view, if on { DESKTOP_UA } else { PANEL_UA })?;
    if let Ok(url) = view.url() {
        if matches!(url.scheme(), "http" | "https") {
            view.navigate(url).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn set_agent<R: Runtime>(view: &Webview<R>, ua: &'static str) -> Result<(), String> {
    use objc2_foundation::NSString;
    use objc2_web_kit::WKWebView;
    view.with_webview(move |pw| unsafe {
        let wk: &WKWebView = &*(pw.inner() as *const WKWebView);
        wk.setCustomUserAgent(Some(&NSString::from_str(ua)));
    })
    .map_err(|e| e.to_string())
}

#[cfg(not(target_os = "macos"))]
fn set_agent<R: Runtime>(_view: &Webview<R>, _ua: &'static str) -> Result<(), String> {
    Err("Desktop site works on macOS only for now.".into())
}

#[tauri::command]
pub async fn browser_shot<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, id: String) -> Result<String, String> {
    use base64::Engine;
    allowed(&webview)?;
    let view = app.get_webview(&label(&id)?).ok_or("that tab is closed")?;
    let rx = snapshot(&view)?;
    let bytes = tauri::async_runtime::spawn_blocking(move || rx.recv_timeout(std::time::Duration::from_secs(10)))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|_| "the page did not answer".to_string())??;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
}

type Shot = std::sync::mpsc::Receiver<Result<Vec<u8>, String>>;

#[cfg(target_os = "macos")]
fn snapshot<R: Runtime>(view: &Webview<R>) -> Result<Shot, String> {
    use objc2_app_kit::{NSBitmapImageFileType, NSBitmapImageRep, NSImage};
    use objc2_foundation::{NSDictionary, NSError};
    use objc2_web_kit::WKWebView;
    let (tx, rx) = std::sync::mpsc::channel();
    view.with_webview(move |pw| unsafe {
        let wk: &WKWebView = &*(pw.inner() as *const WKWebView);
        let tx = tx.clone();
        let done = block2::RcBlock::new(move |img: *mut NSImage, _err: *mut NSError| {
            let out = img.as_ref().and_then(|img| {
                let tiff = img.TIFFRepresentation()?;
                let rep = NSBitmapImageRep::imageRepWithData(&tiff)?;
                let data = rep.representationUsingType_properties(NSBitmapImageFileType::JPEG, &NSDictionary::new())?;
                Some(data.to_vec())
            });
            let _ = tx.send(out.ok_or_else(|| "Could not take a picture of the page.".to_string()));
        });
        wk.takeSnapshotWithConfiguration_completionHandler(None, &done);
    })
    .map_err(|e| e.to_string())?;
    Ok(rx)
}

#[cfg(not(target_os = "macos"))]
fn snapshot<R: Runtime>(_view: &Webview<R>) -> Result<Shot, String> {
    Err("Pictures of the page work on macOS only for now.".into())
}

#[tauri::command]
pub async fn browser_place<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, id: String, bounds: Option<Bounds>) -> Result<(), String> {
    allowed(&webview)?;
    let name = label(&id)?;
    for (other, view) in app.webviews() {
        if !other.starts_with("browser-") {
            continue;
        }
        if other == name {
            if let Some(b) = &bounds {
                view.set_bounds(rect(b)).map_err(|e| e.to_string())?;
                view.show().map_err(|e| e.to_string())?;
            } else {
                view.hide().map_err(|e| e.to_string())?;
            }
        } else {
            let _ = view.hide();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_hide_all<R: Runtime>(app: AppHandle<R>, webview: Webview<R>) -> Result<(), String> {
    allowed(&webview)?;
    for (name, view) in app.webviews() {
        if name.starts_with("browser-") {
            let _ = view.hide();
        }
    }
    Ok(())
}

#[tauri::command]
pub async fn browser_go<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, id: String, action: String) -> Result<(), String> {
    allowed(&webview)?;
    let view = app.get_webview(&label(&id)?).ok_or("that tab is closed")?;
    match action.as_str() {
        "back" => view.eval("history.back()"),
        "forward" => view.eval("history.forward()"),
        "reload" => view.reload(),
        "stop" => view.eval("window.stop()"),
        _ => return Err("unknown action".into()),
    }
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn browser_close<R: Runtime>(app: AppHandle<R>, webview: Webview<R>, id: String) -> Result<(), String> {
    allowed(&webview)?;
    if let Some(view) = app.get_webview(&label(&id)?) {
        view.close().map_err(|e| e.to_string())?;
    }
    Ok(())
}
