use crate::{
    infrastructure::{
        database::Database,
        plugins::{ApplicationRouteKind, application_service_route},
        providers::bilibili::BilibiliProvider,
    },
    plugin_runtime::PluginFailure,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use reqwest::{Client, Method, Url, redirect::Policy};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    io::SeekFrom,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    time::Duration,
};
use tauri::{Manager, WebviewWindow};
#[cfg(not(target_env = "ohos"))]
use tauri_plugin_opener::OpenerExt;
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};

#[cfg(any(desktop, target_os = "ios"))]
#[path = "plugin_clipboard.rs"]
pub mod clipboard;

const FILE_CHUNK: usize = 512 * 1024;
const HTTP_BODY: usize = 256 * 1024;
const HTTP_RESPONSE: usize = 768 * 1024;
pub(super) const ARTWORK_BODY_LIMIT: usize = 512 * 1024;

fn problem(code: &str, message: &str) -> PluginFailure {
    PluginFailure::new(code, message)
}
fn invalid() -> PluginFailure {
    problem("invalid_argument", "插件请求参数无效")
}
fn denied() -> PluginFailure {
    problem("permission_denied", "目标超出插件的授权范围")
}
fn io_error() -> PluginFailure {
    problem("internal", "无法访问所选文件")
}
fn upstream() -> PluginFailure {
    problem("upstream_error", "插件服务暂时不可用")
}

#[tauri::command]
pub async fn extension_open_external(
    window: WebviewWindow,
    url: String,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let parsed = Url::parse(&url).map_err(|_| invalid())?;
    if parsed.scheme() != "https"
        || parsed.host_str().is_none()
        || !parsed.username().is_empty()
        || parsed.password().is_some()
    {
        return Err(denied());
    }
    open_authorized_url(&window, &parsed).await
}

pub(super) async fn open_authorized_url(
    window: &WebviewWindow,
    url: &Url,
) -> Result<(), PluginFailure> {
    #[cfg(target_env = "ohos")]
    {
        use tauri::Manager;
        tauri_plugin_ohos_player::open_url(window.app_handle(), url.as_str())
            .await
            .map_err(|_| upstream())
    }
    #[cfg(not(target_env = "ohos"))]
    window
        .opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|_| upstream())
}
pub(super) fn main_window(window: &WebviewWindow) -> Result<(), PluginFailure> {
    if window.label() == "main" {
        Ok(())
    } else {
        Err(denied())
    }
}

fn public_address(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let [a, b, c, _] = ip.octets();
            (1..=223).contains(&a)
                && !ip.is_private()
                && !ip.is_loopback()
                && !ip.is_link_local()
                && !ip.is_documentation()
                && !ip.is_broadcast()
                && !(a == 100 && (64..=127).contains(&b))
                && !(a == 192 && b == 0 && c == 0)
                && !(a == 198 && matches!(b, 18 | 19))
        }
        IpAddr::V6(ip) => {
            let x = ip.segments();
            x[0] & 0xe000 == 0x2000
                && !(x[0] == 0x2001 && matches!(x[1], 0 | 0xdb8))
                && x[0] != 0x2002
        }
    }
}

fn covers(url: &Url, method: &Method, scope: &Value) -> bool {
    let path = url.path();
    let lower = path.to_ascii_lowercase();
    if url.scheme() != "https"
        || url.username() != ""
        || url.password().is_some()
        || url.fragment().is_some()
        || ["%25", "%2f", "%5c", "%2e"]
            .iter()
            .any(|segment| lower.contains(segment))
    {
        return false;
    }
    scope["allow"].as_array().into_iter().flatten().any(|row| {
        let Some(origin) = row["origin"]
            .as_str()
            .and_then(|value| Url::parse(value).ok())
        else {
            return false;
        };
        let Some(prefix) = row["pathPrefix"].as_str() else {
            return false;
        };
        let matches_path = if prefix.ends_with('/') {
            path.starts_with(prefix)
        } else {
            path == prefix
                || path
                    .strip_prefix(prefix)
                    .is_some_and(|tail| tail.starts_with('/'))
        };
        origin.origin() == url.origin()
            && matches_path
            && row["methods"]
                .as_array()
                .into_iter()
                .flatten()
                .any(|verb| verb.as_str() == Some(method.as_str()))
    })
}

