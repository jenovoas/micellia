use axum::{
    extract::Query,
    http::{header, HeaderMap, StatusCode, Uri},
    response::{IntoResponse, Response},
    Json,
};
use base64::Engine;
use jsonwebtoken::{decode, Algorithm, DecodingKey, Validation};
use serde::{Deserialize, Serialize};

use crate::portal::SESSION_COOKIE;

pub const DEFAULT_JWT_ISSUER: &str = "urn:pinguinoseguro:auth";
/// Audiencia y tipo de los tokens que el portal emite solo para la tienda.
pub const STORE_AUDIENCE: &str = "micelia-store";
pub const STORE_TOKEN_TYPE: &str = "store-session";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct JwtClaims {
    pub sub: String,
    pub role: String,
    #[serde(rename = "tenantId")]
    pub tenant_id: Option<String>,
    #[serde(rename = "principalId")]
    pub principal_id: Option<String>,
    #[serde(rename = "principalType")]
    pub principal_type: Option<String>,
    pub profile: Option<String>,
    pub email: Option<String>,
    #[serde(rename = "sessionId")]
    pub session_id: Option<String>,
    #[serde(rename = "type")]
    pub token_type: Option<String>,
    pub exp: usize,
    pub iat: Option<usize>,
    pub iss: Option<String>,
    pub aud: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct AuthContext {
    pub tenant_id: String,
    pub user_id: String,
    pub email: Option<String>,
    pub role: String,
    pub profile: String,
    pub is_machine: bool,
    /// Sesión de tienda que el portal puede revocar (ausente en M2M).
    pub session_id: Option<String>,
}

/// Inquilino del portal cuyo personal gestiona los pedidos de la tienda.
const STAFF_TENANT_ID: &str = "micelia";

impl AuthContext {
    /// Administración del portal, integración máquina-a-máquina o membresía de
    /// Micelia. El portal emite con rol `client` y distingue por el claim firmado
    /// `profile`. `client` del inquilino `micelia` es su dueña: los compradores
    /// no tienen cuenta en el portal.
    pub fn manages_orders(&self) -> bool {
        self.is_machine
            || self.role == "admin"
            || (self.role == "client"
                && self.tenant_id == STAFF_TENANT_ID
                && matches!(self.profile.as_str(), "client" | "employee" | "technician"))
    }

    pub fn can_see_order_of(&self, customer_email: &str) -> bool {
        self.manages_orders()
            || self.email.as_deref().is_some_and(|mine| {
                !mine.trim().is_empty() && mine.trim().eq_ignore_ascii_case(customer_email.trim())
            })
    }

    /// Gestión de usuarios: solo rol `admin` humano; los tokens de servicio nunca.
    pub fn is_admin(&self) -> bool {
        !self.is_machine && self.role == "admin"
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuthError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: &'static str,
}

impl AuthError {
    pub fn unauthorized(code: &'static str, message: &'static str) -> Self {
        Self {
            status: StatusCode::UNAUTHORIZED,
            code,
            message,
        }
    }

    pub fn forbidden(code: &'static str, message: &'static str) -> Self {
        Self {
            status: StatusCode::FORBIDDEN,
            code,
            message,
        }
    }

    pub fn unavailable(code: &'static str, message: &'static str) -> Self {
        Self {
            status: StatusCode::SERVICE_UNAVAILABLE,
            code,
            message,
        }
    }

    pub fn bad_request(code: &'static str, message: &'static str) -> Self {
        Self {
            status: StatusCode::BAD_REQUEST,
            code,
            message,
        }
    }

    pub fn not_found(code: &'static str, message: &'static str) -> Self {
        Self {
            status: StatusCode::NOT_FOUND,
            code,
            message,
        }
    }

    pub fn conflict(code: &'static str, message: &'static str) -> Self {
        Self {
            status: StatusCode::CONFLICT,
            code,
            message,
        }
    }

    pub fn internal(code: &'static str, message: &'static str) -> Self {
        Self {
            status: StatusCode::INTERNAL_SERVER_ERROR,
            code,
            message,
        }
    }
}

impl IntoResponse for AuthError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({
                "status": "error",
                "error": self.code,
                "message": self.message,
            })),
        )
            .into_response()
    }
}

