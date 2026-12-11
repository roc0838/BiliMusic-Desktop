use image::{DynamicImage, ImageReader, Limits};
use std::{io::Cursor, time::Duration};

const ARTWORK_LIMIT: usize = 4 * 1024 * 1024;

pub(super) fn render(
    max_width: u32,
    max_height: u32,
    dpi: u32,
    artwork: Option<&DynamicImage>,
    logo: Option<&DynamicImage>,
    dark: bool,
) -> Option<(u32, Vec<u8>)> {
    // Keep the same square canvas when a cover replaces the loading placeholder.
    let side = max_width.min(max_height).min(176 * dpi / 96);
    if side == 0 {
        return None;
    }
    let background = if dark {
        [40, 29, 14, 255]
    } else {
        [250, 246, 243, 255]
    };
    let mut pixels = background.repeat((side * side) as usize);

    if let Some(image) = artwork.or(logo) {
        let extent = if artwork.is_some() {
            side - 2 * (side / 20)
        } else {
            (side / 2).max(1)
        };
        let scaled = image.thumbnail(extent, extent).into_rgba8();
        let x = (side - scaled.width()) / 2;
        let y = (side - scaled.height()) / 2;
        for (column, row, pixel) in scaled.enumerate_pixels() {
            let offset = (((y + row) * side + x + column) * 4) as usize;
            let alpha = u16::from(pixel[3]);
            for channel in 0..3 {
                // A 32-bit top-down DIB stores channels in BGRA order.
                pixels[offset + channel] = ((u16::from(pixel[2 - channel]) * alpha
                    + u16::from(background[channel]) * (255 - alpha))
                    / 255) as u8;
            }
        }
    }
    Some((side, pixels))
}

pub(super) async fn fetch_artwork(raw_url: &str) -> Option<DynamicImage> {
    let url = reqwest::Url::parse(raw_url).ok()?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return None;
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(6))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .ok()?;
    let bilibili_cover = url
        .domain()
        .is_some_and(|host| host.ends_with(".hdslb.com"));
    let mut request = client.get(url);
    if bilibili_cover {
        request = request.header(reqwest::header::REFERER, "https://www.bilibili.com/");
    }
    let mut response = request.send().await.ok()?.error_for_status().ok()?;
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > ARTWORK_LIMIT {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    decode_artwork(&bytes)
}

pub(super) fn decode_artwork(bytes: &[u8]) -> Option<DynamicImage> {
    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    let mut limits = Limits::default();
    limits.max_image_width = Some(4096);
    limits.max_image_height = Some(4096);
    limits.max_alloc = Some(64 * 1024 * 1024);
    reader.limits(limits);
    let image = reader.decode().ok()?;
    Some(image.thumbnail(256, 256))
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};

    fn solid(width: u32, height: u32) -> DynamicImage {
        RgbaImage::from_pixel(width, height, Rgba([230, 47, 10, 255])).into()
    }

    #[test]
    fn loading_and_loaded_artwork_fit_the_same_dwm_bounds() {
        let logo = solid(64, 64);
        let cover = solid(192, 108);
        for (width, height, dpi, expected) in [
            (260, 130, 144, 130),
            (90, 200, 192, 90),
            (300, 300, 96, 176),
            (900, 900, 192, 352),
            (12, 12, 96, 12),
        ] {
            for artwork in [None, Some(&cover), Some(&logo)] {
                let (side, pixels) =
                    render(width, height, dpi, artwork, Some(&logo), true).unwrap();
                assert_eq!(side, expected);
                assert_eq!(pixels.len(), (expected * expected * 4) as usize);
            }
        }
        assert!(render(200, 0, 96, None, Some(&logo), true).is_none());
    }

    #[test]
    fn landscape_artwork_is_centered_and_keeps_its_aspect_ratio() {
        let cover = solid(200, 100);
        let (side, pixels) = render(100, 100, 96, Some(&cover), None, false).unwrap();
        let px = |x, y| {
            let start = ((y * side + x) * 4) as usize;
            &pixels[start..start + 4]
        };
        let background = [250, 246, 243, 255];
        let artwork = [10, 47, 230, 255];
        assert_eq!(px(5, 26), background);
        assert_eq!(px(5, 27), artwork);
        assert_eq!(px(94, 71), artwork);
        assert_eq!(px(95, 71), background);
        assert_eq!(px(94, 72), background);
    }
}