pub(super) async fn protected_client(url: &Url) -> Result<Client, PluginFailure> {
    let host = url.domain().ok_or_else(denied)?;
    let port = url.port_or_known_default().ok_or_else(invalid)?;
    let addresses: Vec<SocketAddr> = tokio::time::timeout(
        Duration::from_secs(5),
        tokio::net::lookup_host((host, port)),
    )
    .await
    .map_err(|_| upstream())?
    .map_err(|_| upstream())?
    .collect();
    if addresses.is_empty()
        || addresses
            .iter()
            .any(|address| !public_address(address.ip()))
    {
        return Err(denied());
    }
    Client::builder()
        .no_proxy()
        .redirect(Policy::none())
        .timeout(Duration::from_secs(18))
        .connect_timeout(Duration::from_secs(5))
        .resolve_to_addrs(host, &addresses)
        .build()
        .map_err(|_| upstream())
}

fn numbered_cdn(host: &str, prefix: char, suffix: &str) -> bool {
    host.strip_prefix(prefix)
        .and_then(|host| host.strip_suffix(suffix))
        .is_some_and(|number| {
            !number.is_empty() && number.bytes().all(|byte| byte.is_ascii_digit())
        })
}

fn image_path(path: &str) -> bool {
    let path = path.to_ascii_lowercase();
    [".jpg", ".jpeg", ".png", ".webp"]
        .iter()
        .any(|suffix| path.ends_with(suffix))
}

fn artwork_cdn_target(input: &str, allow_original: bool) -> Option<(Url, bool)> {
    if input.len() > 2048 {
        return None;
    }
    let url = Url::parse(input).ok()?;
    if url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let host = url.domain()?;
    let path = url.path();
    let lower = path.to_ascii_lowercase();
    if ["%25", "%2f", "%5c", "%2e"]
        .iter()
        .any(|part| lower.contains(part))
    {
        return None;
    }
    let bilibili = numbered_cdn(host, 'i', ".hdslb.com")
        && url.query().is_none()
        && path.strip_prefix("/bfs/").is_some_and(|part| {
            let resource = part
                .strip_suffix("@160w.jpg")
                .or_else(|| part.strip_suffix("@320w.jpg"));
            resource
                .or(allow_original.then_some(part))
                .is_some_and(|image| !image.contains('@') && image_path(image))
        });
    let netease = numbered_cdn(host, 'p', ".music.126.net")
        && (matches!(url.query(), Some("param=160y160" | "param=320y320"))
            || (allow_original && url.query().is_none()))
        && image_path(path);
    let qq = host == "y.gtimg.cn"
        && url.query().is_none()
        && path
            .strip_prefix("/music/photo_new/T002R150x150M000")
            .or_else(|| path.strip_prefix("/music/photo_new/T002R300x300M000"))
            .and_then(|part| part.strip_suffix(".jpg"))
            .is_some_and(|key| {
                !key.is_empty()
                    && key
                        .bytes()
                        .all(|byte| byte.is_ascii_alphanumeric() || byte == b'_')
            });
    (bilibili || netease || qq).then_some((url, bilibili))
}

pub(super) struct ArtworkRequest {
    pub url: Url,
    pub public_image: bool,
    bilibili: bool,
}

pub(super) fn artwork_request(source: &str, scope: Option<&Value>) -> Option<ArtworkRequest> {
    // The unscoped API only accepts thumbnail variants. Scoped public originals can be
    // shared once the caller's grant has been checked.
    let public = artwork_cdn_target(source, scope.is_some());
    let bilibili = public.as_ref().is_some_and(|(_, bilibili)| *bilibili);
    let public_image = public.is_some();
    let url = if let Some(scope) = scope {
        let url = Url::parse(source).ok()?;
        if source.len() > 2048 || !covers(&url, &Method::GET, scope) {
            return None;
        }
        url
    } else {
        public?.0
    };
    Some(ArtworkRequest {
        url,
        public_image,
        bilibili,
    })
}