pub fn parse_non_empty_env(raw: Option<String>) -> Option<String> {
    raw.and_then(|val| {
        let trimmed = val.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
}

pub fn parse_jwt_issuer(raw: Option<String>) -> String {
    parse_non_empty_env(raw).unwrap_or_else(|| DEFAULT_JWT_ISSUER.to_string())
}

pub fn normalize_spki_pem(raw: &str) -> Option<String> {
    let trimmed = raw.trim().trim_matches('"').replace("\\n", "\n");
    if trimmed.is_empty() {
        return None;
    }
    if trimmed.starts_with("-----BEGIN ") {
        return Some(trimmed);
    }
    // También soportar SPKI PEM codificado en base64 (ej: .env.prod.example)
    let decoded = base64::engine::general_purpose::STANDARD
        .decode(trimmed.as_bytes())
        .ok()?;
    let utf8 = String::from_utf8(decoded).ok()?;
    let normalized = utf8.trim().replace("\\n", "\n");
    if normalized.starts_with("-----BEGIN ") {
        Some(normalized)
    } else {
        None
    }
}

pub fn parse_jwt_public_key(raw: Option<String>) -> Option<DecodingKey> {
    let raw_str = parse_non_empty_env(raw)?;
    let pem = normalize_spki_pem(&raw_str)?;
    DecodingKey::from_rsa_pem(pem.as_bytes()).ok()
}

pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    let len_match = a.len() == b.len();
    let max_len = a.len().max(b.len());
    let mut diff: u8 = if len_match { 0 } else { 1 };
    for i in 0..max_len {
        let lhs = a.get(i).copied().unwrap_or(0);
        let rhs = b.get(i).copied().unwrap_or(0);
        diff |= lhs ^ rhs;
    }
    std::hint::black_box(diff) == 0 && len_match
}

pub fn is_valid_tenant_id(tenant_id: &str) -> bool {
    !tenant_id.is_empty()
        && tenant_id.len() <= 100
        && tenant_id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
}

#[derive(Debug, Deserialize)]
struct WsQueryParams {
    tenant_id: Option<String>,
}

enum PresentedToken {
    BearerOrCookie(String),
    ApiKey(String),
}

pub fn extract_cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    let cookie_header = headers.get(header::COOKIE)?.to_str().ok()?;
    for part in cookie_header.split(';') {
        let trimmed = part.trim();
        if let Some((k, v)) = trimmed.split_once('=') {
            if k.trim() == name {
                let val = v.trim();
                if !val.is_empty() {
                    return Some(val.to_string());
                }
            }
        }
    }
    None
}

fn extract_token(headers: &HeaderMap) -> Option<PresentedToken> {
    if let Some(auth_val) = headers.get(header::AUTHORIZATION) {
        if let Ok(auth_str) = auth_val.to_str() {
            if auth_str.len() >= 7 && auth_str[..7].eq_ignore_ascii_case("bearer ") {
                let token = auth_str[7..].trim();
                if !token.is_empty() {
                    return Some(PresentedToken::BearerOrCookie(token.to_string()));
                }
            }
        }
        return None;
    }

    if let Some(api_key_val) = headers.get("x-api-key") {
        if let Ok(api_key_str) = api_key_val.to_str() {
            let trimmed = api_key_str.trim();
            if !trimmed.is_empty() {
                return Some(PresentedToken::ApiKey(trimmed.to_string()));
            }
        }
        return None;
    }

    if let Some(session_cookie) = extract_cookie_value(headers, SESSION_COOKIE) {
        return Some(PresentedToken::BearerOrCookie(session_cookie));
    }

    None
}

