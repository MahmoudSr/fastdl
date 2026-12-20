//! fastdl's windows: the main window, and the small "New download" window that asks about a
//! download sent from the browser.
//!
//! The confirm window is its own small window (like IDM's) so that answering it never pulls the
//! main window out of the tray or in front of your browser. It is made when a download needs an
//! answer and closed once nothing is waiting any more.
//!
//! Both windows are built here, in code, so they share one WebView2 profile with the same
//! browser arguments: WebView2 refuses to open a second window on the same profile with
//! different ones (and in portable mode the profile lives next to the exe).

use crate::engine::Engine;
use crate::storage::Storage;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering::Relaxed};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, PhysicalPosition, PhysicalSize, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder, Window, WindowEvent};

/// Labels of confirm windows start with this (capabilities/default.json allows "confirm-*").
pub const CONFIRM_PREFIX: &str = "confirm-";

/// Give a window fastdl's shared WebView2 profile and browser arguments.
pub fn with_profile<'a, R: Runtime, M: Manager<R>>(b: WebviewWindowBuilder<'a, R, M>, storage: &Storage) -> WebviewWindowBuilder<'a, R, M> {
    let b = b.additional_browser_args(crate::storage::WEBVIEW_ARGS);
    match &storage.webview_dir {
        Some(dir) => b.data_directory(dir.clone()),
        None => b,
    }
}

// ---------- The main window ----------
// A window costs about 75 MB, nearly all of it WebView2, even while hidden. fastdl spends most of
// its time in the tray, so there the window is closed for real and made again when you open it.
// Downloads don't notice: the engine doesn't need a window.

/// Labels of main windows start with this (capabilities/default.json allows "main-*"). Each one
/// gets a fresh label, so a window still closing is never mistaken for the new one.
pub const MAIN_PREFIX: &str = "main-";

/// How long a window closed to the tray stays in memory, so opening it again right away is instant.
const PARK_TIME: Duration = Duration::from_secs(10);

/// A new window shows itself once its page is drawn (no white flash, no jump to mini view).
/// If the page doesn't get that far, show the window anyway after this long.
const SHOW_ANYWAY: Duration = Duration::from_secs(3);

/// Where the window was when it closed.
#[derive(Clone, Copy)]
struct Place { pos: PhysicalPosition<i32>, size: PhysicalSize<u32>, maximized: bool }

pub struct MainWindow {
    /// Never lock this on the main thread: making a window, which holds it, waits for that thread.
    current: Mutex<Option<WebviewWindow>>,
    place: Mutex<Option<Place>>,
    made: AtomicU32,
    /// Counts how often the window was asked for, so a parked window that was opened again is kept.
    opened: AtomicU64,
    /// The newest window's page has drawn itself (or the window was closed before it could).
    ready: AtomicBool,
    /// False once you closed the window with "Keep running in the tray" off.
    keep_running: AtomicBool,
    /// What the window was showing (filters, mini view): the page's own business, kept for the next one.
    pub view: Mutex<serde_json::Value>,
}

impl Default for MainWindow {
    fn default() -> Self {
        MainWindow {
            current: Mutex::default(), place: Mutex::default(), made: AtomicU32::new(0),
            opened: AtomicU64::new(0), ready: AtomicBool::new(false), keep_running: AtomicBool::new(true), view: Mutex::default(),
        }
    }
}

impl MainWindow {
    /// With no window left, stay in the tray?
    pub fn keeps_running(&self) -> bool { self.keep_running.load(Relaxed) }
}

/// Open the main window, or bring it forward. Returns at once; callable from any thread.
pub fn show_main(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || {
        let state = app.state::<MainWindow>();
        let mut current = state.current.lock().unwrap();
        state.opened.fetch_add(1, Relaxed);
        state.keep_running.store(true, Relaxed);
        // It may be gone already (closed with "Keep running in the tray" off).
        if let Some(w) = current.as_ref().filter(|w| app.get_webview_window(w.label()).is_some()) {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
            return;
        }
        match make_main(&app, &state) {
            Ok(w) => {
                *current = Some(w.clone());
                drop(current);
                std::thread::spawn(move || {
                    std::thread::sleep(SHOW_ANYWAY);
                    let ready = app.state::<MainWindow>().ready.load(Relaxed);
                    if !ready { let _ = w.show(); }
                });
            }
            Err(e) => eprintln!("fastdl: couldn't open the window: {e}"),
        }
    });
}