pub(super) async fn fetch_artwork(target: ArtworkRequest) -> Option<Vec<u8>> {
    let ArtworkRequest { url, bilibili, .. } = target;
    let client = protected_client(&url).await.ok()?;
    let mut request = client.get(url).timeout(Duration::from_secs(5));
    if bilibili {
        request = request.header(reqwest::header::REFERER, "https://www.bilibili.com/");
    }
    let mut response = request.send().await.ok()?;
    if !response.status().is_success()
        || response
            .content_length()
            .is_some_and(|size| size > ARTWORK_BODY_LIMIT as u64)
    {
        return None;
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        if bytes.len() + chunk.len() > ARTWORK_BODY_LIMIT {
            return None;
        }
        bytes.extend_from_slice(&chunk);
    }
    Some(bytes)
}

#[tauri::command]
pub async fn extension_http(
    window: WebviewWindow,
    input: Value,
    scope: Value,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let url = Url::parse(input["url"].as_str().ok_or_else(invalid)?).map_err(|_| invalid())?;
    let method = Method::from_bytes(input["method"].as_str().ok_or_else(invalid)?.as_bytes())
        .map_err(|_| invalid())?;
    if !matches!(
        method,
        Method::GET | Method::HEAD | Method::POST | Method::PUT | Method::PATCH | Method::DELETE
    ) || !covers(&url, &method, &scope)
    {
        return Err(denied());
    }
    let client = protected_client(&url).await?;
    let mut request = client.request(method, url);
    if let Some(headers) = input["headers"].as_object() {
        for (name, value) in headers {
            match name.to_ascii_lowercase().as_str() {
                "accept" | "content-type" | "if-none-match" | "if-modified-since" => {
                    request = request.header(name.as_str(), value.as_str().ok_or_else(invalid)?);
                }
                _ => return Err(denied()),
            }
        }
    }
    if !input["body"].is_null() {
        let raw = &input["body"];
        if let Some(text) = raw.as_str() {
            if text.len() > HTTP_BODY {
                return Err(problem("limit_exceeded", "请求内容过大"));
            }
            request = request.body(text.to_owned());
        } else {
            let bytes = serde_json::to_vec(raw).map_err(|_| invalid())?;
            if bytes.len() > HTTP_BODY {
                return Err(problem("limit_exceeded", "请求内容过大"));
            }
            request = request.json(raw);
        }
    }
    let mut response = request.send().await.map_err(|_| upstream())?;
    let status = response.status().as_u16();
    if (300..400).contains(&status) && status != 304 {
        return Err(problem("upstream_error", "服务要求跳转，插件请求已停止"));
    }
    if status == 429 {
        return Err(problem("rate_limited", "服务请求过于频繁"));
    }
    let headers = ["content-type", "etag", "last-modified", "retry-after"]
        .into_iter()
        .filter_map(|key| {
            response
                .headers()
                .get(key)
                .and_then(|value| value.to_str().ok())
                .map(|value| (key.into(), Value::String(value.into())))
        })
        .collect::<serde_json::Map<String, Value>>();
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(|_| upstream())? {
        if body.len() + chunk.len() > HTTP_RESPONSE {
            return Err(problem("limit_exceeded", "服务响应过大"));
        }
        body.extend_from_slice(&chunk);
    }
    let data = if body.is_empty() {
        Value::Null
    } else {
        match input["responseType"].as_str() {
            Some("json") => serde_json::from_slice(&body).map_err(|_| upstream())?,
            Some("text") => Value::String(String::from_utf8(body).map_err(|_| upstream())?),
            Some("bytes") => json!({"$bytes": STANDARD.encode(body)}),
            _ => return Err(invalid()),
        }
    };
    Ok(json!({"status": status, "headers": headers, "data": data}))
}

fn mapped(error: super::error::CommandError) -> PluginFailure {
    let mut failure = match error.code {
        "bili_auth_required" | "netease_auth_required" => {
            problem("auth_required", "请重新连接账号")
        }
        "bili_rate_limited" | "netease_rate_limited" => {
            problem("rate_limited", "服务暂时限制了请求")
        }
        "bili_verification_required" | "netease_verification_required" | "netease_risk_blocked" => {
            problem("verification_required", "请到对应服务完成验证")
        }
        "account_changed" | "recommendation_source_changed" => {
            problem("stale_context", "账号会话已变化")
        }
        _ => upstream(),
    };
    failure.retry_at_ms = error.retry_at;
    failure
}