pub fn extract_requested_tenant(
    headers: &HeaderMap,
    uri: &Uri,
    allow_query: bool,
) -> Option<String> {
    if let Some(val) = headers.get("x-tenant-id") {
        if let Ok(s) = val.to_str() {
            let trimmed = s.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }
    if allow_query {
        if let Ok(Query(query)) = Query::<WsQueryParams>::try_from_uri(uri) {
            if let Some(t) = query.tenant_id {
                let trimmed = t.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
    }
    None
}

pub fn looks_like_jwt(token: &str) -> bool {
    let mut parts = token.split('.');
    matches!(
        (parts.next(), parts.next(), parts.next(), parts.next()),
        (Some(h), Some(p), Some(s), None) if !h.is_empty() && !p.is_empty() && !s.is_empty()
    )
}

/// Token opaco de sesión local (no JWT) presentado por cookie o Bearer.
pub fn extract_opaque_session_token(headers: &HeaderMap) -> Option<String> {
    match extract_token(headers)? {
        PresentedToken::BearerOrCookie(token) if !looks_like_jwt(&token) => Some(token),
        _ => None,
    }
}

pub fn verify_rs256_jwt(
    token: &str,
    decoding_key: &DecodingKey,
    expected_issuer: &str,
) -> Result<JwtClaims, AuthError> {
    let mut validation = Validation::new(Algorithm::RS256);
    validation.set_issuer(&[expected_issuer]);
    validation.validate_exp = true;
    validation.set_audience(&[STORE_AUDIENCE]);
    validation.leeway = 5;
    validation.set_required_spec_claims(&["exp", "sub", "aud", "iss"]);

    let token_data = decode::<JwtClaims>(token, decoding_key, &validation)
        .map_err(|_| AuthError::unauthorized("invalid_token", "JWT RS256 inválido o expirado"))?;
    let claims = token_data.claims;

    if claims.sub.trim().is_empty() {
        return Err(AuthError::unauthorized(
            "invalid_claims",
            "Subject ausente en JWT",
        ));
    }

    if claims.token_type.as_deref() != Some(STORE_TOKEN_TYPE)
        || claims.session_id.as_deref().is_none_or(str::is_empty)
    {
        return Err(AuthError::unauthorized(
            "invalid_token_type",
            "Se requiere una sesión de tienda",
        ));
    }

    if claims.role != "client" && claims.role != "admin" {
        return Err(AuthError::forbidden(
            "invalid_role",
            "Rol de sesión no autorizado",
        ));
    }

    if let Some(ref profile) = claims.profile {
        let valid_profile = matches!(
            profile.as_str(),
            "client" | "monitoring" | "employee" | "technician" | "portal_admin"
        );
        if !valid_profile {
            return Err(AuthError::forbidden(
                "invalid_profile",
                "Perfil de portal desconocido",
            ));
        }
    }

    Ok(claims)
}

pub fn authenticate_request(
    jwt_decoding_key: Option<&DecodingKey>,
    jwt_issuer: &str,
    orders_api_token: Option<&str>,
    headers: &HeaderMap,
    uri: &Uri,
    allow_query: bool,
) -> Result<AuthContext, AuthError> {
    let presented = extract_token(headers)
        .ok_or_else(|| AuthError::unauthorized("unauthorized", "Credenciales requeridas"))?;
    let requested_tenant = extract_requested_tenant(headers, uri, allow_query);

    if let Some(ref req_tenant) = requested_tenant {
        if !is_valid_tenant_id(req_tenant) {
            return Err(AuthError::bad_request(
                "invalid_tenant",
                "Identificador de organización inválido",
            ));
        }
    }

    match presented {
        PresentedToken::BearerOrCookie(token) if looks_like_jwt(&token) => {
            let key = jwt_decoding_key.ok_or_else(|| {
                AuthError::unauthorized(
                    "jwt_not_configured",
                    "JWT_PUBLIC_KEY no configurado en servidor (fail-closed)",
                )
            })?;
            let claims = verify_rs256_jwt(&token, key, jwt_issuer)?;

            let tenant_id = match (claims.role.as_str(), claims.profile.as_deref()) {
                ("admin", Some("portal_admin")) => {
                    match (
                        claims
                            .tenant_id
                            .as_deref()
                            .map(str::trim)
                            .filter(|s| !s.is_empty()),
                        requested_tenant.as_deref(),
                    ) {
                        (Some(claim_t), Some(req_t)) if claim_t != req_t => {
                            return Err(AuthError::forbidden(
                                "cross_tenant_denied",
                                "Acceso cross-tenant rechazado",
                            ));
                        }
                        (Some(claim_t), _) => claim_t.to_string(),
                        (None, Some(req_t)) => req_t.to_string(),
                        (None, None) => {
                            return Err(AuthError::bad_request(
                                "tenant_required",
                                "Se requiere X-Tenant-Id para portal_admin",
                            ));
                        }
                    }
                }
                ("client", _) => {
                    let claim_t = claims
                        .tenant_id
                        .as_deref()
                        .map(str::trim)
                        .filter(|s| !s.is_empty())
                        .ok_or_else(|| {
                            AuthError::forbidden(
                                "tenant_missing",
                                "Token de cliente sin tenantId asignado",
                            )
                        })?;
                    if let Some(ref req_t) = requested_tenant {
                        if req_t != claim_t {
                            return Err(AuthError::forbidden(
                                "cross_tenant_denied",
                                "Acceso cross-tenant rechazado",
                            ));
                        }
                    }
                    claim_t.to_string()
                }
                _ => {
                    return Err(AuthError::forbidden(
                        "forbidden_role",
                        "Combinación de rol/perfil no autorizada",
                    ));
                }
            };

            if !is_valid_tenant_id(&tenant_id) {
                return Err(AuthError::forbidden(
                    "invalid_tenant",
                    "tenantId inválido en token",
                ));
            }

            Ok(AuthContext {
                tenant_id,
                user_id: claims.sub,
                email: claims.email,
                role: claims.role,
                profile: claims.profile.unwrap_or_default(),
                is_machine: false,
                session_id: claims.session_id,
            })
        }
        PresentedToken::BearerOrCookie(token) | PresentedToken::ApiKey(token) => {
            let expected = orders_api_token
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .ok_or_else(|| {
                    AuthError::unauthorized(
                        "unauthorized",
                        "Token de servicio inválido o no configurado",
                    )
                })?;

            if !constant_time_eq(expected.as_bytes(), token.as_bytes()) {
                return Err(AuthError::unauthorized("unauthorized", "Token inválido"));
            }

            // ORDERS_API_TOKEN es solo máquina-a-máquina y nunca hace bypass de tenant.
            let tenant_id = requested_tenant.ok_or_else(|| {
                AuthError::bad_request(
                    "tenant_required",
                    "Integración máquina-a-máquina requiere X-Tenant-Id explícito",
                )
            })?;

            Ok(AuthContext {
                tenant_id,
                user_id: "service:orders-api".to_string(),
                email: None,
                role: "service".to_string(),
                profile: "service".to_string(),
                is_machine: true,
                session_id: None,
            })
        }
    }
}

pub async fn check_tenant_active(
    pg: Option<&tokio_postgres::Client>,
    tenant_id: &str,
) -> Result<(), AuthError> {
    if !is_valid_tenant_id(tenant_id) {
        return Err(AuthError::bad_request(
            "invalid_tenant",
            "Identificador de organización inválido",
        ));
    }

    if let Some(client) = pg {
        if let Ok(rows) = client
            .query(
                "SELECT status FROM portal_tenants WHERE id = $1 LIMIT 1",
                &[&tenant_id],
            )
            .await
        {
            if let Some(row) = rows.first() {
                let status: String = row.get(0);
                if status != "active" {
                    return Err(AuthError::forbidden(
                        "tenant_inactive",
                        "La organización no está activa",
                    ));
                }
            }
        }
    }

    Ok(())
}
