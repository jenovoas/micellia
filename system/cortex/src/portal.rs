//! Ingreso del personal con la cuenta del portal: canje de código, vigencia y revocación.

use std::{
    collections::HashMap,
    time::{Duration, Instant},
};

use base64::Engine;
use sha2::{Digest, Sha256};
use tokio::sync::Mutex;

use crate::auth::parse_non_empty_env;

pub const SESSION_COOKIE: &str = "__Host-micelia-session";
pub const LOGIN_COOKIE: &str = "__Host-micelia-login";
pub const CALLBACK_PATH: &str = "/api/auth/portal/callback";

pub struct PortalStore {
    portal_url: String,
    secret: String,
    /// Origen público de la tienda; único `Origin` admitido con sesión de cookie.
    pub origin: String,
    /// Tiempo que se reutiliza una respuesta de vigencia.
    pub ttl: Duration,
    http: reqwest::Client,
    cache: Mutex<HashMap<String, (Instant, bool)>>,
}

pub fn valid_base(url: &str) -> bool {
    let host_only = |rest: &str| !rest.is_empty() && !rest.contains(['/', '?', '#', '@']);
    url.strip_prefix("https://").is_some_and(host_only)
        || url.strip_prefix("http://127.0.0.1:").is_some_and(host_only)
}

impl PortalStore {
    pub fn new(portal_url: &str, secret: &str, origin: &str) -> Option<Self> {
        let portal_url = portal_url.trim_end_matches('/');
        let origin = origin.trim_end_matches('/');
        if !valid_base(portal_url) || !valid_base(origin) || secret.len() < 32 {
            return None;
        }
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(5))
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .ok()?;
        Some(Self {
            portal_url: portal_url.to_string(),
            secret: secret.to_string(),
            origin: origin.to_string(),
            ttl: Duration::from_secs(60),
            http,
            cache: Mutex::new(HashMap::new()),
        })
    }

    pub fn from_env() -> Option<Self> {
        let var = |name| parse_non_empty_env(std::env::var(name).ok());
        Self::new(
            &var("PORTAL_STORE_URL")?,
            &var("PORTAL_STORE_SECRET")?,
            &var("STORE_PUBLIC_ORIGIN")?,
        )
    }

    /// Devuelve `(state, verifier, url de autorización)`.
    pub fn begin_login(&self) -> (String, String, String) {
        let random =
            || base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(rand::random::<[u8; 32]>());
        let (state, verifier) = (random(), random());
        let url = format!(
            "{}/api/auth/store/authorize?state={}&code_challenge={}",
            self.portal_url,
            state,
            challenge(&verifier)
        );
        (state, verifier, url)
    }

    async fn post(&self, action: &str, body: serde_json::Value) -> Result<serde_json::Value, ()> {
        let response = self
            .http
            .post(format!("{}/api/auth/store/{}", self.portal_url, action))
            .bearer_auth(&self.secret)
            .json(&body)
            .send()
            .await
            .map_err(|_| eprintln!("Portal: sin respuesta en '{action}'"))?;
        if !response.status().is_success() {
            eprintln!(
                "Portal: '{action}' respondió {}",
                response.status().as_u16()
            );
            return Err(());
        }
        response.json().await.map_err(|_| ())
    }

    pub async fn exchange(&self, code: &str, verifier: &str) -> Result<String, ()> {
        let body = serde_json::json!({ "code": code, "code_verifier": verifier });
        self.post("token", body).await?["token"]
            .as_str()
            .map(str::to_string)
            .ok_or(())
    }

    /// `Err` significa que el portal no contestó: quien llama debe negar el acceso.
    pub async fn is_active(&self, grant_id: &str) -> Result<bool, ()> {
        if let Some((at, active)) = self.cache.lock().await.get(grant_id) {
            if at.elapsed() < self.ttl {
                return Ok(*active);
            }
        }
        let body = serde_json::json!({ "grantId": grant_id });
        let active = self.post("introspect", body).await?["active"]
            .as_bool()
            .ok_or(())?;
        let mut cache = self.cache.lock().await;
        cache.retain(|_, (at, _)| at.elapsed() < self.ttl);
        cache.insert(grant_id.to_string(), (Instant::now(), active));
        Ok(active)
    }

    pub async fn revoke(&self, grant_id: &str) -> Result<(), ()> {
        // Se niega localmente aunque el portal no conteste.
        self.cache
            .lock()
            .await
            .insert(grant_id.to_string(), (Instant::now(), false));
        self.post("revoke", serde_json::json!({ "grantId": grant_id }))
            .await
            .map(|_| ())
    }
}

pub fn challenge(verifier: &str) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()))
}