#[tauri::command]
pub async fn extension_service(
    window: WebviewWindow,
    route: String,
    page: Option<u32>,
    params: Option<BTreeMap<String, String>>,
    session: Option<String>,
    source_id: Option<String>,
    credential: Option<String>,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    let provider = window.state::<BilibiliProvider>();
    let recommendation = window.state::<super::recommendation::RecommendationState>();
    let database = window.state::<Database>();
    let route = application_service_route(&route).ok_or_else(denied)?;
    let path = route
        .path
        .as_deref()
        .filter(|path| path.starts_with('/') && !path.contains(['?', '#']))
        .ok_or_else(denied)?;
    let check_account = || {
        let expected = session.as_deref().ok_or_else(denied)?;
        let connection = database.0.lock().map_err(|_| upstream())?;
        super::account::check_account_session(&connection, expected)
            .map_err(|_| problem("stale_context", "账号会话已变化"))
    };
    let query = route
        .query(page, &params.unwrap_or_default())
        .ok_or_else(denied)?;
    let raw = match (route.provider.as_str(), route.kind) {
        ("bilibili", kind @ (ApplicationRouteKind::Public | ApplicationRouteKind::Account)) => {
            let authenticated = kind == ApplicationRouteKind::Account;
            if authenticated {
                check_account()?;
            }
            let value = provider
                .application_read(path, query, authenticated, route.signed_query)
                .await
                .map_err(super::error::CommandError::bilibili)
                .map_err(mapped)?;
            if authenticated {
                check_account()?;
            }
            value
        }
        ("netease", ApplicationRouteKind::Account) => super::recommendation::netease_account_read(
            &recommendation,
            source_id.as_deref().ok_or_else(denied)?,
            credential.as_deref().ok_or_else(denied)?,
            path,
            query,
        )
        .await
        .map_err(mapped)?,
        _ => return Err(denied()),
    };
    Ok(json!({"status": 200, "data": route.filter_response(&raw).ok_or_else(upstream)?}))
}

#[tauri::command]
pub async fn extension_read_file(
    window: WebviewWindow,
    path: PathBuf,
    offset: u64,
    length: usize,
) -> Result<Value, PluginFailure> {
    main_window(&window)?;
    if length > FILE_CHUNK {
        return Err(problem("limit_exceeded", "读取块过大"));
    }
    let metadata = tokio::fs::symlink_metadata(&path)
        .await
        .map_err(|_| io_error())?;
    if !metadata.is_file() {
        return Err(denied());
    }
    let mut file = tokio::fs::File::open(path).await.map_err(|_| io_error())?;
    file.seek(SeekFrom::Start(offset))
        .await
        .map_err(|_| io_error())?;
    let mut bytes = Vec::with_capacity(length);
    file.take(length as u64)
        .read_to_end(&mut bytes)
        .await
        .map_err(|_| io_error())?;
    Ok(json!({"$bytes": STANDARD.encode(bytes)}))
}

