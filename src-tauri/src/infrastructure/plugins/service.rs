use super::schema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    sync::OnceLock,
};
use url::Url;

const ROUTE_LIMIT: usize = 96;
const RESERVED_OAUTH_ARGUMENTS: &[&str] = &[
    "response_type",
    "client_id",
    "redirect_uri",
    "scope",
    "state",
    "code_challenge",
    "code_challenge_method",
];

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceDescriptor {
    pub id: String,
    pub label: String,
    pub auth: ServiceAuth,
    pub routes: Vec<ServiceRoute>,
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(
    tag = "kind",
    rename_all = "kebab-case",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
pub enum ServiceAuth {
    Oauth2Pkce {
        authorize_url: String,
        token_url: String,
        client_id: String,
        scopes: Vec<String>,
    },
    ApiKey {
        prompt_label: String,
        header: String,
    },
}

#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ServiceRoute {
    pub id: String,
    pub origin: String,
    pub path_template: String,
    pub method: String,
    pub parameters: Vec<String>,
    pub response: Vec<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub guest: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ApplicationRouteKind {
    Public,
    Account,
    Local,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationServiceRoute {
    pub provider: String,
    pub kind: ApplicationRouteKind,
    pub path: Option<String>,
    #[serde(default)]
    pub signed_query: bool,
    #[serde(default)]
    pub parameters: BTreeMap<String, String>,
    #[serde(default)]
    pub page_parameters: Vec<String>,
    /// 允许插件在调用时给出的参数名。未列出的参数一律拒绝。
    #[serde(default)]
    pub param_parameters: Vec<String>,
    #[serde(default)]
    fields: Vec<String>,
}

pub fn application_service_route(id: &str) -> Option<&'static ApplicationServiceRoute> {
    static ROUTES: OnceLock<HashMap<String, ApplicationServiceRoute>> = OnceLock::new();
    ROUTES
        .get_or_init(|| {
            serde_json::from_str(include_str!(
                "../../../../src/services/applicationServiceRoutes.json"
            ))
            .expect("valid application service routes")
        })
        .get(id)
}

impl ApplicationServiceRoute {
    pub fn filter_response(&self, input: &Value) -> Option<Value> {
        filter_response(input, &self.fields)
    }

    pub fn query(
        &self,
        page: Option<u32>,
        parameters: &BTreeMap<String, String>,
    ) -> Option<BTreeMap<String, String>> {
        let page = page.unwrap_or(1).clamp(1, 1000).to_string();
        let mut query = self.parameters.clone();
        for name in &self.page_parameters {
            query.insert(name.clone(), page.clone());
        }
        if parameters
            .keys()
            .any(|name| !self.param_parameters.contains(name))
        {
            return None;
        }
        for name in &self.param_parameters {
            let value = parameters.get(name)?;
            if !valid_parameter(value) {
                return None;
            }
            query.insert(name.clone(), value.clone());
        }
        Some(query)
    }
}

/// 路由参数只接受可打印 ASCII：它们进入表单正文，不接受控制字符或超长内容。
fn valid_parameter(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 8192
        && value.bytes().all(|byte| (0x20..=0x7e).contains(&byte))
}

impl ServiceDescriptor {
    pub(super) fn valid(&self) -> bool {
        schema::valid_id(&self.id)
            && self.id.len() <= 80
            && schema::valid_text(&self.label, 120)
            && self.auth.valid()
            && (1..=40).contains(&self.routes.len())
            && unique(self.routes.iter().map(|route| route.id.as_str()))
            && self
                .routes
                .iter()
                .all(|route| self.id.len() + 1 + route.id.len() <= ROUTE_LIMIT && route.valid())
    }

    pub fn authority_digest(&self) -> String {
        // The presentation label can change without changing the scope of a saved connection.
        let signed_authority = (&self.id, &self.auth, &self.routes);
        schema::sha256(&serde_json::to_vec(&signed_authority).expect("serializable service scope"))
    }
}

impl ServiceAuth {
    fn valid(&self) -> bool {
        match self {
            Self::Oauth2Pkce {
                authorize_url,
                token_url,
                client_id,
                scopes,
            } => {
                https_url(authorize_url).is_some_and(|url| {
                    url.query_pairs()
                        .all(|(name, _)| !RESERVED_OAUTH_ARGUMENTS.contains(&name.as_ref()))
                }) && https_url(token_url).is_some()
                    && schema::valid_text(client_id, 250)
                    && scopes.len() <= 32
                    && unique(scopes.iter().map(String::as_str))
                    && scopes.iter().all(|scope| {
                        schema::valid_text(scope, 120) && !scope.chars().any(char::is_whitespace)
                    })
            }
            Self::ApiKey {
                prompt_label,
                header,
            } => {
                schema::valid_text(prompt_label, 120)
                    && token(header, 61, u8::is_ascii_alphabetic, b"-")
                    && !matches!(
                        header.to_ascii_lowercase().as_str(),
                        "cookie"
                            | "set-cookie"
                            | "host"
                            | "location"
                            | "proxy-authorization"
                            | "connection"
                            | "content-length"
                            | "transfer-encoding"
                            | "expect"
                    )
            }
        }
    }
}

impl ServiceRoute {
    fn valid(&self) -> bool {
        let Some(url) = https_url(&self.origin) else {
            return false;
        };
        let path = &self.path_template;
        let mut placeholders = HashSet::new();
        token(&self.id, 64, u8::is_ascii_lowercase, b"-")
            && self.id.bytes().all(|byte| !byte.is_ascii_uppercase())
            && self.origin == url.origin().ascii_serialization()
            && matches!(
                self.method.as_str(),
                "GET" | "POST" | "PUT" | "PATCH" | "DELETE"
            )
            && self.parameters.len() <= 32
            && unique(self.parameters.iter().map(String::as_str))
            && self.parameters.iter().all(|name| parameter(name))
            && path.starts_with('/')
            && path.len() <= 201
            && (path == "/"
                || path[1..].split('/').all(|item| {
                    if let Some(name) = placeholder(item) {
                        placeholders.insert(name)
                            && self.parameters.iter().any(|known| known == name)
                    } else {
                        !matches!(item, "" | "." | "..")
                            && item
                                .bytes()
                                .all(|byte| byte.is_ascii_alphanumeric() || b"._-".contains(&byte))
                    }
                }))
            && (1..=128).contains(&self.response.len())
            && unique(self.response.iter().map(String::as_str))
            && self.response.iter().all(|field| {
                field.len() <= 128
                    && field.split('.').all(|key| {
                        token(key, 128, u8::is_ascii_alphabetic, b"_")
                            && !matches!(key, "constructor" | "prototype")
                    })
            })
    }

    pub fn request_url(
        &self,
        params: &Map<String, Value>,
        query: &Map<String, Value>,
    ) -> Option<Url> {
        let mut url = https_url(&self.origin)?;
        if params
            .keys()
            .chain(query.keys())
            .any(|key| !self.parameters.contains(key))
        {
            return None;
        }
        let mut used = HashSet::new();
        if self.path_template != "/" {
            let mut path = url.path_segments_mut().ok()?;
            path.clear();
            for segment in self.path_template[1..].split('/') {
                if let Some(key) = placeholder(segment) {
                    let value = scalar(params.get(key)?)?;
                    if value.is_empty()
                        || matches!(value.as_str(), "." | "..")
                        || value.contains(['/', '\\', '%', '?', '#'])
                    {
                        return None;
                    }
                    used.insert(key);
                    path.push(&value);
                } else {
                    path.push(segment);
                }
            }
        }
        if used.len() != params.len() || query.keys().any(|name| used.contains(name.as_str())) {
            return None;
        }
        if !query.is_empty() {
            let mut pairs = url.query_pairs_mut();
            for (name, value) in query {
                pairs.append_pair(name, &scalar(value)?);
            }
        }
        (url.as_str().len() <= 8192).then_some(url)
    }

    pub fn filter_response(&self, input: &Value) -> Option<Value> {
        filter_response(input, &self.response)
    }
}

fn filter_response(input: &Value, fields: &[String]) -> Option<Value> {
    let fields: Vec<Vec<&str>> = fields
        .iter()
        .map(|field| field.split('.').collect())
        .collect();
    let paths: Vec<&[&str]> = fields.iter().map(Vec::as_slice).collect();
    project(input, &paths, 0)
}

// A field mapping grants individual leaf values. A partial object selection never exports an
// entire upstream object containing additional fields or credentials.
fn project(input: &Value, paths: &[&[&str]], depth: usize) -> Option<Value> {
    if depth > 16 || paths.is_empty() {
        return None;
    }
    match input {
        Value::Array(values) => values
            .iter()
            .take(2000)
            .map(|item| project(item, paths, depth + 1))
            .collect::<Option<Vec<_>>>()
            .map(Value::Array),
        Value::Object(values) => Some(Value::Object(
            values
                .iter()
                .filter_map(|(key, value)| {
                    let candidates: Vec<&[&str]> = paths
                        .iter()
                        .filter_map(|path| {
                            let (first, tail) = path.split_first()?;
                            (*first == key).then_some(tail)
                        })
                        .collect();
                    Some((key.clone(), project(value, &candidates, depth + 1)?))
                })
                .collect(),
        )),
        scalar if paths.contains(&[].as_slice()) => Some(scalar.clone()),
        _ => None,
    }
}

fn https_url(value: &str) -> Option<Url> {
    let url = Url::parse(value).ok()?;
    let domain = url.domain()?;
    (value.len() <= 400
        && value.starts_with("https://")
        && !value.contains('\\')
        && url.username().is_empty()
        && url.password().is_none()
        && url.fragment().is_none()
        && domain.contains('.')
        && !domain.ends_with('.')
        && !domain.ends_with(".localhost")
        && !domain.ends_with(".local")
        && !domain.ends_with(".internal"))
    .then_some(url)
}

fn scalar(value: &Value) -> Option<String> {
    match value {
        Value::String(text) if text.len() <= 1024 && !text.chars().any(char::is_control) => {
            Some(text.clone())
        }
        Value::Number(number) => Some(number.to_string()),
        Value::Bool(value) => Some(value.to_string()),
        _ => None,
    }
}

fn token(value: &str, limit: usize, first: fn(&u8) -> bool, additional: &[u8]) -> bool {
    value.len() <= limit
        && value.as_bytes().first().is_some_and(first)
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || additional.contains(&byte))
}

fn parameter(value: &str) -> bool {
    token(value, 64, u8::is_ascii_lowercase, b"_") && !matches!(value, "constructor" | "prototype")
}

fn placeholder(value: &str) -> Option<&str> {
    value
        .strip_prefix('{')?
        .strip_suffix('}')
        .filter(|name| parameter(name))
}

fn unique<'a>(values: impl IntoIterator<Item = &'a str>) -> bool {
    let mut seen = HashSet::new();
    values.into_iter().all(|value| seen.insert(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn approved_route_encodes_inputs_and_filters_nested_response_leaves() {
        let route: ServiceRoute = serde_json::from_value(json!({
            "id": "read",
            "origin": "https://api.example.com",
            "pathTemplate": "/tracks/{id}",
            "method": "GET",
            "parameters": ["id", "search"],
            "response": ["items.title", "items.album.name", "next"]
        }))
        .unwrap();
        assert!(route.valid());
        let query = json!({"search": "A & B"});
        let params = json!({"id": "歌曲 名"});
        let url = route
            .request_url(params.as_object().unwrap(), query.as_object().unwrap())
            .unwrap();
        assert_eq!(
            url.as_str(),
            "https://api.example.com/tracks/%E6%AD%8C%E6%9B%B2%20%E5%90%8D?search=A+%26+B"
        );
        for invalid in [
            json!({"id":".."}),
            json!({"id":"../../private"}),
            json!({"id":"%2f"}),
            json!({"id":"song","raw":"1"}),
        ] {
            assert!(
                route
                    .request_url(invalid.as_object().unwrap(), &Map::new())
                    .is_none()
            );
        }
        let body = json!({
            "next": "2", "headers": {}, "accessToken": "restricted",
            "items": [{"title": "A", "private": "restricted", "album": {"name": "B", "cookie": "restricted"}}]
        });
        assert_eq!(
            route.filter_response(&body),
            Some(json!({"next":"2","items":[{"title":"A","album":{"name":"B"}}]}))
        );
    }

    #[test]
    fn signed_authority_changes_on_route_scope_or_credential_destination_changes() {
        let mut descriptor: ServiceDescriptor = serde_json::from_value(json!({
            "id": "publisher.demo", "label": "Demo",
            "auth": {"kind": "api-key", "header": "Authorization", "promptLabel": "API key"},
            "routes": [{"id": "search", "origin": "https://api.example.com", "pathTemplate": "/search",
                "method": "GET", "parameters": ["query"], "response": ["items.title"]}]
        })).unwrap();
        assert!(descriptor.valid());
        let initial = descriptor.authority_digest();
        descriptor.label = "Another name".into();
        assert_eq!(descriptor.authority_digest(), initial);
        descriptor.routes[0].origin = "https://new.example.com".into();
        assert_ne!(descriptor.authority_digest(), initial);
        for origin in [
            "https://127.0.0.1",
            "https://user@api.example.com",
            "http://api.example.com",
            "https://host.local",
            "https://api.example.com/path",
        ] {
            descriptor.routes[0].origin = origin.into();
            assert!(!descriptor.valid(), "accepted {origin}");
        }
    }

    #[test]
    fn declared_route_parameters_are_whitelisted_and_validated() {
        let route = application_service_route("netease.user-playlists").unwrap();
        let supplied = BTreeMap::from([("uid".to_string(), "42".to_string())]);
        let query = route.query(None, &supplied).unwrap();
        assert_eq!(query.get("uid").map(String::as_str), Some("42"));
        assert_eq!(query.get("limit").map(String::as_str), Some("1000"));

        // 未在 paramParameters 中声明的键、缺失的必需键、含控制字符的值都必须被拒绝。
        for rejected in [
            BTreeMap::from([("limit".to_string(), "1".to_string())]),
            BTreeMap::new(),
            BTreeMap::from([("uid".to_string(), "4 2\u{7}".to_string())]),
            BTreeMap::from([("uid".to_string(), String::new())]),
        ] {
            assert!(route.query(None, &rejected).is_none());
        }

        // 没有声明动态参数的路由照旧可以只带静态参数调用。
        let static_route = application_service_route("netease.daily-songs").unwrap();
        assert!(static_route.query(None, &BTreeMap::new()).is_some());
        assert!(
            static_route
                .query(None, &BTreeMap::from([("uid".to_string(), "42".to_string())]))
                .is_none()
        );
    }
}
