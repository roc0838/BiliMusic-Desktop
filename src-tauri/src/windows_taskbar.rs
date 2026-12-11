use crate::{desktop_media, tray_player::Snapshot};
use graphics::{Bitmap, PlaybackIcons, window_dpi};
use image::DynamicImage;
use proxy::CoverPreview;
use std::cell::RefCell;
use tauri::{AppHandle, Manager};
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
        UI::{Shell::*, WindowsAndMessaging::*},
    },
    core::w,
};

mod graphics;
mod proxy;
mod thumbnail;

const SUBCLASS_ID: usize = 0x424D;
const PREVIOUS: u32 = 0x4241;
const TOGGLE: u32 = 0x4242;
const NEXT: u32 = 0x4243;

thread_local! {
    static PREVIEW: RefCell<Option<TaskbarPlayer>> = const { RefCell::new(None) };
}

struct TaskbarPlayer {
    app: AppHandle,
    hwnd: HWND,
    button_created: u32,
    toolbar: Option<ITaskbarList4>,
    main_buttons_added: bool,
    cover_preview: Option<CoverPreview>,
    thumbnail_dirty: bool,
    artwork_request: Option<tauri::async_runtime::JoinHandle<()>>,
    artwork_revision: u64,
    artwork: Option<DynamicImage>,
    logo: Option<DynamicImage>,
    track: Snapshot,
}

pub fn initialize(app: &AppHandle) {
    let Some(hwnd) = app
        .get_webview_window("main")
        .and_then(|window| window.hwnd().ok())
    else {
        return;
    };
    // Tauri creates and owns the HWND. All Shell and DWM calls stay on its UI thread.
    let button_created = unsafe { RegisterWindowMessageW(w!("TaskbarButtonCreated")) };
    let refresh_toolbar = unsafe { RegisterWindowMessageW(w!("BiliMusic.RefreshTaskbarToolbar")) };
    if button_created == 0
        || refresh_toolbar == 0
        || !unsafe {
            SetWindowSubclass(
                hwnd,
                Some(window_message),
                SUBCLASS_ID,
                refresh_toolbar as usize,
            )
        }
        .as_bool()
    {
        return;
    }
    let player = TaskbarPlayer {
        app: app.clone(),
        hwnd,
        button_created,
        toolbar: None,
        main_buttons_added: false,
        cover_preview: None,
        thumbnail_dirty: false,
        artwork_request: None,
        artwork_revision: 0,
        artwork: None,
        logo: thumbnail::decode_artwork(include_bytes!("../icons/128x128.png")),
        track: Snapshot::default(),
    };
    PREVIEW.with(|preview| preview.replace(Some(player)));
}

pub fn update(track: &Snapshot) {
    with_player(|player| {
        let presence_changed = player.track.id.is_some() != track.id.is_some();
        let buttons_changed = presence_changed || player.track.playing != track.playing;
        let artwork_changed = player.track.cover_url != track.cover_url || presence_changed;
        let thumbnail_changed = artwork_changed || player.track.theme != track.theme;
        player.track = track.clone();
        if buttons_changed {
            player.update_toolbar();
        }
        if artwork_changed {
            player.load_artwork();
        }
        player.thumbnail_dirty |= thumbnail_changed;
    });
}

fn with_player<T>(action: impl FnOnce(&mut TaskbarPlayer) -> T) -> Option<T> {
    let (result, thumbnail) = PREVIEW.with(|state| {
        let mut state = state.try_borrow_mut().ok()?;
        let player = state.as_mut()?;
        let result = action(player);
        let thumbnail = if std::mem::take(&mut player.thumbnail_dirty) {
            player.cover_preview.as_ref().map(CoverPreview::hwnd)
        } else {
            None
        };
        Some((result, thumbnail))
    })?;
    // DWM can request the bitmap as soon as it is invalidated.
    if let Some(hwnd) = thumbnail {
        proxy::invalidate_thumbnail(hwnd);
    }
    Some(result)
}