#[tauri::command]
pub async fn extension_write_file(
    window: WebviewWindow,
    path: PathBuf,
    chunks: Vec<String>,
) -> Result<(), PluginFailure> {
    main_window(&window)?;
    let directory = path.parent().ok_or_else(invalid)?;
    let candidate = directory.join(format!(".bilimusic-export-{}", uuid::Uuid::new_v4()));
    let result = async {
        let mut file = tokio::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&candidate)
            .await
            .map_err(|_| io_error())?;
        let mut total = 0;
        for chunk in chunks {
            if chunk.len() > FILE_CHUNK * 2 {
                return Err(problem("limit_exceeded", "写入块过大"));
            }
            let bytes = STANDARD.decode(chunk).map_err(|_| invalid())?;
            total += bytes.len();
            if total > 16 * 1024 * 1024 {
                return Err(problem("limit_exceeded", "导出文件过大"));
            }
            file.write_all(&bytes).await.map_err(|_| io_error())?;
        }
        file.sync_all().await.map_err(|_| io_error())?;
        drop(file);
        tokio::fs::rename(&candidate, path)
            .await
            .map_err(|_| io_error())
    }
    .await;
    if result.is_err() {
        let _ = tokio::fs::remove_file(candidate).await;
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn network_policy_checks_origin_path_method_and_nonpublic_dns() {
        let scope = json!({"allow": [{"origin": "https://example.com", "pathPrefix": "/api", "methods": ["GET"]}]});
        let check = |url: &str| covers(&Url::parse(url).unwrap(), &Method::GET, &scope);
        assert!(check("https://example.com/api/music"));
        assert!(!check("https://example.com/api2"));
        assert!(!check("https://example.com.evil.invalid/api"));
        assert!(!check("https://example.com/api%2fprivate"));
        assert!(!check("https://user@example.com/api"));
        for address in [
            "127.0.0.1",
            "10.0.0.1",
            "192.168.0.1",
            "169.254.169.254",
            "100.64.0.1",
            "::1",
            "::ffff:127.0.0.1",
            "fe80::1",
            "fc00::1",
        ] {
            assert!(!public_address(address.parse().unwrap()));
        }
        assert!(public_address(std::net::Ipv4Addr::new(8, 8, 8, 8).into()));
    }

    #[test]
    fn artwork_targets_require_known_images_and_fixed_thumbnail_variants() {
        for (url, bilibili) in [
            ("https://i0.hdslb.com/bfs/archive/a.png@160w.jpg", true),
            ("https://p2.music.126.net/ab==/123.jpg?param=160y160", false),
            (
                "https://y.gtimg.cn/music/photo_new/T002R150x150M000id.jpg",
                false,
            ),
        ] {
            assert_eq!(artwork_cdn_target(url, false).unwrap().1, bilibili);
        }

        for url in [
            "http://i0.hdslb.com/bfs/archive/a.jpg@160w.jpg",
            "https://i0.hdslb.com.example.com/bfs/archive/a.jpg@160w.jpg",
            "https://i0.hdslb.com:8443/bfs/archive/a.jpg@160w.jpg",
            "https://user@i0.hdslb.com/bfs/archive/a.jpg@160w.jpg",
            "https://i0.hdslb.com/bfs/archive%2Fa.jpg@160w.jpg",
            "https://i0.hdslb.com/bfs/archive/a.jpg",
            "https://i0.hdslb.com/bfs/archive/a.jpg@4096w.jpg",
            "https://i0.hdslb.com/bfs/archive/a.jpg@160w.jpg#fragment",
            "https://p2.music.126.net/ab==/123.jpg?param=160y160&extra=1",
            "https://y.gtimg.cn/music/photo_new/T002R150x150M000id/extra.jpg",
            "https://127.0.0.1/bfs/archive/a.jpg@160w.jpg",
        ] {
            assert!(artwork_cdn_target(url, false).is_none(), "{url}");
        }
    }

    #[test]
    fn scoped_public_originals_still_require_a_matching_grant() {
        let public = "https://i0.hdslb.com/bfs/archive/a.jpg";
        let scope = json!({"allow": [{"origin": "https://i0.hdslb.com", "pathPrefix": "/bfs/archive/", "methods": ["GET"]}]});
        assert!(artwork_request(public, None).is_none());
        assert!(artwork_request(public, Some(&json!({}))).is_none());
        assert!(artwork_request(public, Some(&scope)).unwrap().public_image);
        assert!(
            !artwork_request(&format!("{public}?token=private"), Some(&scope))
                .unwrap()
                .public_image
        );
    }

    #[test]
    fn authenticated_projection_excludes_session_fields() {
        let raw = json!({"data": {"dailySongs": [{"id": 12, "name": "Test", "ar": [{"name": "Author", "secret": "token"}], "secret": "token"}]}, "cookie": "token"});
        let projected = application_service_route("netease.daily-songs")
            .unwrap()
            .filter_response(&raw)
            .unwrap();
        assert_eq!(
            projected["data"]["dailySongs"][0]["ar"][0]["name"],
            "Author"
        );
        assert!(!projected.to_string().contains("token"));
    }
}