fn make_main(app: &AppHandle, state: &MainWindow) -> tauri::Result<WebviewWindow> {
    let mut config = app.config().app.windows.iter().find(|w| w.label == "main").cloned().expect("\"main\" window in tauri.conf.json");
    config.label = format!("{MAIN_PREFIX}{}", state.made.fetch_add(1, Relaxed));
    state.ready.store(false, Relaxed);
    let w = with_profile(WebviewWindowBuilder::from_config(app, &config)?, &app.state::<Storage>()).visible(false).build()?;
    let place = *state.place.lock().unwrap(); // unlocked again here: the main thread locks it too
    if let Some(p) = place {
        // Only where you can still reach it: that monitor may be gone.
        let on_screen = w.available_monitors()?.iter().any(|m| {
            let (o, s) = (m.position(), m.size());
            let x = p.pos.x + p.size.width as i32 / 2;
            x >= o.x && x < o.x + s.width as i32 && p.pos.y >= o.y - 10 && p.pos.y < o.y + s.height as i32 - 40
        });
        if p.maximized {
            if on_screen { w.set_position(p.pos)?; }
            w.maximize()?;
        } else {
            w.set_size(p.size)?;
            if on_screen { w.set_position(p.pos)?; } else { w.center()?; }
        }
    }
    Ok(w)
}

/// The page has drawn itself: show the window (see SHOW_ANYWAY).
pub fn main_ready(window: &WebviewWindow) {
    // Already true: you closed it before it was drawn, so it must not pop up again.
    if window.state::<MainWindow>().ready.swap(true, Relaxed) { return; }
    let _ = window.show();
    let _ = window.set_focus();
}

/// Close the main window to the tray: hide it now, free its memory soon after.
pub fn park_main(app: &AppHandle, label: &str) {
    let Some(w) = app.get_webview_window(label) else { return };
    let state = app.state::<MainWindow>();
    let opened = state.opened.load(Relaxed);
    state.ready.store(true, Relaxed);
    if !w.is_minimized().unwrap_or(false) {
        if let (Ok(pos), Ok(size), Ok(maximized)) = (w.outer_position(), w.inner_size(), w.is_maximized()) {
            *state.place.lock().unwrap() = Some(Place { pos, size, maximized });
        }
    }
    let _ = w.hide();
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(PARK_TIME);
        let state = app.state::<MainWindow>();
        let mut current = state.current.lock().unwrap();
        if state.opened.load(Relaxed) != opened { return; } // opened again meanwhile
        if let Some(w) = current.take() { let _ = w.destroy(); }
    });
}

/// You closed the main window and don't want fastdl in the tray: quit once no window is left
/// (a New download window may still be waiting for an answer).
pub fn quit_with_last_window(app: &AppHandle) { app.state::<MainWindow>().keep_running.store(false, Relaxed); }

// ---------- The New download window ----------

/// The confirm window, if one is open. Each new one gets a fresh label ("confirm-0", "confirm-1"…),
/// so a window that is still closing can never be mistaken for the one that should show.
#[derive(Default)]
pub struct ConfirmWindow {
    current: Mutex<Option<WebviewWindow>>,
    made: AtomicU32,
}

/// A download from the browser waits for an answer: show the confirm window, making it if needed.
/// Must not be called on the main thread (building a window waits for it); the bridge calls it
/// from its own thread.
pub fn show_confirm(app: &AppHandle) {
    let state = app.state::<ConfirmWindow>();
    let mut current = state.current.lock().unwrap();
    if let Some(w) = current.as_ref() {
        // Already open: it picks up the new download by itself (from the "item" event).
        let _ = w.unminimize();
        let _ = w.show();
        return;
    }
    let label = format!("{CONFIRM_PREFIX}{}", state.made.fetch_add(1, Relaxed));
    let storage = app.state::<Storage>();
    let builder = with_profile(WebviewWindowBuilder::new(app, &label, WebviewUrl::App("confirm.html".into())), &storage)
        .title("New download - fastdl")
        .inner_size(480.0, 330.0)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        // Above the browser you just clicked in, even though fastdl itself is in the background.
        .always_on_top(true)
        .center()
        .focused(true);
    match builder.build() {
        Ok(w) => *current = Some(w),
        Err(e) => {
            // Shouldn't happen; if it does, the download is still in the list (paused after a restart).
            eprintln!("fastdl: couldn't open the New download window: {e}");
        }
    }
}

/// Close the confirm window, unless a download (maybe one that just arrived) still waits for an
/// answer. Returns whether it closed. Shares the lock with `show_confirm`, so a download that
/// arrives while the window closes always gets a new window.
pub fn close_confirm_if_done(app: &AppHandle, engine: &Engine) -> bool {
    let state = app.state::<ConfirmWindow>();
    let mut current = state.current.lock().unwrap();
    if engine.has_pending() { return false; }
    if let Some(w) = current.take() { let _ = w.destroy(); }
    true
}

/// The confirm window's X (or Alt+F4) means Cancel for the download it shows, like Esc.
/// The page answers, then asks to be closed when nothing else is waiting.
pub fn on_window_event(window: &Window, event: &WindowEvent) {
    if !window.label().starts_with(CONFIRM_PREFIX) { return; }
    if let WindowEvent::CloseRequested { api, .. } = event {
        api.prevent_close();
        let _ = window.emit_to(window.label(), "confirm-cancel", ());
    }
}
