use super::{NEXT, PREVIOUS, TOGGLE};
use crate::tray_player::Snapshot;
use std::mem::size_of;
use windows::Win32::{
    Foundation::HWND,
    Graphics::Gdi::*,
    UI::{
        HiDpi::{GetDpiForWindow, GetSystemMetricsForDpi},
        Shell::*,
        WindowsAndMessaging::*,
    },
};

pub(super) struct Bitmap(pub(super) HBITMAP);

impl Bitmap {
    pub(super) fn new(width: u32, height: u32) -> Option<(Self, *mut [u8])> {
        let info = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: width as i32,
                biHeight: -(height as i32),
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut bits = std::ptr::null_mut();
        let bitmap =
            unsafe { CreateDIBSection(None, &info, DIB_RGB_COLORS, &mut bits, None, 0) }.ok()?;
        Some((
            Self(bitmap),
            std::ptr::slice_from_raw_parts_mut(bits.cast(), (width * height * 4) as usize),
        ))
    }
}

impl Drop for Bitmap {
    fn drop(&mut self) {
        let _ = unsafe { DeleteObject(self.0.into()) };
    }
}

struct Icon(HICON);
impl Drop for Icon {
    fn drop(&mut self) {
        let _ = unsafe { DestroyIcon(self.0) };
    }
}

enum Transport {
    Previous,
    Play,
    Pause,
    Next,
}

pub(super) fn window_dpi(hwnd: HWND) -> u32 {
    unsafe { GetDpiForWindow(hwnd) }.max(96)
}

fn transport_icon(glyph: Transport, width: u32, height: u32) -> Option<Icon> {
    let (bitmap, pixels) = Bitmap::new(width, height)?;
    let pixels = unsafe { &mut *pixels };
    pixels.fill(0);
    for row in 0..height {
        let y = row * 16 / height;
        for column in 0..width {
            let x = column * 16 / width;
            if !(3..13).contains(&y) || !(2..14).contains(&x) {
                continue;
            }
            let triangle =
                |x: u32| (2..=12).contains(&x) && (y as i32 * 2 - 15).unsigned_abs() <= 12 - x;
            let filled = match glyph {
                Transport::Previous => x <= 3 || (x >= 6 && triangle(15 - x)),
                Transport::Play => x >= 4 && triangle(x - 2),
                Transport::Pause => (4..=6).contains(&x) || (9..=11).contains(&x),
                Transport::Next => x >= 12 || (x <= 9 && triangle(x + 3)),
            };
            if filled {
                let offset = ((row * width + column) * 4) as usize;
                pixels[offset..offset + 4].copy_from_slice(&[145, 133, 118, 255]);
            }
        }
    }
    let mask_bytes = vec![0u8; (width.div_ceil(16) * 2 * height) as usize];
    let mask = Bitmap(unsafe {
        CreateBitmap(
            width as i32,
            height as i32,
            1,
            1,
            Some(mask_bytes.as_ptr().cast()),
        )
    });
    if mask.0.is_invalid() {
        return None;
    }
    unsafe {
        CreateIconIndirect(&ICONINFO {
            fIcon: true.into(),
            hbmColor: bitmap.0,
            hbmMask: mask.0,
            ..Default::default()
        })
    }
    .ok()
    .map(Icon)
}

pub(super) struct PlaybackIcons {
    previous: Icon,
    play: Icon,
    pause: Icon,
    next: Icon,
}

impl PlaybackIcons {
    pub(super) fn new(hwnd: HWND) -> Option<Self> {
        let dpi = window_dpi(hwnd);
        let width = unsafe { GetSystemMetricsForDpi(SM_CXICON, dpi) }.max(16) as u32;
        let height = unsafe { GetSystemMetricsForDpi(SM_CYICON, dpi) }.max(16) as u32;
        Some(Self {
            previous: transport_icon(Transport::Previous, width, height)?,
            play: transport_icon(Transport::Play, width, height)?,
            pause: transport_icon(Transport::Pause, width, height)?,
            next: transport_icon(Transport::Next, width, height)?,
        })
    }

    pub(super) fn buttons(&self, track: &Snapshot) -> [THUMBBUTTON; 3] {
        let button = |id, icon: &Icon, label: &str| {
            let mut button = THUMBBUTTON {
                dwMask: THB_ICON | THB_TOOLTIP | THB_FLAGS,
                iId: id,
                hIcon: icon.0,
                dwFlags: if track.id.is_some() {
                    THBF_ENABLED
                } else {
                    THBF_HIDDEN
                },
                ..Default::default()
            };
            for (target, code) in button.szTip.iter_mut().zip(label.encode_utf16()) {
                *target = code;
            }
            button
        };
        let (toggle, label) = if track.playing {
            (&self.pause, "暂停")
        } else {
            (&self.play, "播放")
        };
        [
            button(PREVIOUS, &self.previous, "上一首"),
            button(TOGGLE, toggle, label),
            button(NEXT, &self.next, "下一首"),
        ]
    }
}