unsafe extern "system" fn window_message(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    refresh_toolbar: usize,
) -> LRESULT {
    let handled = match message {
        WM_NCDESTROY => {
            let _ = unsafe { RemoveWindowSubclass(hwnd, Some(window_message), SUBCLASS_ID) };
            PREVIEW.with(|preview| drop(preview.try_borrow_mut().ok().and_then(|mut p| p.take())));
            false
        }
        WM_SHOWWINDOW if lparam.0 == 0 => {
            // ShowWindow sends this before changing visibility.
            let _ =
                unsafe { PostMessageW(Some(hwnd), refresh_toolbar as u32, WPARAM(0), LPARAM(0)) };
            false
        }
        message if message == refresh_toolbar as u32 => {
            with_player(TaskbarPlayer::update_toolbar);
            true
        }
        _ => with_player(|player| player.handle_message(message, wparam)).unwrap_or(false),
    };
    if handled {
        return LRESULT(0);
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

impl TaskbarPlayer {
    fn handle_message(&mut self, message: u32, wparam: WPARAM) -> bool {
        match message {
            message if message == self.button_created => {
                // Explorer can recreate the taskbar button while the main window stays alive.
                self.reset_toolbar();
                self.update_toolbar();
                true
            }
            WM_DPICHANGED => {
                self.update_toolbar();
                self.thumbnail_dirty = true;
                false
            }
            WM_COMMAND => self.handle_button(wparam),
            _ => false,
        }
    }

    fn handle_button(&self, wparam: WPARAM) -> bool {
        if ((wparam.0 >> 16) & 0xffff) as u32 != THBN_CLICKED {
            return false;
        }
        let action = match (wparam.0 & 0xffff) as u32 {
            PREVIOUS => "previous",
            TOGGLE => "toggle",
            NEXT => "next",
            _ => return false,
        };
        if self.track.id.is_some() {
            let _ = desktop_media::emit_action(&self.app, action, 0.);
        }
        true
    }

    fn reset_toolbar(&mut self) {
        self.cover_preview = None;
        self.toolbar = None;
        self.main_buttons_added = false;
    }

    fn update_toolbar(&mut self) {
        if !unsafe { IsWindowVisible(self.hwnd) }.as_bool() {
            self.cover_preview = None;
            return;
        }
        let has_track = self.track.id.is_some();
        if !has_track {
            self.cover_preview = None;
            if !self.main_buttons_added {
                return;
            }
        }
        if self.toolbar.is_none() {
            self.toolbar = create_toolbar();
        }
        let Some(toolbar) = &self.toolbar else {
            return;
        };
        let Some(icons) = PlaybackIcons::new(self.hwnd) else {
            return;
        };
        let buttons = icons.buttons(&self.track);
        if let Some(preview) = &self.cover_preview {
            if preview.update_buttons(&buttons).is_ok() {
                return;
            }
            self.cover_preview = None;
        }
        if has_track && let Ok(preview) = CoverPreview::register(toolbar, self.hwnd, &buttons) {
            self.cover_preview = Some(preview);
            self.thumbnail_dirty = true;
            return;
        }
        // Use regular window thumbnails and keep the controls if tab registration fails.
        if self.main_buttons_added
            && unsafe { toolbar.ThumbBarUpdateButtons(self.hwnd, &buttons) }.is_ok()
        {
            return;
        }
        self.main_buttons_added =
            unsafe { toolbar.ThumbBarAddButtons(self.hwnd, &buttons) }.is_ok();
    }

    fn load_artwork(&mut self) {
        self.artwork = None;
        if let Some(request) = self.artwork_request.take() {
            request.abort();
        }
        self.artwork_revision = self.artwork_revision.wrapping_add(1);
        let revision = self.artwork_revision;
        let Some(url) = self
            .track
            .cover_url
            .clone()
            .filter(|_| self.track.id.is_some())
        else {
            return;
        };
        let app = self.app.clone();
        self.artwork_request = Some(tauri::async_runtime::spawn(async move {
            let Some(artwork) = thumbnail::fetch_artwork(&url).await else {
                return;
            };
            let _ = app.run_on_main_thread(move || {
                with_player(|player| {
                    if player.artwork_revision == revision {
                        player.artwork = Some(artwork);
                        player.thumbnail_dirty = true;
                    }
                });
            });
        }));
    }

    fn thumbnail(&self, max_width: u32, max_height: u32) -> Option<Bitmap> {
        let (side, pixels) = thumbnail::render(
            max_width,
            max_height,
            window_dpi(self.hwnd),
            self.artwork.as_ref(),
            self.logo.as_ref(),
            self.track.theme == "dark",
        )?;
        let (bitmap, bits) = Bitmap::new(side, side)?;
        unsafe { &mut *bits }.copy_from_slice(&pixels);
        Some(bitmap)
    }
}

fn create_toolbar() -> Option<ITaskbarList4> {
    let toolbar: ITaskbarList4 =
        unsafe { CoCreateInstance(&TaskbarList, None, CLSCTX_INPROC_SERVER) }.ok()?;
    unsafe { toolbar.HrInit() }.ok()?;
    Some(toolbar)
}

impl Drop for TaskbarPlayer {
    fn drop(&mut self) {
        if let Some(request) = self.artwork_request.take() {
            request.abort();
        }
    }
}
