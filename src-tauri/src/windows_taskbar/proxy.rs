use super::{PREVIEW, SUBCLASS_ID, TaskbarPlayer};
use std::mem::size_of;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        Graphics::Dwm::*,
        UI::{Shell::*, WindowsAndMessaging::*},
    },
    core::{Error, Result, w},
};

pub(super) struct CoverPreview {
    hwnd: HWND,
    taskbar: ITaskbarList4,
    registered: bool,
}

impl CoverPreview {
    pub(super) fn register(
        taskbar: &ITaskbarList4,
        main: HWND,
        buttons: &[THUMBBUTTON],
    ) -> Result<Self> {
        let mut preview = Self {
            hwnd: create_window()?,
            taskbar: taskbar.clone(),
            registered: false,
        };
        enable_custom_thumbnail(preview.hwnd)?;
        sync_window_icons(main, preview.hwnd);
        unsafe { taskbar.RegisterTab(preview.hwnd, main) }?;
        preview.registered = true;
        unsafe {
            taskbar.SetTabOrder(preview.hwnd, HWND::default())?;
            taskbar.SetTabActive(preview.hwnd, main, 0)?;
            taskbar.SetTabProperties(preview.hwnd, STPF_USEAPPPEEKALWAYS)?;
            taskbar.ThumbBarAddButtons(preview.hwnd, buttons)?;
        }
        Ok(preview)
    }

    pub(super) fn update_buttons(&self, buttons: &[THUMBBUTTON]) -> Result<()> {
        unsafe { self.taskbar.ThumbBarUpdateButtons(self.hwnd, buttons) }
    }

    pub(super) fn hwnd(&self) -> HWND {
        self.hwnd
    }
}

pub(super) fn invalidate_thumbnail(hwnd: HWND) {
    let _ = unsafe { DwmInvalidateIconicBitmaps(hwnd) };
}

impl Drop for CoverPreview {
    fn drop(&mut self) {
        let _ = unsafe { RemoveWindowSubclass(self.hwnd, Some(window_message), SUBCLASS_ID) };
        if self.registered {
            let _ = unsafe { self.taskbar.UnregisterTab(self.hwnd) };
        }
        let _ = unsafe { DestroyWindow(self.hwnd) };
    }
}

fn create_window() -> Result<HWND> {
    // The tab needs a top-level HWND. A hidden tool window stays out of Alt+Tab.
    let hwnd = unsafe {
        CreateWindowExW(
            WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE,
            w!("STATIC"),
            w!("BiliMusic"),
            WS_POPUP | WS_CAPTION | WS_SYSMENU,
            0,
            0,
            1,
            1,
            None,
            None,
            None,
            None,
        )
    }?;
    if unsafe { SetWindowSubclass(hwnd, Some(window_message), SUBCLASS_ID, 0) }.as_bool() {
        return Ok(hwnd);
    }
    let error = Error::from_thread();
    let _ = unsafe { DestroyWindow(hwnd) };
    Err(error)
}

fn sync_window_icons(main: HWND, proxy: HWND) {
    for (kind, class_index) in [(ICON_SMALL, GCLP_HICONSM), (ICON_BIG, GCLP_HICON)] {
        let kind_param = Some(WPARAM(kind as usize));
        let mut icon = unsafe { SendMessageW(main, WM_GETICON, kind_param, None) }.0;
        if icon == 0 && kind == ICON_SMALL {
            let small2 = Some(WPARAM(ICON_SMALL2 as usize));
            icon = unsafe { SendMessageW(main, WM_GETICON, small2, None) }.0;
        }
        if icon == 0 {
            #[cfg(target_pointer_width = "64")]
            {
                icon = unsafe { GetClassLongPtrW(main, class_index) } as isize;
            }
            #[cfg(target_pointer_width = "32")]
            {
                icon = unsafe { GetClassLongW(main, class_index) } as isize;
            }
        }
        if icon != 0 {
            // The proxy borrows the icon from the main window or its class.
            unsafe { SendMessageW(proxy, WM_SETICON, kind_param, Some(LPARAM(icon))) };
        }
    }
}

fn enable_custom_thumbnail(hwnd: HWND) -> Result<()> {
    let enabled = 1i32;
    for attribute in [DWMWA_HAS_ICONIC_BITMAP, DWMWA_FORCE_ICONIC_REPRESENTATION] {
        unsafe {
            DwmSetWindowAttribute(
                hwnd,
                attribute,
                (&raw const enabled).cast(),
                size_of::<i32>() as u32,
            )
        }?;
    }
    Ok(())
}

unsafe extern "system" fn window_message(
    hwnd: HWND,
    message: u32,
    wparam: WPARAM,
    lparam: LPARAM,
    _: usize,
    _: usize,
) -> LRESULT {
    if message == WM_NCDESTROY {
        let _ = unsafe { RemoveWindowSubclass(hwnd, Some(window_message), SUBCLASS_ID) };
    } else if PREVIEW.with(|state| {
        let Ok(state) = state.try_borrow() else {
            return false;
        };
        let Some(player) = state.as_ref() else {
            return false;
        };
        player.cover_preview.as_ref().is_some_and(|preview| {
            preview.hwnd == hwnd && preview.handle_message(player, message, (wparam, lparam))
        })
    }) || matches!(message, WM_CLOSE | WM_SYSCOMMAND)
    {
        return LRESULT(0);
    }
    unsafe { DefSubclassProc(hwnd, message, wparam, lparam) }
}

impl CoverPreview {
    fn handle_message(
        &self,
        player: &TaskbarPlayer,
        message: u32,
        (wparam, lparam): (WPARAM, LPARAM),
    ) -> bool {
        match message {
            WM_DWMSENDICONICTHUMBNAIL => self.send_thumbnail(player, lparam),
            WM_COMMAND => player.handle_button(wparam),
            WM_ACTIVATE if (wparam.0 & 0xffff) as u32 != WA_INACTIVE => {
                Self::show_main_window(player);
                true
            }
            WM_CLOSE | WM_SYSCOMMAND => {
                let command = if message == WM_CLOSE {
                    SC_CLOSE
                } else {
                    (wparam.0 & 0xfff0) as u32
                };
                match command {
                    SC_RESTORE => Self::show_main_window(player),
                    SC_CLOSE => {
                        let _ = unsafe {
                            PostMessageW(Some(player.hwnd), WM_CLOSE, WPARAM(0), LPARAM(0))
                        };
                    }
                    _ => {}
                }
                true
            }
            _ => false,
        }
    }

    fn send_thumbnail(&self, player: &TaskbarPlayer, lparam: LPARAM) -> bool {
        let width = ((lparam.0 >> 16) & 0xffff) as u32;
        let height = (lparam.0 & 0xffff) as u32;
        player
            .thumbnail(width, height)
            .is_some_and(|bitmap| unsafe { DwmSetIconicThumbnail(self.hwnd, bitmap.0, 0) }.is_ok())
    }

    fn show_main_window(player: &TaskbarPlayer) {
        let app = player.app.clone();
        tauri::async_runtime::spawn(async move {
            let main = app.clone();
            let _ = app.run_on_main_thread(move || crate::show_main_window(&main));
        });
    }
}
