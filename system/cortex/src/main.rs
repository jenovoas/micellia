mod admin_users;
mod auth;
mod bootstrap;
mod catalog;
mod portal;
mod truthsync;

use std::{
    collections::HashMap,
    future::Future,
    io,
    pin::Pin,
    sync::{
        atomic::{AtomicI32, Ordering},
        Arc,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use axum::{
    extract::{
        ws::{Message, WebSocket, WebSocketUpgrade},
        Extension, Path, Query, State,
    },
    http::{header, HeaderMap, HeaderName, HeaderValue, StatusCode, Uri},
    response::IntoResponse,
    routing::{get, patch, post, put},
    Json, Router,
};
use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, BufReader};
use tokio::net::{TcpListener as TokioTcpListener, TcpStream};
use tokio::sync::{broadcast, RwLock};

use crate::admin_users::AdminUsersStore;
use crate::auth::{
    authenticate_request, check_tenant_active, extract_cookie_value, is_valid_tenant_id,
    parse_jwt_issuer, parse_jwt_public_key, parse_non_empty_env, AuthContext, AuthError,
};
use crate::catalog::OrderLine;
use crate::portal::{PortalStore, CALLBACK_PATH, LOGIN_COOKIE, SESSION_COOKIE};
use crate::truthsync::{
    compute_ledger_signature, compute_order_signature, compute_order_status_signature,
    verify_ledger_chain, LedgerRecord, OrderRecord, GENESIS_SIGNATURE,
};

// Configuración por defecto
const DEFAULT_TCP_BIND_ADDR: &str = "127.0.0.1";
const TCP_PORT: u16 = 4000;
const HTTP_PORT: u16 = 8080;
const PG_RETRY_INITIAL_DELAY: Duration = Duration::from_secs(1);
const PG_RETRY_MAX_DELAY: Duration = Duration::from_secs(30);
const CONTENT_SECURITY_POLICY: &str = "default-src 'self'; script-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' data: https://fonts.gstatic.com https://cdn.jsdelivr.net; img-src 'self' data: blob:; media-src 'self'; connect-src 'self' ws: wss:; frame-src 'self'; frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'";
const PERMISSIONS_POLICY: &str = "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()";
pub(crate) const PG_URL: &str = "postgresql://postgres:postgres@localhost:5432/micelia";
const REDIS_URL: &str = "redis://127.0.0.1:6379/";
const DEFAULT_TENANT_ID: &str = "micelia";
const INITIAL_ORDER_STATUS: &str = "Pendiente de pago";
const ORDER_STATUSES: [&str; 5] = [
    INITIAL_ORDER_STATUS,
    "Procesando",
    "Cosechando",
    "En Reparto",
    "Entregado",
];

// Estado del cultivo y la cámara autónoma por organización
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ChamberState {
    tenant_id: String,
    cell_id: String,
    /// `None` hasta que un operador o un sensor informe un estado.
    current_state: Option<String>,
    /// Lecturas `None` hasta que llegue telemetría real.
    temp_raw: Option<i64>,
    hum_raw: Option<i64>,
    co2_raw: Option<i64>,
    diff_press_raw: Option<i64>,
    damper_closed: bool,
    extractor_active: bool,
}

impl ChamberState {
    fn for_tenant(tenant_id: &str) -> Self {
        Self {
            tenant_id: tenant_id.to_string(),
            cell_id: "cell_001".to_string(),
            current_state: None,
            temp_raw: None,
            hum_raw: None,
            co2_raw: None,
            diff_press_raw: None,
            damper_closed: false,
            extractor_active: false,
        }
    }
}

impl Default for ChamberState {
    fn default() -> Self {
        Self::for_tenant(DEFAULT_TENANT_ID)
    }
}

// Telemetría entrante de los sensores del firmware
#[derive(Debug, Deserialize, Serialize, Clone)]
struct TelemetryPayload {
    #[serde(default)]
    tenant_id: Option<String>,
    cell_id: String,
    temp_raw: i64,
    hum_raw: i64,
    co2_raw: i64,
    diff_press_raw: i64,
}

// Acciones solicitadas por el dashboard
#[derive(Debug, Deserialize)]
struct DashboardAction {
    action: String, // "next_state", "trigger_alert"
}

#[derive(Debug, Clone)]
struct TenantBroadcastEvent {
    tenant_id: String,
    /// Correo del comprador en eventos de pedido; limita quién los recibe.
    owner_email: Option<String>,
    payload: serde_json::Value,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct PgRetryConfig {
    initial_delay: Duration,
    max_delay: Duration,
}

impl Default for PgRetryConfig {
    fn default() -> Self {
        Self {
            initial_delay: PG_RETRY_INITIAL_DELAY,
            max_delay: PG_RETRY_MAX_DELAY,
        }
    }
}

impl PgRetryConfig {
    fn next_delay(&self, current: Duration) -> Duration {
        current.saturating_mul(2).min(self.max_delay)
    }
}

type PgConnectionFuture = Pin<Box<dyn Future<Output = Result<(), String>> + Send>>;
type PgConnectOutcome<T> = Result<(T, PgConnectionFuture), String>;

#[derive(Clone, Default)]
struct PgHandle {
    client: Arc<RwLock<Option<Arc<tokio_postgres::Client>>>>,
}

impl PgHandle {
    async fn get(&self) -> Option<Arc<tokio_postgres::Client>> {
        self.client.read().await.clone()
    }

    async fn set(&self, client: Option<Arc<tokio_postgres::Client>>) {
        *self.client.write().await = client;
    }
}

struct AppState {
    chambers: RwLock<HashMap<String, ChamberState>>,
    tx: broadcast::Sender<TenantBroadcastEvent>,
    pg_client: PgHandle,
    #[allow(dead_code)]
    redis_client: Option<redis::aio::Connection>,
    orders_api_token: Option<String>,
    jwt_decoding_key: Option<jsonwebtoken::DecodingKey>,
    jwt_issuer: String,
    /// Ingreso con la cuenta del portal; sin configurar, ningún usuario entra.
    portal: Option<PortalStore>,
    /// Origen público propio para exigir Origin en escrituras con cookie.
    store_origin: Option<String>,
    /// Usuarios del panel y sesiones locales (PIN-130).
    admin_users: AdminUsersStore,
    default_tenant_id: String,
    /// Solo desarrollo: aceptar pedidos en memoria cuando no hay PostgreSQL.
    allow_memory_orders: bool,
    memory_orders: RwLock<HashMap<String, Vec<OrderRecord>>>,
    memory_ledger: RwLock<HashMap<String, Vec<LedgerRecord>>>,
    next_order_id: AtomicI32,
    next_ledger_id: AtomicI32,
}

#[tokio::main]
async fn main() {
    let cli_args: Vec<String> = std::env::args().skip(1).collect();
    if !cli_args.is_empty() {
        std::process::exit(bootstrap::run_cli(cli_args).await);
    }
    println!("Cortex daemon de Micelia inicializado.");

    let pg_url = std::env::var("DATABASE_URL").unwrap_or_else(|_| PG_URL.to_string());
    let redis_url = std::env::var("REDIS_URL").unwrap_or_else(|_| REDIS_URL.to_string());
    let http_port: u16 = std::env::var("PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(HTTP_PORT);
    let tcp_port: u16 = std::env::var("TCP_PORT")
        .ok()
        .and_then(|p| p.parse().ok())
        .unwrap_or(TCP_PORT);
    let tcp_bind_addr = resolve_tcp_bind_addr(std::env::var("TCP_BIND_ADDR").ok(), tcp_port);
    let static_dir = std::env::var("STATIC_DIR").unwrap_or_else(|_| "../dashboard".to_string());
    let default_tenant_id = parse_non_empty_env(std::env::var("DEFAULT_TENANT_ID").ok())
        .filter(|t| is_valid_tenant_id(t))
        .unwrap_or_else(|| DEFAULT_TENANT_ID.to_string());

    // Conexión opcional a Redis (Caché de estado)
    let redis_conn = match redis::Client::open(redis_url.as_str()) {
        Ok(client) => match client.get_tokio_connection().await {
            Ok(conn) => {
                println!(
                    "State Cache: Conectado a Redis en {}",
                    sanitize_database_url(&redis_url)
                );
                Some(conn)
            }
            Err(_) => {
                println!("State Cache: Operando en modo 'Caché local simulado' (Redis offline)");
                None
            }
        },
        Err(_) => {
            println!("State Cache: Operando en modo 'Caché local simulado' (Redis offline)");
            None
        }
    };

    let orders_api_token = parse_non_empty_env(std::env::var("ORDERS_API_TOKEN").ok());
    let jwt_decoding_key = parse_jwt_public_key(std::env::var("JWT_PUBLIC_KEY").ok());
    let jwt_issuer = parse_jwt_issuer(std::env::var("JWT_ISSUER").ok());

    if jwt_decoding_key.is_none() {
        eprintln!("AVISO: JWT_PUBLIC_KEY no configurado o inválido; autenticación de usuarios JWT operará en modo fail-closed (401 Unauthorized).");
    }
    if orders_api_token.is_none() && jwt_decoding_key.is_none() {
        eprintln!("AVISO: Ni JWT_PUBLIC_KEY ni ORDERS_API_TOKEN configurados; endpoints protegidos operarán en modo fail-closed (401 Unauthorized).");
    }

    let (tx, _) = broadcast::channel(100);
    let mut initial_chambers = HashMap::new();
    initial_chambers.insert(
        default_tenant_id.clone(),
        ChamberState::for_tenant(&default_tenant_id),
    );

    let allow_memory_users = std::env::var("MICELIA_ALLOW_MEMORY_USERS").is_ok_and(|v| v == "1");
    let portal = PortalStore::from_env();
    let store_origin = portal.as_ref().map(|p| p.origin.clone()).or_else(|| {
        parse_non_empty_env(std::env::var("STORE_PUBLIC_ORIGIN").ok())
            .map(|o| o.trim_end_matches('/').to_string())
            .filter(|o| portal::valid_base(o))
    });
    let admin_users = AdminUsersStore::new(allow_memory_users);

    let app_state = Arc::new(AppState {
        chambers: RwLock::new(initial_chambers),
        tx,
        pg_client: PgHandle::default(),
        redis_client: redis_conn,
        orders_api_token,
        jwt_decoding_key,
        jwt_issuer,
        portal,
        store_origin,
        admin_users,
        default_tenant_id: default_tenant_id.clone(),
        allow_memory_orders: std::env::var("MICELIA_ALLOW_MEMORY_ORDERS").is_ok_and(|v| v == "1"),
        memory_orders: RwLock::new(HashMap::new()),
        memory_ledger: RwLock::new(HashMap::new()),
        next_order_id: AtomicI32::new(1),
        next_ledger_id: AtomicI32::new(1),
    });

    // PostgreSQL se conecta y reconecta en segundo plano para no bloquear el arranque.
    spawn_pg_supervisors(
        pg_url,
        default_tenant_id.clone(),
        app_state.clone(),
        PgRetryConfig::default(),
    );

    let state_tcp = app_state.clone();
    let state_http = app_state.clone();

    // 1. Iniciar Servidor TCP para Firmware del Nodo (por defecto restringido a loopback 127.0.0.1)
    tokio::spawn(async move {
        let listener = TokioTcpListener::bind(&tcp_bind_addr).await.unwrap();
        println!("TCP Listener: Escuchando firmware en {}", tcp_bind_addr);

        loop {
            if let Ok((socket, addr)) = listener.accept().await {
                let state = state_tcp.clone();
                tokio::spawn(async move {
                    handle_node_connection(socket, addr, state).await;
                });
            }
        }
    });

    // 2. Iniciar Servidor API Axum y WebSockets
    let app = build_app(state_http, static_dir);

    let listener_http = tokio::net::TcpListener::bind(format!("0.0.0.0:{}", http_port))
        .await
        .unwrap();
    println!(
        "API Gateway: Servidor HTTP/WebSocket listo en http://0.0.0.0:{}",
        http_port
    );
    axum::serve(listener_http, app).await.unwrap();
}

impl AppState {
    async fn pg_client(&self) -> Option<Arc<tokio_postgres::Client>> {
        self.pg_client.get().await
    }
}

fn spawn_pg_supervisors(
    pg_url: String,
    default_tenant_id: String,
    app_state: Arc<AppState>,
    retry: PgRetryConfig,
) {
    let main_url = pg_url.clone();
    let connect_url = pg_url.clone();
    let state_for_activation = app_state.clone();
    let tenant_for_activation = default_tenant_id;
    let state_for_deactivation = app_state.clone();
    tokio::spawn(supervise_pg_connection(
        "TruthSync",
        main_url,
        retry,
        move || {
            let url = connect_url.clone();
            async move { connect_pg(&url).await }
        },
        move |client| {
            let state = state_for_activation.clone();
            let tenant = tenant_for_activation.clone();
            async move {
                init_pg_schema(&client, &tenant).await;
                state.pg_client.set(Some(Arc::new(client))).await;
            }
        },
        move || {
            let state = state_for_deactivation.clone();
            async move {
                state.pg_client.set(None).await;
            }
        },
    ));

    let admin_url = pg_url.clone();
    let connect_url = pg_url;
    let state_for_activation = app_state.clone();
    let state_for_deactivation = app_state;
    tokio::spawn(supervise_pg_connection(
        "AdminUsers",
        admin_url,
        retry,
        move || {
            let url = connect_url.clone();
            async move { connect_pg(&url).await }
        },
        move |client| {
            let state = state_for_activation.clone();
            async move {
                state.admin_users.set_pg_client(Some(client)).await;
            }
        },
        move || {
            let state = state_for_deactivation.clone();
            async move {
                state.admin_users.set_pg_client(None).await;
            }
        },
    ));
}

async fn connect_pg(url: &str) -> PgConnectOutcome<tokio_postgres::Client> {
    let (client, connection) = tokio_postgres::connect(url, tokio_postgres::NoTls)
        .await
        .map_err(|error| pg_error_text(&error))?;
    let connection: PgConnectionFuture =
        Box::pin(async move { connection.await.map_err(|error| pg_error_text(&error)) });
    Ok((client, connection))
}

fn pg_error_text(error: &tokio_postgres::Error) -> String {
    match error.as_db_error() {
        Some(db) => format!("{}: {}", db.severity(), db.message()),
        None => format!("{:?}", error),
    }
}

async fn supervise_pg_connection<T, F, Fut, A, AFut, D, DFut>(
    label: &'static str,
    url: String,
    retry: PgRetryConfig,
    mut connect: F,
    activate: A,
    deactivate: D,
) where
    T: Send + 'static,
    F: FnMut() -> Fut + Send,
    Fut: Future<Output = PgConnectOutcome<T>> + Send,
    A: Fn(T) -> AFut + Send,
    AFut: Future<Output = ()> + Send,
    D: Fn() -> DFut + Send,
    DFut: Future<Output = ()> + Send,
{
    let mut delay = retry.initial_delay;
    loop {
        match connect().await {
            Ok((client, connection)) => {
                let (disconnect_tx, mut disconnect_rx) =
                    tokio::sync::oneshot::channel::<Result<(), String>>();
                tokio::spawn(async move {
                    let result = connection.await;
                    let _ = disconnect_tx.send(result);
                });

                let activated = {
                    let activation = activate(client);
                    tokio::pin!(activation);
                    tokio::select! {
                        _ = &mut activation => true,
                        result = &mut disconnect_rx => {
                            log_pg_disconnect(label, result);
                            false
                        }
                    }
                };

                if activated {
                    println!(
                        "{}: Conectado a PostgreSQL en {}",
                        label,
                        sanitize_database_url(&url)
                    );
                    let result = disconnect_rx.await;
                    log_pg_disconnect(label, result);
                }

                deactivate().await;
                println!(
                    "{}: Operando en modo 'Ledger local simulado' (Postgres offline)",
                    label
                );
                delay = retry.initial_delay;
                tokio::time::sleep(delay).await;
            }
            Err(error) => {
                println!(
                    "{}: Operando en modo 'Ledger local simulado' (Postgres offline)",
                    label
                );
                eprintln!(
                    "{}: fallo de conexión a PostgreSQL ({}); reintentando en {:?}",
                    label, error, delay
                );
                tokio::time::sleep(delay).await;
                delay = retry.next_delay(delay);
            }
        }
    }
}

fn log_pg_disconnect(
    label: &str,
    result: Result<Result<(), String>, tokio::sync::oneshot::error::RecvError>,
) {
    match result {
        Ok(Ok(())) => println!("{}: conexión con PostgreSQL cerrada; reconectando", label),
        Ok(Err(error)) => eprintln!(
            "{}: conexión con PostgreSQL perdida ({}); reconectando",
            label, error
        ),
        Err(_) => eprintln!(
            "{}: señal de conexión con PostgreSQL perdida; reconectando",
            label
        ),
    }
}

async fn init_pg_schema(client: &tokio_postgres::Client, default_tenant_id: &str) {
    // Tabla canónica portal_tenants (esquema compatible con pinguinoseguro_web)
    let _ = client
        .execute(
            "CREATE TABLE IF NOT EXISTS portal_tenants (
                id VARCHAR(100) PRIMARY KEY,
                display_name TEXT NOT NULL,
                rut VARCHAR(10),
                legal_name VARCHAR(200),
                status VARCHAR(20) NOT NULL DEFAULT 'active',
                created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
            )",
            &[],
        )
        .await;

    let _ = client
        .execute(
            "INSERT INTO portal_tenants (id, display_name, status) VALUES ($1, $2, 'active') ON CONFLICT (id) DO NOTHING",
            &[&default_tenant_id, &"Micelia"],
        )
        .await;

    // Tabla de ledger IoT / eventos TruthSync
    let _ = client
        .execute(
            "CREATE TABLE IF NOT EXISTS truthsync_ledger (
                id SERIAL PRIMARY KEY,
                timestamp TIMESTAMPTZ DEFAULT NOW(),
                tenant_id TEXT NOT NULL DEFAULT 'micelia',
                cell_id TEXT,
                state_from TEXT,
                state_to TEXT,
                prev_signature TEXT NOT NULL DEFAULT 'genesis',
                signature TEXT
            )",
            &[],
        )
        .await;
    let _ = client
        .execute(
            "ALTER TABLE truthsync_ledger ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'micelia'",
            &[],
        )
        .await;
    let _ = client
        .execute(
            "ALTER TABLE truthsync_ledger ADD COLUMN IF NOT EXISTS prev_signature TEXT NOT NULL DEFAULT 'genesis'",
            &[],
        )
        .await;
    let _ = client
        .execute(
            "CREATE INDEX IF NOT EXISTS truthsync_ledger_tenant_idx ON truthsync_ledger (tenant_id, id)",
            &[],
        )
        .await;

    // Tabla de pedidos TruthSync
    let _ = client
        .execute(
            "CREATE TABLE IF NOT EXISTS truthsync_orders (
                id SERIAL PRIMARY KEY,
                timestamp TIMESTAMPTZ DEFAULT NOW(),
                tenant_id TEXT NOT NULL DEFAULT 'micelia',
                customer_name TEXT,
                customer_email TEXT,
                items TEXT,
                total_amount INT,
                status TEXT DEFAULT 'Procesando',
                prev_signature TEXT NOT NULL DEFAULT 'genesis',
                signature TEXT
            )",
            &[],
        )
        .await;
    let _ = client
        .execute(
            "ALTER TABLE truthsync_orders ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'Procesando'",
            &[],
        )
        .await;
    let _ = client
        .execute(
            "ALTER TABLE truthsync_orders ADD COLUMN IF NOT EXISTS tenant_id TEXT NOT NULL DEFAULT 'micelia'",
            &[],
        )
        .await;
    let _ = client
        .execute(
            "ALTER TABLE truthsync_orders ADD COLUMN IF NOT EXISTS prev_signature TEXT NOT NULL DEFAULT 'genesis'",
            &[],
        )
        .await;
    let _ = client
        .execute(
            "CREATE INDEX IF NOT EXISTS truthsync_orders_tenant_idx ON truthsync_orders (tenant_id, id DESC)",
            &[],
        )
        .await;
}

fn build_app(state: Arc<AppState>, static_dir: String) -> Router {
    let ws_route = Router::new().route("/ws", get(ws_handler)).route_layer(
        axum::middleware::from_fn_with_state(state.clone(), require_ws_auth),
    );

    let protected_routes = Router::new()
        .route("/api/auth/session", get(get_auth_session))
        .route("/api/orders", get(get_orders).post(create_order))
        .route("/api/orders/status", put(update_order_status))
        .route("/api/truthsync/verify", get(verify_truthsync))
        .route(
            "/api/admin/users",
            get(admin_users::list_users).post(admin_users::create_user),
        )
        .route("/api/admin/users/:id", patch(admin_users::update_user))
        .route(
            "/api/admin/users/:id/reset-password",
            post(admin_users::reset_password),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_auth,
        ));

    let public_routes = Router::new()
        .route("/health", get(health_handler))
        .route("/llms.txt", get(llms_txt_handler))
        .route("/sitemap.xml", get(sitemap_handler))
        .route("/api/store/catalog", get(get_store_catalog))
        .route("/api/store/checkout", post(public_checkout))
        .route("/api/store/orders/:id", get(get_public_order_status))
        .route("/api/admin/auth/login", post(admin_users::login))
        .route("/api/auth/portal/start", get(portal_login_start))
        .route(CALLBACK_PATH, get(portal_login_callback))
        .route("/api/auth/portal/logout", post(portal_logout));

    Router::new()
        .merge(public_routes)
        .merge(ws_route)
        .merge(protected_routes)
        .fallback_service(tower_http::services::ServeDir::new(static_dir))
        .layer(axum::middleware::from_fn(apply_security_headers))
        .with_state(state)
}

async fn llms_txt_handler() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "text/plain; charset=utf-8")],
        include_str!("../../dashboard/llms.txt"),
    )
}

async fn sitemap_handler() -> impl IntoResponse {
    (
        [(header::CONTENT_TYPE, "application/xml; charset=utf-8")],
        include_str!("../../dashboard/sitemap.xml"),
    )
}

async fn apply_security_headers(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let mut response = next.run(request).await;
    let headers = response.headers_mut();
    for (name, value) in [
        ("x-content-type-options", "nosniff"),
        ("x-frame-options", "SAMEORIGIN"),
        ("permissions-policy", PERMISSIONS_POLICY),
        ("content-security-policy", CONTENT_SECURITY_POLICY),
    ] {
        headers.insert(
            HeaderName::from_static(name),
            HeaderValue::from_static(value),
        );
    }
    headers
        .entry(header::REFERRER_POLICY)
        .or_insert(HeaderValue::from_static("strict-origin-when-cross-origin"));
    response
}

fn resolve_tcp_bind_addr(raw: Option<String>, port: u16) -> String {
    let host = parse_non_empty_env(raw).unwrap_or_else(|| DEFAULT_TCP_BIND_ADDR.to_string());
    format!("{}:{}", host, port)
}

/// Redacta credenciales (`usuario:password@`) y parámetros de consulta/fragmento
/// de una cadena de conexión para evitar exposición de secretos en logs.
fn sanitize_database_url(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "<redacted>".to_string();
    }

    let Some(scheme_end) = trimmed.find("://") else {
        return "<redacted>".to_string();
    };

    let scheme = &trimmed[..scheme_end];
    if scheme.is_empty() {
        return "<redacted>".to_string();
    }

    let rest = &trimmed[scheme_end + 3..];
    // Buscar `@` antes de recortar `/`, `?` o `#` para que contraseñas sin
    // percent-encoding que contengan esos caracteres no trunquen la autoridad.
    let after_userinfo = match rest.rfind('@') {
        Some(idx) => &rest[idx + 1..],
        None => rest,
    };

    let without_query = match after_userinfo.find(['?', '#']) {
        Some(idx) => &after_userinfo[..idx],
        None => after_userinfo,
    };

    let (host_port, path) = match without_query.find('/') {
        Some(idx) => (&without_query[..idx], &without_query[idx..]),
        None => (without_query, ""),
    };

    if host_port.is_empty() || !is_plausible_host_port(host_port) {
        return format!("{}://<redacted>", scheme);
    }

    format!("{}://{}{}", scheme, host_port, path)
}

fn is_plausible_host_port(host_port: &str) -> bool {
    if let Some(rest) = host_port.strip_prefix('[') {
        let Some((ipv6, after_bracket)) = rest.split_once(']') else {
            return false;
        };
        if ipv6.is_empty() {
            return false;
        }
        return after_bracket.is_empty()
            || after_bracket
                .strip_prefix(':')
                .is_some_and(|port| port.parse::<u16>().is_ok());
    }

    match host_port.split_once(':') {
        Some((host, port)) => !host.is_empty() && port.parse::<u16>().is_ok(),
        None => true,
    }
}

fn current_utc_timestamp() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    // Conversión simple civil_from_days (Howard Hinnant) para ISO-8601 UTC sin dependencias extra
    let days = secs.div_euclid(86400);
    let secs_of_day = secs.rem_euclid(86400);
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;

    let z = days + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = (yoe as i64) + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = y + if m <= 2 { 1 } else { 0 };

    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}Z",
        year, m, d, hour, minute, second
    )
}

async fn health_handler() -> impl IntoResponse {
    Json(serde_json::json!({
        "status": "ok",
        "service": "micelia-cortex",
        "timestamp": current_utc_timestamp(),
    }))
}

async fn require_auth(
    State(state): State<Arc<AppState>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    let writes = !matches!(request.method().as_str(), "GET" | "HEAD" | "OPTIONS");
    authorize_request(state, request, next, false, writes).await
}

async fn require_ws_auth(
    State(state): State<Arc<AppState>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    authorize_request(state, request, next, true, true).await
}

async fn authorize_request(
    state: Arc<AppState>,
    mut request: axum::extract::Request,
    next: axum::middleware::Next,
    allow_query: bool,
    needs_origin: bool,
) -> axum::response::Response {
    let auth = match authenticate_request(
        state.jwt_decoding_key.as_ref(),
        &state.jwt_issuer,
        state.orders_api_token.as_deref(),
        request.headers(),
        request.uri(),
        allow_query,
    ) {
        Ok(ctx) => ctx,
        Err(err) => match admin_users::authenticate_local_session(
            &state,
            request.headers(),
            request.uri(),
            allow_query,
        )
        .await
        {
            Ok(Some(ctx)) => ctx,
            Ok(None) => return err.into_response(),
            Err(local_err) => return local_err.into_response(),
        },
    };

    // La cookie viaja sola desde cualquier subdominio: se exige el origen propio.
    let by_cookie = !request.headers().contains_key(header::AUTHORIZATION)
        && !request.headers().contains_key("x-api-key");
    if needs_origin && by_cookie && !own_origin(&state, request.headers()) {
        return AuthError::forbidden("bad_origin", "Origen no autorizado").into_response();
    }

    if let Err(err) = check_store_session(&state, &auth).await {
        return err.into_response();
    }

    let pg = state.pg_client().await;
    if let Err(err) = check_tenant_active(pg.as_deref(), &auth.tenant_id).await {
        return err.into_response();
    }

    request.extensions_mut().insert(auth);
    next.run(request).await
}

fn own_origin(state: &AppState, headers: &HeaderMap) -> bool {
    let origin = headers.get(header::ORIGIN).and_then(|v| v.to_str().ok());
    origin.is_some()
        && (state
            .portal
            .as_ref()
            .is_some_and(|portal| origin == Some(portal.origin.as_str()))
            || state
                .store_origin
                .as_deref()
                .is_some_and(|own| origin == Some(own)))
}

/// Las sesiones de usuario valen mientras el portal las confirme (falla cerrado).
/// Las sesiones locales del panel se validan por token opaco y usuario activo en
/// `authenticate_local_session`, así que aquí se omiten.
async fn check_store_session(state: &AppState, auth: &AuthContext) -> Result<(), AuthError> {
    if auth.is_machine || auth.session_id.is_none() {
        return Ok(());
    }
    let unavailable =
        || AuthError::unavailable("portal_unavailable", "No se pudo validar la sesión");
    let portal = state.portal.as_ref().ok_or_else(unavailable)?;
    let id = auth.session_id.as_deref().unwrap_or_default();
    match portal.is_active(id).await {
        Ok(true) => Ok(()),
        Ok(false) => Err(AuthError::unauthorized("session_revoked", "Sesión cerrada")),
        Err(()) => Err(unavailable()),
    }
}

fn see_other(location: &str, cookies: &[String]) -> axum::response::Response {
    let mut response = StatusCode::SEE_OTHER.into_response();
    let headers = response.headers_mut();
    if let Ok(value) = HeaderValue::from_str(location) {
        headers.insert(header::LOCATION, value);
    }
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        header::REFERRER_POLICY,
        HeaderValue::from_static("no-referrer"),
    );
    for cookie in cookies {
        if let Ok(value) = HeaderValue::from_str(cookie) {
            headers.append(header::SET_COOKIE, value);
        }
    }
    response
}

fn host_cookie(name: &str, value: &str, max_age: u64) -> String {
    format!("{name}={value}; Max-Age={max_age}; Path=/; HttpOnly; Secure; SameSite=Lax")
}

async fn portal_login_start(State(state): State<Arc<AppState>>) -> axum::response::Response {
    let Some(portal) = state.portal.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (login_state, verifier, url) = portal.begin_login();
    let cookie = host_cookie(LOGIN_COOKIE, &format!("{login_state}.{verifier}"), 600);
    see_other(&url, &[cookie])
}

#[derive(Debug, Deserialize)]
struct PortalCallback {
    state: Option<String>,
    code: Option<String>,
    error: Option<String>,
}

async fn portal_login_callback(
    State(state): State<Arc<AppState>>,
    Query(query): Query<PortalCallback>,
    headers: HeaderMap,
) -> axum::response::Response {
    let Some(portal) = state.portal.as_ref() else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let clear = host_cookie(LOGIN_COOKIE, "", 0);
    let fail = |reason: &str| see_other(&format!("/admin.html?login={reason}"), &[clear.clone()]);

    let pending = extract_cookie_value(&headers, LOGIN_COOKIE);
    let Some((expected, verifier)) = pending.as_deref().and_then(|v| v.split_once('.')) else {
        return fail("failed");
    };
    if query.state.as_deref() != Some(expected) {
        return fail("failed");
    }
    if query.error.is_some() {
        return fail("denied");
    }
    let Some(code) = query.code.as_deref() else {
        return fail("failed");
    };
    let Ok(token) = portal.exchange(code, verifier).await else {
        return fail("failed");
    };

    // Se valida el token recibido con las mismas reglas que cualquier petición.
    let mut presented = HeaderMap::new();
    let Ok(bearer) = HeaderValue::from_str(&format!("Bearer {token}")) else {
        return fail("failed");
    };
    presented.insert(header::AUTHORIZATION, bearer);
    let auth = authenticate_request(
        state.jwt_decoding_key.as_ref(),
        &state.jwt_issuer,
        None,
        &presented,
        &Uri::from_static("/"),
        false,
    );
    match auth {
        Ok(auth) if !auth.is_machine && auth.manages_orders() => see_other(
            "/admin.html",
            &[host_cookie(SESSION_COOKIE, &token, 3600), clear],
        ),
        _ => fail("denied"),
    }
}

async fn portal_logout(
    State(state): State<Arc<AppState>>,
    headers: HeaderMap,
) -> axum::response::Response {
    if !own_origin(&state, &headers) {
        return AuthError::forbidden("bad_origin", "Origen no autorizado").into_response();
    }
    let token = extract_cookie_value(&headers, SESSION_COOKIE);
    let mut revoked = true;
    if let Some(token) = token {
        if auth::looks_like_jwt(&token) {
            if let Some(portal) = state.portal.as_ref() {
                let mut presented = HeaderMap::new();
                if let Ok(bearer) = HeaderValue::from_str(&format!("Bearer {token}")) {
                    presented.insert(header::AUTHORIZATION, bearer);
                }
                // Un token inválido o vencido ya no da acceso: no hay nada que revocar.
                if let Ok(auth) = authenticate_request(
                    state.jwt_decoding_key.as_ref(),
                    &state.jwt_issuer,
                    None,
                    &presented,
                    &Uri::from_static("/"),
                    false,
                ) {
                    if let Some(id) = auth.session_id.as_deref() {
                        revoked = portal.revoke(id).await.is_ok();
                    }
                }
            }
        } else {
            revoked = state.admin_users.revoke_session(&token).await.is_ok();
        }
    }
    let status = if revoked {
        StatusCode::OK
    } else {
        StatusCode::SERVICE_UNAVAILABLE
    };
    let mut response = (status, Json(serde_json::json!({ "revoked": revoked }))).into_response();
    if let Ok(value) = HeaderValue::from_str(&host_cookie(SESSION_COOKIE, "", 0)) {
        response.headers_mut().insert(header::SET_COOKIE, value);
    }
    response
}

async fn get_auth_session(Extension(auth): Extension<AuthContext>) -> impl IntoResponse {
    Json(serde_json::json!({
        "authenticated": true,
        "sub": auth.user_id,
        "email": auth.email,
        "role": auth.role,
        "profile": auth.profile,
        "tenant_id": auth.tenant_id,
        "is_machine": auth.is_machine,
    }))
}

#[derive(Debug, Deserialize)]
struct StoreQuery {
    tenant_id: Option<String>,
}

#[derive(Debug, Deserialize)]
struct PublicOrderTrackQuery {
    email: String,
    tenant_id: Option<String>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
struct PublicCheckoutPayload {
    tenant_id: Option<String>,
    customer_name: String,
    customer_email: String,
    customer_phone: String,
    delivery_address: String,
    lines: Vec<OrderLine>,
}

async fn resolve_public_tenant(
    state: &AppState,
    requested: Option<String>,
) -> Result<String, AuthError> {
    let tenant_id = requested
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| state.default_tenant_id.clone());

    let pg = state.pg_client().await;
    check_tenant_active(pg.as_deref(), &tenant_id).await?;
    Ok(tenant_id)
}

async fn get_store_catalog(
    State(state): State<Arc<AppState>>,
    Query(query): Query<StoreQuery>,
) -> Result<impl IntoResponse, AuthError> {
    let tenant_id = resolve_public_tenant(&state, query.tenant_id).await?;

    let products = catalog::published();

    Ok(Json(serde_json::json!({
        "tenant_id": tenant_id,
        "products": products
    })))
}

async fn public_checkout(
    State(state): State<Arc<AppState>>,
    Json(payload): Json<PublicCheckoutPayload>,
) -> Result<impl IntoResponse, AuthError> {
    let tenant_id = resolve_public_tenant(&state, payload.tenant_id).await?;

    if payload.customer_phone.trim().is_empty() || payload.delivery_address.trim().is_empty() {
        return Err(AuthError::bad_request(
            "invalid_order",
            "Teléfono y dirección de despacho son obligatorios",
        ));
    }

    let order = build_order(&OrderPayload {
        tenant_id: Some(tenant_id.clone()),
        customer_name: payload.customer_name,
        customer_email: payload.customer_email,
        customer_phone: payload.customer_phone,
        delivery_address: payload.delivery_address,
        lines: payload.lines,
    })?;

    let created = insert_tenant_order(&state, &tenant_id, &order).await?;
    Ok(Json(order_created_response(&created)))
}

struct NewOrder {
    customer_name: String,
    customer_email: String,
    items: String,
    total_amount: i32,
}

/// Valida el pedido y calcula detalle y total desde el catálogo.
fn build_order(payload: &OrderPayload) -> Result<NewOrder, AuthError> {
    let name = payload.customer_name.trim();
    let email = payload.customer_email.trim();
    if name.is_empty() || email.is_empty() {
        return Err(AuthError::bad_request(
            "invalid_order",
            "Nombre y correo son obligatorios",
        ));
    }
    let quote = catalog::quote(&payload.lines).ok_or_else(|| {
        AuthError::bad_request("invalid_lines", "Productos o cantidades no válidos")
    })?;

    let contact: Vec<String> = [
        ("Despacho", payload.delivery_address.trim()),
        ("Teléfono", payload.customer_phone.trim()),
    ]
    .iter()
    .filter(|(_, value)| !value.is_empty())
    .map(|(label, value)| format!("{}: {}", label, value))
    .collect();
    let items = if contact.is_empty() {
        quote.items
    } else {
        format!("{} ({})", quote.items, contact.join(" · "))
    };

    Ok(NewOrder {
        customer_name: name.to_string(),
        customer_email: email.to_string(),
        items,
        total_amount: quote.total_amount,
    })
}

fn order_created_response(created: &OrderRecord) -> serde_json::Value {
    serde_json::json!({
        "status": "success",
        "id": created.id,
        "tenant_id": created.tenant_id,
        "order_status": created.status,
        "total_amount": created.total_amount,
        "prev_signature": created.prev_signature,
        "signature": created.signature,
    })
}

async fn get_public_order_status(
    State(state): State<Arc<AppState>>,
    Path(order_id): Path<i32>,
    Query(query): Query<PublicOrderTrackQuery>,
) -> Result<impl IntoResponse, (StatusCode, Json<serde_json::Value>)> {
    let tenant_id = resolve_public_tenant(&state, query.tenant_id)
        .await
        .map_err(|e| {
            (
                e.status,
                Json(serde_json::json!({ "status": "error", "error": e.code })),
            )
        })?;
    let email = query.email.trim().to_lowercase();
    if email.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "status": "error", "error": "email_required" })),
        ));
    }

    let orders = fetch_tenant_orders(&state, &tenant_id).await;
    if let Some(order) = orders
        .into_iter()
        .find(|o| o.id == order_id && o.customer_email.to_lowercase() == email)
    {
        Ok(Json(serde_json::json!({
            "id": order.id,
            "tenant_id": order.tenant_id,
            "timestamp": order.timestamp,
            "items": order.items,
            "total_amount": order.total_amount,
            "status": order.status,
            "prev_signature": order.prev_signature,
            "signature": order.signature,
        })))
    } else {
        Err((
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({ "status": "error", "error": "order_not_found" })),
        ))
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
struct OrderPayload {
    #[serde(default)]
    tenant_id: Option<String>,
    customer_name: String,
    customer_email: String,
    #[serde(default)]
    customer_phone: String,
    #[serde(default)]
    delivery_address: String,
    lines: Vec<OrderLine>,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
struct OrderStatusPayload {
    #[serde(default)]
    tenant_id: Option<String>,
    order_id: i32,
    new_status: String,
}

async fn get_orders(
    State(state): State<Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
) -> impl IntoResponse {
    Json(fetch_visible_orders(&state, &auth).await)
}

async fn fetch_visible_orders(state: &AppState, auth: &AuthContext) -> Vec<OrderRecord> {
    let mut orders = fetch_tenant_orders(state, &auth.tenant_id).await;
    orders.retain(|o| auth.can_see_order_of(&o.customer_email));
    orders
}

async fn create_order(
    State(state): State<Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
    Json(payload): Json<OrderPayload>,
) -> Result<impl IntoResponse, AuthError> {
    if let Some(ref body_tenant) = payload.tenant_id {
        if body_tenant.trim() != auth.tenant_id {
            return Err(AuthError::forbidden(
                "cross_tenant_denied",
                "No puedes crear pedidos para otra organización",
            ));
        }
    }

    let order = build_order(&payload)?;
    if !auth.can_see_order_of(&order.customer_email) {
        return Err(AuthError::forbidden(
            "foreign_order_denied",
            "Solo puedes crear pedidos a tu propio correo",
        ));
    }

    let created = insert_tenant_order(&state, &auth.tenant_id, &order).await?;
    Ok(Json(order_created_response(&created)))
}

async fn update_order_status(
    State(state): State<Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
    Json(payload): Json<OrderStatusPayload>,
) -> Result<impl IntoResponse, (StatusCode, Json<serde_json::Value>)> {
    if let Some(ref body_tenant) = payload.tenant_id {
        if body_tenant.trim() != auth.tenant_id {
            return Err((
                StatusCode::FORBIDDEN,
                Json(serde_json::json!({
                    "status": "error",
                    "error": "cross_tenant_denied"
                })),
            ));
        }
    }

    if !auth.manages_orders() {
        return Err((
            StatusCode::FORBIDDEN,
            Json(serde_json::json!({ "status": "error", "error": "forbidden_role" })),
        ));
    }
    if !ORDER_STATUSES.contains(&payload.new_status.as_str()) {
        return Err((
            StatusCode::BAD_REQUEST,
            Json(serde_json::json!({ "status": "error", "error": "invalid_status" })),
        ));
    }

    match update_tenant_order_status(
        &state,
        &auth.tenant_id,
        payload.order_id,
        &payload.new_status,
    )
    .await
    {
        Some((prev_sig, signature)) => Ok(Json(serde_json::json!({
            "status": "success",
            "tenant_id": auth.tenant_id,
            "order_id": payload.order_id,
            "new_status": payload.new_status,
            "prev_signature": prev_sig,
            "signature": signature,
        }))),
        None => Err((
            StatusCode::NOT_FOUND,
            Json(serde_json::json!({
                "status": "error",
                "error": "order_not_found"
            })),
        )),
    }
}

async fn verify_truthsync(
    State(state): State<Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
) -> impl IntoResponse {
    let entries = fetch_tenant_ledger(&state, &auth.tenant_id).await;
    let valid = verify_ledger_chain(&entries);
    let orders = fetch_visible_orders(&state, &auth).await;

    Json(serde_json::json!({
        "tenant_id": auth.tenant_id,
        "chain_valid": valid,
        "ledger_entries": entries.len(),
        "orders_count": orders.len(),
        "latest_ledger_signature": entries.last().map(|e| e.signature.clone()),
        "latest_order_signature": orders.first().map(|o| o.signature.clone()),
    }))
}

async fn fetch_tenant_orders(state: &AppState, tenant_id: &str) -> Vec<OrderRecord> {
    if let Some(pg) = state.pg_client().await {
        let mut orders = Vec::new();
        let rows = pg
            .query(
                "SELECT id, tenant_id, timestamp::text, customer_name, customer_email, items, total_amount, status, prev_signature, signature
                 FROM truthsync_orders WHERE tenant_id = $1 ORDER BY id DESC",
                &[&tenant_id],
            )
            .await;
        if let Ok(rows_list) = rows {
            for row in rows_list {
                orders.push(OrderRecord {
                    id: row.get(0),
                    tenant_id: row.get(1),
                    timestamp: row.get(2),
                    customer_name: row.get(3),
                    customer_email: row.get(4),
                    items: row.get(5),
                    total_amount: row.get(6),
                    status: row.get(7),
                    prev_signature: row.get(8),
                    signature: row.get(9),
                });
            }
        }
        orders
    } else {
        let guard = state.memory_orders.read().await;
        let mut list = guard.get(tenant_id).cloned().unwrap_or_default();
        list.reverse(); // Orden DESC igual que SQL
        list
    }
}

async fn insert_tenant_order(
    state: &AppState,
    tenant_id: &str,
    order: &NewOrder,
) -> Result<OrderRecord, AuthError> {
    let not_saved = || {
        AuthError::unavailable(
            "order_not_saved",
            "No se pudo guardar el pedido. Inténtalo nuevamente más tarde",
        )
    };
    let pg = state.pg_client().await;

    let prev_signature = if let Some(ref pg) = pg {
        pg.query_opt(
            "SELECT signature FROM truthsync_orders WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1",
            &[&tenant_id],
        )
        .await
        .map_err(|e| {
            eprintln!("TruthSync Order Error: No se pudo leer PostgreSQL: {}", e);
            not_saved()
        })?
        .map(|row| row.get::<_, String>(0))
        .unwrap_or_else(|| GENESIS_SIGNATURE.to_string())
    } else if state.allow_memory_orders {
        let guard = state.memory_orders.read().await;
        guard
            .get(tenant_id)
            .and_then(|v| v.last())
            .map(|o| o.signature.clone())
            .unwrap_or_else(|| GENESIS_SIGNATURE.to_string())
    } else {
        eprintln!("TruthSync Order Error: sin PostgreSQL; pedido rechazado");
        return Err(not_saved());
    };

    let signature = compute_order_signature(
        &prev_signature,
        tenant_id,
        &order.customer_email,
        &order.items,
        order.total_amount,
    );

    println!(
        "TruthSync Order Ledger [{}]: Registrando pedido de {} (Firma: {})",
        tenant_id, order.customer_name, signature
    );

    let now = current_utc_timestamp();
    let new_id = if let Some(ref pg) = pg {
        pg.query_one(
            "INSERT INTO truthsync_orders (tenant_id, customer_name, customer_email, items, total_amount, status, prev_signature, signature)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id",
            &[
                &tenant_id,
                &order.customer_name,
                &order.customer_email,
                &order.items,
                &order.total_amount,
                &INITIAL_ORDER_STATUS,
                &prev_signature,
                &signature,
            ],
        )
        .await
        .map_err(|e| {
            eprintln!("TruthSync Order Error: No se pudo escribir en PostgreSQL: {}", e);
            not_saved()
        })?
        .get(0)
    } else {
        state.next_order_id.fetch_add(1, Ordering::SeqCst)
    };

    let record = OrderRecord {
        id: new_id,
        tenant_id: tenant_id.to_string(),
        timestamp: now,
        customer_name: order.customer_name.clone(),
        customer_email: order.customer_email.clone(),
        items: order.items.clone(),
        total_amount: order.total_amount,
        status: INITIAL_ORDER_STATUS.to_string(),
        prev_signature: prev_signature.clone(),
        signature: signature.clone(),
    };

    if pg.is_none() {
        let mut guard = state.memory_orders.write().await;
        guard
            .entry(tenant_id.to_string())
            .or_default()
            .push(record.clone());
    }

    log_state_transition(
        state,
        tenant_id,
        &format!("order:{}", new_id),
        "NEW",
        INITIAL_ORDER_STATUS,
    )
    .await;

    let order_msg = serde_json::json!({
        "type": "order",
        "tenant_id": tenant_id,
        "id": new_id,
        "customer_name": order.customer_name,
        "total_amount": order.total_amount,
        "prev_signature": prev_signature,
        "signature": signature,
    });
    let _ = state.tx.send(TenantBroadcastEvent {
        tenant_id: tenant_id.to_string(),
        owner_email: Some(order.customer_email.clone()),
        payload: order_msg,
    });

    Ok(record)
}

async fn update_tenant_order_status(
    state: &AppState,
    tenant_id: &str,
    order_id: i32,
    new_status: &str,
) -> Option<(String, String)> {
    let old_status: String;
    let prev_sig: String;
    let signature: String;
    let owner_email: String;

    if let Some(pg) = state.pg_client().await {
        let existing = pg
            .query_opt(
                "SELECT status, signature, customer_email FROM truthsync_orders WHERE id = $1 AND tenant_id = $2",
                &[&order_id, &tenant_id],
            )
            .await
            .ok()
            .flatten();

        let Some(row) = existing else {
            return None;
        };
        old_status = row.get(0);
        prev_sig = row.get(1);
        owner_email = row.get(2);
        signature = compute_order_status_signature(&prev_sig, tenant_id, order_id, new_status);

        let res = pg
            .execute(
                "UPDATE truthsync_orders SET status = $1, prev_signature = $2, signature = $3 WHERE id = $4 AND tenant_id = $5",
                &[&new_status, &prev_sig, &signature, &order_id, &tenant_id],
            )
            .await;

        match res {
            Ok(rows) if rows > 0 => {}
            _ => return None,
        }
    } else {
        let mut guard = state.memory_orders.write().await;
        let orders = guard.get_mut(tenant_id)?;
        let order = orders.iter_mut().find(|o| o.id == order_id)?;
        old_status = order.status.clone();
        prev_sig = order.signature.clone();
        owner_email = order.customer_email.clone();
        signature = compute_order_status_signature(&prev_sig, tenant_id, order_id, new_status);
        order.status = new_status.to_string();
        order.prev_signature = prev_sig.clone();
        order.signature = signature.clone();
    }

    println!(
        "TruthSync Delivery Ledger [{}]: Actualizando pedido #{} a {} (Firma: {})",
        tenant_id, order_id, new_status, signature
    );

    log_state_transition(
        state,
        tenant_id,
        &format!("order:{}", order_id),
        &old_status,
        new_status,
    )
    .await;

    let update_msg = serde_json::json!({
        "type": "order_status_update",
        "tenant_id": tenant_id,
        "order_id": order_id,
        "new_status": new_status,
        "prev_signature": prev_sig,
        "signature": signature,
    });
    let _ = state.tx.send(TenantBroadcastEvent {
        tenant_id: tenant_id.to_string(),
        owner_email: Some(owner_email),
        payload: update_msg,
    });

    Some((prev_sig, signature))
}

async fn fetch_tenant_ledger(state: &AppState, tenant_id: &str) -> Vec<LedgerRecord> {
    if let Some(pg) = state.pg_client().await {
        let mut entries = Vec::new();
        let rows = pg
            .query(
                "SELECT id, tenant_id, timestamp::text, cell_id, state_from, state_to, prev_signature, signature
                 FROM truthsync_ledger WHERE tenant_id = $1 ORDER BY id ASC",
                &[&tenant_id],
            )
            .await;
        if let Ok(rows_list) = rows {
            for row in rows_list {
                entries.push(LedgerRecord {
                    id: row.get(0),
                    tenant_id: row.get(1),
                    timestamp: row.get(2),
                    cell_id: row.get(3),
                    state_from: row.get(4),
                    state_to: row.get(5),
                    prev_signature: row.get(6),
                    signature: row.get(7),
                });
            }
        }
        entries
    } else {
        let guard = state.memory_ledger.read().await;
        guard.get(tenant_id).cloned().unwrap_or_default()
    }
}

// Escribir en el ledger inmutable de TruthSync encadenado por organización
async fn log_state_transition(
    state: &AppState,
    tenant_id: &str,
    cell_id: &str,
    from: &str,
    to: &str,
) {
    let pg = state.pg_client().await;
    let prev_signature = if let Some(ref pg) = pg {
        pg.query_opt(
            "SELECT signature FROM truthsync_ledger WHERE tenant_id = $1 ORDER BY id DESC LIMIT 1",
            &[&tenant_id],
        )
        .await
        .ok()
        .flatten()
        .map(|row| row.get::<_, String>(0))
        .unwrap_or_else(|| GENESIS_SIGNATURE.to_string())
    } else {
        let guard = state.memory_ledger.read().await;
        guard
            .get(tenant_id)
            .and_then(|v| v.last())
            .map(|e| e.signature.clone())
            .unwrap_or_else(|| GENESIS_SIGNATURE.to_string())
    };

    let signature = compute_ledger_signature(&prev_signature, tenant_id, cell_id, from, to);
    println!(
        "TruthSync Ledger [{}]: Registrando cambio {} -> {} (Firma: {})",
        tenant_id, from, to, signature
    );

    if let Some(ref pg) = pg {
        let res = pg
            .execute(
                "INSERT INTO truthsync_ledger (tenant_id, cell_id, state_from, state_to, prev_signature, signature)
                 VALUES ($1, $2, $3, $4, $5, $6)",
                &[
                    &tenant_id,
                    &cell_id,
                    &from,
                    &to,
                    &prev_signature,
                    &signature,
                ],
            )
            .await;
        if let Err(e) = res {
            eprintln!("TruthSync Error: No se pudo escribir en PostgreSQL: {}", e);
        }
    } else {
        let id = state.next_ledger_id.fetch_add(1, Ordering::SeqCst);
        let entry = LedgerRecord {
            id,
            tenant_id: tenant_id.to_string(),
            timestamp: current_utc_timestamp(),
            cell_id: cell_id.to_string(),
            state_from: from.to_string(),
            state_to: to.to_string(),
            prev_signature,
            signature,
        };
        let mut guard = state.memory_ledger.write().await;
        guard.entry(tenant_id.to_string()).or_default().push(entry);
    }
}

const MAX_TELEMETRY_FRAME_BYTES: usize = 4096;

// Cada muestra de telemetría ocupa una línea JSON terminada en '\n'.
async fn handle_node_connection(
    socket: TcpStream,
    addr: std::net::SocketAddr,
    state: Arc<AppState>,
) {
    println!("TCP Listener: Nodo conectado desde {}", addr);
    let mut reader = BufReader::new(socket);
    let mut frame = Vec::new();

    loop {
        match read_bounded_line(&mut reader, &mut frame).await {
            Ok(0) => {
                println!("TCP Listener: Nodo desconectado {}", addr);
                break;
            }
            Ok(_) => {
                let telemetry = match parse_telemetry_frame(&frame) {
                    Ok(telemetry) => telemetry,
                    Err(error) => {
                        eprintln!("TCP Listener: JSON inválido desde {}: {}", addr, error);
                        continue;
                    }
                };

                let tenant_id = telemetry
                    .tenant_id
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty() && is_valid_tenant_id(s))
                    .unwrap_or(&state.default_tenant_id)
                    .to_string();

                let mut transition_to_log: Option<(String, String)> = None;
                let snapshot = {
                    let mut chambers = state.chambers.write().await;
                    let chamber = chambers
                        .entry(tenant_id.clone())
                        .or_insert_with(|| ChamberState::for_tenant(&tenant_id));

                    chamber.cell_id = telemetry.cell_id.clone();
                    chamber.temp_raw = Some(telemetry.temp_raw);
                    chamber.hum_raw = Some(telemetry.hum_raw);
                    chamber.co2_raw = Some(telemetry.co2_raw);
                    chamber.diff_press_raw = Some(telemetry.diff_press_raw);

                    let co2_ppm = telemetry.co2_raw / 216000;
                    chamber.extractor_active = co2_ppm > 800;

                    let state_now = chamber.current_state.as_deref().unwrap_or("SIN_DATOS");
                    if telemetry.diff_press_raw < 500
                        && state_now != "CONTAMINACION_ALERTA"
                        && state_now != "SANITIZACION"
                    {
                        let old_state = state_now.to_string();
                        chamber.current_state = Some("CONTAMINACION_ALERTA".to_string());
                        chamber.damper_closed = true;
                        println!("MIP ALERT [{}]: ¡Pérdida de flujo de aire detectada! Hermetización activa. Transición: {} -> CONTAMINACION_ALERTA", tenant_id, old_state);
                        transition_to_log = Some((chamber.cell_id.clone(), old_state));
                    }

                    chamber.clone()
                };

                if let Some((cell_id, old_state)) = transition_to_log {
                    log_state_transition(
                        &state,
                        &tenant_id,
                        &cell_id,
                        &old_state,
                        "CONTAMINACION_ALERTA",
                    )
                    .await;
                }

                let _ = state.tx.send(TenantBroadcastEvent {
                    tenant_id,
                    owner_email: None,
                    payload: serde_json::to_value(snapshot).unwrap(),
                });
            }
            Err(error) => {
                eprintln!("TCP Listener Error desde {}: {}", addr, error);
                break;
            }
        }
    }
}

async fn read_bounded_line<R>(reader: &mut R, frame: &mut Vec<u8>) -> io::Result<usize>
where
    R: AsyncBufRead + Unpin,
{
    frame.clear();
    loop {
        let (consumed, complete) = {
            let available = reader.fill_buf().await?;
            if available.is_empty() {
                if frame.is_empty() {
                    return Ok(0);
                }
                return Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "telemetry frame ended before newline",
                ));
            }

            let newline = available.iter().position(|byte| *byte == b'\n');
            let consumed = newline.map_or(available.len(), |index| index + 1);
            if frame.len() + consumed > MAX_TELEMETRY_FRAME_BYTES {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "telemetry frame exceeds maximum size",
                ));
            }

            frame.extend_from_slice(&available[..consumed]);
            (consumed, newline.is_some())
        };
        reader.consume(consumed);
        if complete {
            return Ok(frame.len());
        }
    }
}

fn parse_telemetry_frame(frame: &[u8]) -> Result<TelemetryPayload, serde_json::Error> {
    serde_json::from_slice(frame)
}

// Manejador del canal de WebSockets aislado por tenant_id
async fn ws_handler(
    ws: WebSocketUpgrade,
    State(state): State<Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
) -> impl IntoResponse {
    ws.on_upgrade(move |socket| handle_websocket(socket, state, auth))
}

async fn handle_websocket(mut socket: WebSocket, state: Arc<AppState>, auth: AuthContext) {
    let tenant_id = auth.tenant_id.clone();
    println!(
        "WebSocket: Cliente del Dashboard conectado (tenant={}, user={}).",
        tenant_id, auth.user_id
    );

    let current_chamber = {
        let mut chambers = state.chambers.write().await;
        chambers
            .entry(tenant_id.clone())
            .or_insert_with(|| ChamberState::for_tenant(&tenant_id))
            .clone()
    };
    if let Ok(json) = serde_json::to_string(&current_chamber) {
        let _ = socket.send(Message::Text(json)).await;
    }

    let mut rx = state.tx.subscribe();
    // Un socket abierto se cierra si la sesión deja de estar vigente.
    let period = state
        .portal
        .as_ref()
        .map_or(Duration::from_secs(60), |portal| portal.ttl)
        .max(Duration::from_millis(50));
    let mut recheck = tokio::time::interval(period);

    loop {
        tokio::select! {
            _ = recheck.tick() => {
                if check_store_session(&state, &auth).await.is_err() {
                    let _ = socket.send(Message::Close(None)).await;
                    break;
                }
            }
            Ok(event) = rx.recv() => {
                // Aislamiento estricto por tenant_id en WebSocket
                let visible = event
                    .owner_email
                    .as_deref()
                    .is_none_or(|email| auth.can_see_order_of(email));
                if event.tenant_id == tenant_id && visible {
                    if let Ok(json) = serde_json::to_string(&event.payload) {
                        if socket.send(Message::Text(json)).await.is_err() {
                            break;
                        }
                    }
                }
            }
            Some(result) = socket.recv() => {
                match result {
                    Ok(Message::Text(text)) => {
                        if let Ok(action) = serde_json::from_str::<DashboardAction>(&text) {
                            let mut transition_to_log: Option<(String, String, String)> = None;
                            let snapshot = {
                                let mut chambers = state.chambers.write().await;
                                let chamber = chambers
                                    .entry(tenant_id.clone())
                                    .or_insert_with(|| ChamberState::for_tenant(&tenant_id));
                                let old_state = chamber
                                    .current_state
                                    .clone()
                                    .unwrap_or_else(|| "SIN_DATOS".to_string());

                                let next_state = match action.action.as_str() {
                                    "next_state" => {
                                        const ORDER: [&str; 6] = [
                                            "PREPARACION", "INCUBACION", "INDUCCION", "FRUCTIFICACION", "COSECHA", "SANITIZACION"
                                        ];
                                        // Sin estado previo o tras una alerta se parte en PREPARACION.
                                        let next = ORDER
                                            .iter()
                                            .position(|&x| x == old_state)
                                            .map_or(0, |idx| (idx + 1) % ORDER.len());
                                        if old_state == "CONTAMINACION_ALERTA" {
                                            chamber.damper_closed = false;
                                        }
                                        Some(ORDER[next])
                                    }
                                    "trigger_alert" if old_state != "CONTAMINACION_ALERTA" => {
                                        chamber.damper_closed = true;
                                        Some("CONTAMINACION_ALERTA")
                                    }
                                    _ => None,
                                };
                                if let Some(next) = next_state {
                                    chamber.current_state = Some(next.to_string());
                                    transition_to_log = Some((chamber.cell_id.clone(), old_state, next.to_string()));
                                }
                                chamber.clone()
                            };

                            if let Some((cell_id, old_state, next_state)) = transition_to_log {
                                log_state_transition(&state, &tenant_id, &cell_id, &old_state, &next_state).await;
                            }

                            let _ = state.tx.send(TenantBroadcastEvent {
                                tenant_id: tenant_id.clone(),
                                owner_email: None,
                                payload: serde_json::to_value(snapshot).unwrap(),
                            });
                        }
                    }
                    _ => break,
                }
            }
        }
    }
    println!(
        "WebSocket: Cliente del Dashboard desconectado (tenant={}).",
        tenant_id
    );
}

#[cfg(test)]
mod telemetry_tests {
    use super::{parse_telemetry_frame, read_bounded_line, MAX_TELEMETRY_FRAME_BYTES};
    use tokio::io::{AsyncWriteExt, BufReader};

    #[tokio::test]
    async fn reads_multiple_json_lines_from_one_stream() {
        let (mut sender, receiver) = tokio::io::duplex(256);
        sender
            .write_all(b"{\"cell_id\":\"cell_test\",\"temp_raw\":4212000,\"hum_raw\":19872000,\"co2_raw\":168480000,\"diff_press_raw\":2160}\n{\"cell_id\":\"cell_test\",\"temp_raw\":4212000,\"hum_raw\":19872000,\"co2_raw\":168480000,\"diff_press_raw\":2160}\n")
            .await
            .unwrap();
        drop(sender);

        let mut reader = BufReader::new(receiver);
        let mut frame = Vec::new();
        for _ in 0..2 {
            assert!(read_bounded_line(&mut reader, &mut frame).await.unwrap() > 0);
            let telemetry = parse_telemetry_frame(&frame).unwrap();
            assert_eq!(telemetry.cell_id, "cell_test");
            assert_eq!(telemetry.temp_raw, 4_212_000);
            assert_eq!(telemetry.diff_press_raw, 2160);
        }
        assert_eq!(read_bounded_line(&mut reader, &mut frame).await.unwrap(), 0);
    }

    #[tokio::test]
    async fn rejects_oversized_frame_before_unbounded_buffering() {
        let (mut sender, receiver) = tokio::io::duplex(MAX_TELEMETRY_FRAME_BYTES + 1);
        sender
            .write_all(&vec![b'x'; MAX_TELEMETRY_FRAME_BYTES + 1])
            .await
            .unwrap();

        let mut reader = BufReader::new(receiver);
        let error = read_bounded_line(&mut reader, &mut Vec::new())
            .await
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::InvalidData);
    }

    #[test]
    fn rejects_malformed_json_frame() {
        assert!(parse_telemetry_frame(b"{not-json}\n").is_err());
    }
}

#[cfg(test)]
mod saas_auth_and_tenant_tests {
    use super::{
        build_app, resolve_tcp_bind_addr, sanitize_database_url, AppState, ChamberState,
        DEFAULT_TENANT_ID,
    };
    use crate::auth::{
        constant_time_eq, parse_jwt_public_key, parse_non_empty_env, JwtClaims, DEFAULT_JWT_ISSUER,
    };
    use crate::portal::{challenge, PortalStore};
    use jsonwebtoken::{encode, Algorithm, EncodingKey, Header};
    use std::collections::HashMap;
    use std::sync::{atomic::AtomicI32, Arc};
    use std::time::{SystemTime, UNIX_EPOCH};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::{broadcast, RwLock};

    // TEST-ONLY RSA-2048 KEYPAIR FOR UNIT TESTS (never used in production)
    const TEST_RSA_PRIVATE_PEM: &str = "-----BEGIN PRIVATE KEY-----
MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDP9bA3uZjgn9Mt
kI6/fxRtk77aGhtSt+gsj6GSuSnaN6sosKR333NVgAM5k4zWQe5NxVDDpI8s5h4Z
MGoPl2BKoQWP2m1nJgqdlnLc3H/1HqQmefJckV4I9a0pfKtP1ihzpGc5m9k7FRSe
Mts9QKNyYrz0opUSAeg65Zq8BgRmK5+VGmya58i0peydXfegWAj+97fUI4VaUikr
coNtvz1Pxu54cD3FsNq6eOtgz4gbQyX7/J3caDSVSwd3neBGUEGLgkIzmYMwO0hP
jP8YqOh7S0ieE2DsPBLpVEVfra73qJh6CS2GrPESHGpCu9TaU67lTtBf/oK8Wzz5
qn1kuaMXAgMBAAECggEANTWPW4q874hlT6zDoYLB9tGNTR/N6unMWY58kF6ZM1D4
Fcawpk1BpNhGuvYiXHXtI+//HLffvGS6wcYt9QRN6nptwmNoh7Jnl++1PwaaJN0s
sf2UwhOdxFwb7NgNuzU4D3K6yLY0LFZV+q5Xg0IlL/DMmSl6S+u6AEvcPgyqFnvP
2V4PHNX20YodR5eAIqAAEwT91aMSzEEH+RGzzj+XT8PxnME7mUVu/8bEPBjFAwKq
xrtmlvQOuNjxsnziduvjVynnxVTKd9V2n5o4HulCZ92U1b8zE1yxqK33HHTrX0Bc
L4/Et2iH/S3Z0ouIMwPQrFVP+QT7vMzNHRV1+iS1MQKBgQDpo0dbiOUkUjBfrRRV
bc9KzfYuJuL5A0NKgYFWvZM8ULklZUTFS+Fm45xRuOEqnXuy71tU2/XcQIm8NdAi
/yNXms+ZxRUfo5VsdDFdVaw0AaAOHBTBR/Fn/VfNMj0T7cC82WEq4AKqoN3IqP5x
lsJZb1tKx4TRx2Ky4XgY/U4gEQKBgQDj3TsnzdnS/mzOM2FuUbTr+dySWKcsDjU5
VNPTgiTxLqLlujxjbEaiulL8X2gP7KqLjdB2SPoClFDFGg42IeGPmT8RJHzlXjkL
wVSg8WJwBHOAgC1nTn8IPdgvA0+WGOjKRzOeyemG2XUt4WGP9OAL0cfiiMoa0dV7
EPGrAs84pwKBgQCXIUhyXH4k3YlvCk2B6VNSxyH8vqjJfSPVGSqqCl0ogesR1o0C
ts/qN0eR0W7Nmys+FvjUTqiePZ0bAxBM4w9ghsLNbB/65F0u14ZrIpUO2xJGrkF6
uWfd5ZIbKOk7b+rh/heNnXP8Haz5NN/KaEP1iEPcfm1bKYedwJ1oRMp5kQKBgGq5
CGbZNCdtgLqHOB/6ZtmLOnLU0N+CfA0xHNFYiELqC+O6+WO7p825pPqNGOk0eKBK
OJPeFDK3EqluTa+u6L1gEjjONS0cl21ZDHEg/XDntM0/u4RCMJ9EkAdc7p6nZgiv
lo7NlPHS0d4+THqnP3RpucvxM2+iTfGI+xeUhkfLAoGAFkNbdn1euam7Mprqfkf4
UQhEgSECihHFv8xOSgnuRu4BMRt9K45GNgxnXqZQu9jeooiCv+RG78PgOtcsQSa1
dfPWRzITy3I2eJmJAiR85X5YStfXZa/Dr9SMIJvhUqw9ifXxOOO4bk2niLukhmsc
1VXtFBm0pVsBa77Q+pVNuCQ=
-----END PRIVATE KEY-----";

    const TEST_RSA_PUBLIC_PEM: &str = "-----BEGIN PUBLIC KEY-----
MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAz/WwN7mY4J/TLZCOv38U
bZO+2hobUrfoLI+hkrkp2jerKLCkd99zVYADOZOM1kHuTcVQw6SPLOYeGTBqD5dg
SqEFj9ptZyYKnZZy3Nx/9R6kJnnyXJFeCPWtKXyrT9Yoc6RnOZvZOxUUnjLbPUCj
cmK89KKVEgHoOuWavAYEZiuflRpsmufItKXsnV33oFgI/ve31COFWlIpK3KDbb89
T8bueHA9xbDaunjrYM+IG0Ml+/yd3Gg0lUsHd53gRlBBi4JCM5mDMDtIT4z/GKjo
e0tInhNg7DwS6VRFX62u96iYegkthqzxEhxqQrvU2lOu5U7QX/6CvFs8+ap9ZLmj
FwIDAQAB
-----END PUBLIC KEY-----";

    fn now_secs() -> usize {
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs() as usize
    }

    fn sign_test_jwt(claims: &JwtClaims) -> String {
        let key = EncodingKey::from_rsa_pem(TEST_RSA_PRIVATE_PEM.as_bytes()).unwrap();
        encode(&Header::new(Algorithm::RS256), claims, &key).unwrap()
    }

    fn test_claims(tenant_id: Option<&str>, role: &str, profile: Option<&str>) -> JwtClaims {
        let now = now_secs();
        JwtClaims {
            sub: "user-123".to_string(),
            role: role.to_string(),
            tenant_id: tenant_id.map(str::to_string),
            principal_id: Some("user-123".to_string()),
            principal_type: Some("human".to_string()),
            profile: profile.map(str::to_string),
            email: Some("operador@micelia.cl".to_string()),
            session_id: Some("sess-1".to_string()),
            token_type: Some("store-session".to_string()),
            aud: Some("micelia-store".to_string()),
            exp: now + 3600,
            iat: Some(now),
            iss: Some(DEFAULT_JWT_ISSUER.to_string()),
        }
    }

    fn test_state(orders_api_token: Option<&str>, jwt_public_pem: Option<&str>) -> Arc<AppState> {
        let (tx, _) = broadcast::channel(32);
        let mut chambers = HashMap::new();
        chambers.insert(
            DEFAULT_TENANT_ID.to_string(),
            ChamberState::for_tenant(DEFAULT_TENANT_ID),
        );
        Arc::new(AppState {
            chambers: RwLock::new(chambers),
            tx,
            pg_client: super::PgHandle::default(),
            redis_client: None,
            orders_api_token: orders_api_token.map(str::to_string),
            jwt_decoding_key: parse_jwt_public_key(jwt_public_pem.map(str::to_string)),
            jwt_issuer: DEFAULT_JWT_ISSUER.to_string(),
            portal: Some(fake_portal(FakePortal::default())),
            store_origin: Some(STORE_ORIGIN.to_string()),
            admin_users: super::admin_users::AdminUsersStore::new(true),
            default_tenant_id: DEFAULT_TENANT_ID.to_string(),
            allow_memory_orders: true,
            memory_orders: RwLock::new(HashMap::new()),
            memory_ledger: RwLock::new(HashMap::new()),
            next_order_id: AtomicI32::new(1),
            next_ledger_id: AtomicI32::new(1),
        })
    }

    async fn send_http(state: Arc<AppState>, raw_request: &str) -> (u16, String) {
        send_http_with_static(state, raw_request, ".").await
    }

    async fn send_http_with_static(
        state: Arc<AppState>,
        raw_request: &str,
        static_dir: &str,
    ) -> (u16, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = build_app(state, static_dir.to_string());

        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let mut stream = TcpStream::connect(addr).await.unwrap();
        stream.write_all(raw_request.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();

        let mut response = Vec::new();
        stream.read_to_end(&mut response).await.unwrap();
        server.abort();

        let text = String::from_utf8_lossy(&response).to_string();
        let status_code = text
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .expect("valid HTTP status line");
        (status_code, text)
    }

    async fn send_ws(state: Arc<AppState>, path_and_query: &str, extra_headers: &str) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = build_app(state, ".".to_string());

        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });

        let mut stream = TcpStream::connect(addr).await.unwrap();
        let req = format!(
            "GET {} HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\n{}\r\n",
            path_and_query, extra_headers
        );
        stream.write_all(req.as_bytes()).await.unwrap();
        stream.flush().await.unwrap();

        let mut buf = Vec::new();
        let mut chunk = [0u8; 1024];
        loop {
            let n = stream.read(&mut chunk).await.unwrap();
            if n == 0 {
                break;
            }
            buf.extend_from_slice(&chunk[..n]);
            if buf.windows(4).any(|w| w == b"\r\n\r\n") {
                break;
            }
        }
        server.abort();

        let text = String::from_utf8_lossy(&buf);
        text.lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .expect("valid WS status line")
    }

    #[test]
    fn constant_time_eq_and_helpers_work() {
        assert!(constant_time_eq(b"secret-token", b"secret-token"));
        assert!(!constant_time_eq(b"secret-token", b"secret-tokeN"));
        assert!(!constant_time_eq(b"secret-token", b"short"));
        assert_eq!(parse_non_empty_env(Some("  \n ".to_string())), None);
        assert_eq!(resolve_tcp_bind_addr(None, 4000), "127.0.0.1:4000");
    }

    #[test]
    fn sanitize_database_url_redacts_credentials_and_query_params() {
        assert_eq!(
            sanitize_database_url(
                "postgresql://postgres:supersecret@db.micelia.local:5432/micelia"
            ),
            "postgresql://db.micelia.local:5432/micelia"
        );
        assert_eq!(
            sanitize_database_url(
                "postgres://alice:p@ss:w0rd@10.0.0.8:5432/prod?sslmode=require&password=leak#frag"
            ),
            "postgres://10.0.0.8:5432/prod"
        );
        assert_eq!(
            sanitize_database_url("postgresql://alice:secret@db.micelia.local?sslmode=require"),
            "postgresql://db.micelia.local"
        );
        assert_eq!(
            sanitize_database_url("postgresql://localhost:5432/micelia"),
            "postgresql://localhost:5432/micelia"
        );
        assert_eq!(
            sanitize_database_url("redis://:redispass@127.0.0.1:6379/0?timeout=5"),
            "redis://127.0.0.1:6379/0"
        );
        assert_eq!(
            sanitize_database_url("postgresql://user:pass@/micelia?host=/var/run/postgresql"),
            "postgresql://<redacted>"
        );
        assert_eq!(
            sanitize_database_url(
                "host=localhost port=5432 dbname=micelia user=postgres password=secret"
            ),
            "<redacted>"
        );
    }

    #[test]
    fn sanitize_database_url_redacts_passwords_with_delimiters() {
        let with_slash = sanitize_database_url(
            "postgres://user:pass/with/slash@db:5432/mydb?sslmode=require#frag",
        );
        assert_eq!(with_slash, "postgres://db:5432/mydb");
        assert!(!with_slash.contains("user"));
        assert!(!with_slash.contains("pass/with/slash"));

        let with_query =
            sanitize_database_url("postgres://alice:p?ss=1&x=2@db:5432/mydb?sslmode=require");
        assert_eq!(with_query, "postgres://db:5432/mydb");
        assert!(!with_query.contains("alice"));
        assert!(!with_query.contains("p?ss"));

        let with_fragment = sanitize_database_url("postgres://alice:p#ss#word@db:5432/mydb#frag");
        assert_eq!(with_fragment, "postgres://db:5432/mydb");
        assert!(!with_fragment.contains("alice"));
        assert!(!with_fragment.contains("p#ss"));

        let with_all =
            sanitize_database_url("redis://admin:p@ss/w?rd#1:2@127.0.0.1:6379/0?timeout=5#top");
        assert_eq!(with_all, "redis://127.0.0.1:6379/0");
        assert!(!with_all.contains("admin"));
        assert!(!with_all.contains("p@ss"));

        let missing_at_userinfo = sanitize_database_url("postgres://user:secret_pass/mydb");
        assert_eq!(missing_at_userinfo, "postgres://<redacted>");
        assert!(!missing_at_userinfo.contains("secret_pass"));
    }

    #[tokio::test]
    async fn health_endpoint_returns_ok_json() {
        let state = test_state(None, None);
        let (status, body) = send_http(
            state,
            "GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status, 200);
        assert!(body.contains("\"status\":\"ok\""));
        assert!(body.contains("\"service\":\"micelia-cortex\""));
    }

    #[tokio::test]
    async fn rs256_jwt_fails_closed_when_public_key_not_configured() {
        let state = test_state(Some("m2m-secret"), None);
        let jwt = sign_test_jwt(&test_claims(Some("micelia"), "client", Some("client")));
        let req = format!(
            "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
            jwt
        );
        let (status, _) = send_http(state, &req).await;
        assert_eq!(status, 401);
    }

    #[tokio::test]
    async fn rs256_jwt_rejects_expired_wrong_issuer_and_non_session_tokens() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));

        let mut expired = test_claims(Some("micelia"), "client", Some("client"));
        expired.exp = now_secs().saturating_sub(120);
        let (status_exp, _) = send_http(
            state.clone(),
            &format!(
                "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
                sign_test_jwt(&expired)
            ),
        )
        .await;
        assert_eq!(status_exp, 401);

        let mut wrong_iss = test_claims(Some("micelia"), "client", Some("client"));
        wrong_iss.iss = Some("urn:attacker:auth".to_string());
        let (status_iss, _) = send_http(
            state.clone(),
            &format!(
                "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
                sign_test_jwt(&wrong_iss)
            ),
        )
        .await;
        assert_eq!(status_iss, 401);

        let mut mfa_pending = test_claims(Some("micelia"), "client", Some("client"));
        mfa_pending.token_type = Some("mfa-pending".to_string());
        let (status_type, _) = send_http(
            state,
            &format!(
                "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
                sign_test_jwt(&mfa_pending)
            ),
        )
        .await;
        assert_eq!(status_type, 401);
    }

    #[tokio::test]
    async fn cross_tenant_header_or_body_is_rejected_with_403() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        let jwt_micelia = sign_test_jwt(&test_claims(Some("micelia"), "client", Some("employee")));

        // Header X-Tenant-Id distinto al claim tenantId -> 403
        let (status_hdr, body_hdr) = send_http(
            state.clone(),
            &format!(
                "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nX-Tenant-Id: impacta\r\nConnection: close\r\n\r\n",
                jwt_micelia
            ),
        )
        .await;
        assert_eq!(status_hdr, 403);
        assert!(body_hdr.contains("cross_tenant_denied"));

        // Body tenant_id distinto al claim tenantId -> 403
        let payload = r#"{"tenant_id":"impacta","customer_name":"Test","customer_email":"t@example.com","lines":[{"product_id":"ostra-500","quantity":1}]}"#;
        let (status_body, _) = send_http(
            state,
            &format!(
                "POST /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                jwt_micelia,
                payload.len(),
                payload
            ),
        )
        .await;
        assert_eq!(status_body, 403);
    }

    #[tokio::test]
    async fn m2m_orders_api_token_requires_explicit_tenant_id_and_never_bypasses() {
        let state = test_state(Some("m2m-secret"), Some(TEST_RSA_PUBLIC_PEM));

        // Sin X-Tenant-Id -> rechazado (400)
        let (status_no_tenant, _) = send_http(
            state.clone(),
            "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nX-API-Key: m2m-secret\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status_no_tenant, 400);

        // Con X-Tenant-Id -> autorizado y acotado a ese tenant
        let (status_ok, body_ok) = send_http(
            state,
            "GET /api/auth/session HTTP/1.1\r\nHost: localhost\r\nX-API-Key: m2m-secret\r\nX-Tenant-Id: laespiguita\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status_ok, 200);
        assert!(body_ok.contains("\"tenant_id\":\"laespiguita\""));
        assert!(body_ok.contains("\"is_machine\":true"));
    }

    #[tokio::test]
    async fn orders_and_truthsync_are_strictly_isolated_and_chained_per_tenant() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        let jwt_a = sign_test_jwt(&test_claims(Some("micelia"), "admin", Some("portal_admin")));
        let jwt_b = sign_test_jwt(&test_claims(
            Some("laespiguita"),
            "admin",
            Some("portal_admin"),
        ));

        // Crear pedido en tenant A (micelia)
        let order_a = r#"{"customer_name":"Ana","customer_email":"ana@micelia.cl","lines":[{"product_id":"ostra-500","quantity":1}]}"#;
        let (s1, b1) = send_http(
            state.clone(),
            &format!(
                "POST /api/orders HTTP/1.1\r\nHost: localhost\r\nCookie: __Host-micelia-session={}\r\nOrigin: https://micelia.pinguinoseguro.cl\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                jwt_a,
                order_a.len(),
                order_a
            ),
        )
        .await;
        assert_eq!(s1, 200);
        assert!(b1.contains("\"prev_signature\":\"genesis\""));

        // Crear pedido en tenant B (laespiguita) -> también parte desde genesis propio
        let order_b = r#"{"customer_name":"Luis","customer_email":"luis@laespiguita.cl","lines":[{"product_id":"ostra-1kg","quantity":1}]}"#;
        let (s2, b2) = send_http(
            state.clone(),
            &format!(
                "POST /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                jwt_b,
                order_b.len(),
                order_b
            ),
        )
        .await;
        assert_eq!(s2, 200);
        assert!(b2.contains("\"prev_signature\":\"genesis\""));

        // Tenant A solo ve pedidos de Tenant A
        let (s_list_a, list_a) = send_http(
            state.clone(),
            &format!(
                "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
                jwt_a
            ),
        )
        .await;
        assert_eq!(s_list_a, 200);
        assert!(list_a.contains("ana@micelia.cl"));
        assert!(!list_a.contains("luis@laespiguita.cl"));

        // Tenant A no puede actualizar el pedido #2 de Tenant B -> 404
        let put_cross = r#"{"order_id":2,"new_status":"Entregado"}"#;
        let (s_put_cross, _) = send_http(
            state.clone(),
            &format!(
                "PUT /api/orders/status HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                jwt_a,
                put_cross.len(),
                put_cross
            ),
        )
        .await;
        assert_eq!(s_put_cross, 404);

        // Verificar cadena TruthSync de Tenant A
        let (s_ver, ver_body) = send_http(
            state,
            &format!(
                "GET /api/truthsync/verify HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer {}\r\nConnection: close\r\n\r\n",
                jwt_a
            ),
        )
        .await;
        assert_eq!(s_ver, 200);
        assert!(ver_body.contains("\"chain_valid\":true"));
        assert!(ver_body.contains("\"tenant_id\":\"micelia\""));
    }

    #[tokio::test]
    async fn public_store_catalog_checkout_and_tracking_work_without_auth() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));

        let (s_cat, cat_body) = send_http(
            state.clone(),
            "GET /api/store/catalog?tenant_id=impacta HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s_cat, 200);
        assert!(cat_body.contains("\"tenant_id\":\"impacta\""));
        assert!(cat_body.contains("Hongo Ostra Fresco 1kg"));
        assert!(!cat_body.contains("Pack Adulto Mayor"));

        let checkout = r#"{"tenant_id":"impacta","customer_name":"Elena","customer_email":"elena@cliente.cl","customer_phone":"+56 9 0000 0000","delivery_address":"Prat 123","lines":[{"product_id":"ostra-500","quantity":1}]}"#;
        let (s_chk, chk_body) = send_http(
            state.clone(),
            &format!(
                "POST /api/store/checkout HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                checkout.len(),
                checkout
            ),
        )
        .await;
        assert_eq!(s_chk, 200);
        assert!(chk_body.contains("\"tenant_id\":\"impacta\""));

        // Tracking con email correcto -> 200; con email distinto -> 404
        let (s_trk_ok, trk_body) = send_http(
            state.clone(),
            "GET /api/store/orders/1?email=elena@cliente.cl&tenant_id=impacta HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s_trk_ok, 200);
        assert!(trk_body.contains("\"status\":\"Pendiente de pago\""));

        let (s_trk_bad, _) = send_http(
            state,
            "GET /api/store/orders/1?email=otro@cliente.cl&tenant_id=impacta HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(s_trk_bad, 404);
    }

    async fn call(
        state: &Arc<AppState>,
        method: &str,
        path: &str,
        auth_header: &str,
        body: &str,
    ) -> (u16, serde_json::Value) {
        let (status, text) = send_http(
            state.clone(),
            &format!(
                "{} {} HTTP/1.1\r\nHost: localhost\r\n{}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                method,
                path,
                auth_header,
                body.len(),
                body
            ),
        )
        .await;
        let json = text
            .split_once("\r\n\r\n")
            .and_then(|(_, b)| serde_json::from_str(b).ok())
            .unwrap_or(serde_json::Value::Null);
        (status, json)
    }

    fn bearer(role: &str, profile: &str, email: Option<&str>) -> String {
        let mut claims = test_claims(Some("micelia"), role, Some(profile));
        claims.email = email.map(str::to_string);
        format!("Authorization: Bearer {}\r\n", sign_test_jwt(&claims))
    }

    fn checkout_body(email: &str, lines: &str) -> String {
        format!(
            r#"{{"customer_name":"Cliente","customer_email":"{}","customer_phone":"+56 9 0000 0000","delivery_address":"Prat 123","lines":{}}}"#,
            email, lines
        )
    }

    const ONE_500G: &str = r#"[{"product_id":"ostra-500","quantity":1}]"#;

    #[tokio::test]
    async fn only_micelia_staff_profiles_manage_orders() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        let body = checkout_body("ana@cliente.cl", ONE_500G);
        assert_eq!(
            call(&state, "POST", "/api/store/checkout", "", &body)
                .await
                .0,
            200
        );
        let change = r#"{"order_id":1,"new_status":"En Reparto"}"#;
        let auth = |tenant: &str, profile: Option<&str>| {
            let claims = test_claims(Some(tenant), "client", profile);
            format!("Authorization: Bearer {}\r\n", sign_test_jwt(&claims))
        };

        for profile in ["client", "employee", "technician"] {
            let staff = auth("micelia", Some(profile));
            let (status, list) = call(&state, "GET", "/api/orders", &staff, "").await;
            assert_eq!((status, list.as_array().unwrap().len()), (200, 1));
            let (status, _) = call(&state, "PUT", "/api/orders/status", &staff, change).await;
            assert_eq!(status, 200);

            // El mismo perfil en otro inquilino no gestiona ni alcanza micelia.
            let foreign = auth("laespiguita", Some(profile));
            let (status, _) = call(&state, "PUT", "/api/orders/status", &foreign, change).await;
            assert_eq!(status, 403);
            let crossed = format!("{}X-Tenant-Id: micelia\r\n", foreign);
            assert_eq!(
                call(&state, "GET", "/api/orders", &crossed, "").await.0,
                403
            );
        }

        let no_profile = auth("micelia", None);
        let (status, _) = call(&state, "PUT", "/api/orders/status", &no_profile, change).await;
        assert_eq!(status, 403);
    }

    #[tokio::test]
    async fn client_only_sees_own_orders_and_cannot_change_status() {
        let state = test_state(Some("m2m-secret"), Some(TEST_RSA_PUBLIC_PEM));
        for email in ["ana@cliente.cl", "luis@cliente.cl"] {
            let body = checkout_body(email, ONE_500G);
            assert_eq!(
                call(&state, "POST", "/api/store/checkout", "", &body)
                    .await
                    .0,
                200
            );
        }

        let ana = bearer("client", "monitoring", Some("Ana@Cliente.cl"));
        let admin = bearer("admin", "portal_admin", Some("admin@micelia.cl"));
        let service = "X-API-Key: m2m-secret\r\nX-Tenant-Id: micelia\r\n";

        let (status, list) = call(&state, "GET", "/api/orders", &ana, "").await;
        assert_eq!(status, 200);
        assert_eq!(list.as_array().unwrap().len(), 1);
        assert_eq!(list[0]["customer_email"], "ana@cliente.cl");

        for profile in ["monitoring"] {
            let nobody = bearer("client", profile, None);
            let (_, list) = call(&state, "GET", "/api/orders", &nobody, "").await;
            assert!(list.as_array().unwrap().is_empty());
            let change = r#"{"order_id":1,"new_status":"Entregado"}"#;
            let (status, _) = call(&state, "PUT", "/api/orders/status", &nobody, change).await;
            assert_eq!(status, 403);
        }
        let change = r#"{"order_id":1,"new_status":"Entregado"}"#;
        assert_eq!(
            call(&state, "PUT", "/api/orders/status", &ana, change)
                .await
                .0,
            403
        );
        let (_, verify) = call(&state, "GET", "/api/truthsync/verify", &ana, "").await;
        assert_eq!(verify["orders_count"], 1);

        let foreign = checkout_body("luis@cliente.cl", ONE_500G);
        assert_eq!(
            call(&state, "POST", "/api/orders", &ana, &foreign).await.0,
            403
        );
        let own = checkout_body("ana@cliente.cl", ONE_500G);
        assert_eq!(call(&state, "POST", "/api/orders", &ana, &own).await.0, 200);

        for staff in [admin.as_str(), service] {
            let (_, list) = call(&state, "GET", "/api/orders", staff, "").await;
            assert_eq!(list.as_array().unwrap().len(), 3);
            assert_eq!(
                call(&state, "PUT", "/api/orders/status", staff, change)
                    .await
                    .0,
                200
            );
            for bad in ["Pagado", "entregado", "", "<img>"] {
                let body = format!(r#"{{"order_id":1,"new_status":"{}"}}"#, bad);
                let (status, json) = call(&state, "PUT", "/api/orders/status", staff, &body).await;
                assert_eq!(
                    (status, json["error"].as_str()),
                    (400, Some("invalid_status"))
                );
            }
        }
    }

    #[tokio::test]
    async fn server_computes_total_from_catalog_and_ignores_browser_amounts() {
        let state = test_state(Some("m2m-secret"), None);
        let body = r#"{"customer_name":"Ana","customer_email":"ana@cliente.cl","customer_phone":"9","delivery_address":"Prat 1","total_amount":1,"items":"regalo","lines":[{"product_id":"ostra-500","quantity":2},{"product_id":"ostra-1kg","quantity":1,"price":1}]}"#;
        let (status, created) = call(&state, "POST", "/api/store/checkout", "", body).await;
        assert_eq!(status, 200);
        assert_eq!(created["total_amount"], 17000);
        assert_eq!(created["order_status"], "Pendiente de pago");

        let service = "X-API-Key: m2m-secret\r\nX-Tenant-Id: micelia\r\n";
        let (_, list) = call(&state, "GET", "/api/orders", service, "").await;
        assert_eq!(list[0]["total_amount"], 17000);
        assert_eq!(
            list[0]["items"],
            "Hongo Ostra Fresco 500g x2, Hongo Ostra Fresco 1kg x1 (Despacho: Prat 1 · Teléfono: 9)"
        );

        for lines in [
            "[]",
            r#"[{"product_id":"pack-adulto-mayor-500","quantity":1}]"#,
            r#"[{"product_id":"ostra-500","quantity":0}]"#,
            r#"[{"product_id":"ostra-500","quantity":101}]"#,
        ] {
            let body = checkout_body("ana@cliente.cl", lines);
            assert_eq!(
                call(&state, "POST", "/api/store/checkout", "", &body)
                    .await
                    .0,
                400,
                "{lines}"
            );
            assert_eq!(
                call(&state, "POST", "/api/orders", service, &body).await.0,
                400,
                "{lines}"
            );
        }
        for quantity in ["-1", "1.5"] {
            let lines = format!(r#"[{{"product_id":"ostra-500","quantity":{quantity}}}]"#);
            let body = checkout_body("ana@cliente.cl", &lines);
            assert_eq!(
                call(&state, "POST", "/api/store/checkout", "", &body)
                    .await
                    .0,
                422
            );
        }
    }

    #[tokio::test]
    async fn order_that_cannot_be_saved_returns_an_error() {
        let mut state = test_state(Some("m2m-secret"), None);
        Arc::get_mut(&mut state).unwrap().allow_memory_orders = false;
        let body = checkout_body("ana@cliente.cl", ONE_500G);
        let service = "X-API-Key: m2m-secret\r\nX-Tenant-Id: micelia\r\n";

        for (path, auth) in [("/api/store/checkout", ""), ("/api/orders", service)] {
            let (status, json) = call(&state, "POST", path, auth, &body).await;
            assert_eq!(status, 503);
            assert_eq!(json["error"], "order_not_saved");
            assert!(json.get("id").is_none());
        }
        assert!(state.memory_orders.read().await.is_empty());
    }

    #[tokio::test]
    async fn ws_accepts_rs256_jwt_and_rejects_missing_or_cross_tenant() {
        let state = test_state(Some("m2m-secret"), Some(TEST_RSA_PUBLIC_PEM));
        let jwt = sign_test_jwt(&test_claims(Some("micelia"), "client", Some("monitoring")));
        let cookie = format!("Cookie: __Host-micelia-session={}\r\n", jwt);
        let own = format!("{}Origin: {}\r\n", cookie, STORE_ORIGIN);
        let sibling = format!("{}Origin: https://otro.pinguinoseguro.cl\r\n", cookie);

        assert_eq!(send_ws(state.clone(), "/ws", "").await, 401);
        assert_eq!(
            send_ws(state.clone(), "/ws?tenant_id=impacta", &own).await,
            403
        );
        assert_eq!(send_ws(state.clone(), "/ws", &own).await, 101);
        assert_eq!(send_ws(state.clone(), "/ws", &cookie).await, 403);
        assert_eq!(send_ws(state.clone(), "/ws", &sibling).await, 403);
        // El token en la dirección ya no se admite.
        assert_eq!(
            send_ws(state.clone(), &format!("/ws?token={}", jwt), "").await,
            401
        );
        assert_eq!(
            send_ws(state, "/ws?tenant_id=micelia", "X-API-Key: m2m-secret\r\n").await,
            101
        );
    }

    const STORE_ORIGIN: &str = "https://micelia.pinguinoseguro.cl";
    const STORE_SECRET: &str = "test-store-secret-test-store-secret";

    #[derive(Clone, Default)]
    struct FakePortal {
        revoked: Arc<std::sync::Mutex<std::collections::HashSet<String>>>,
        verifiers: Arc<std::sync::Mutex<Vec<String>>>,
    }

    /// Portal simulado: exige el secreto y devuelve como token el propio código.
    fn fake_portal(fake: FakePortal) -> PortalStore {
        use axum::{extract::State, http::HeaderMap, routing::post, Json, Router};

        async fn handle(
            State(fake): State<FakePortal>,
            axum::extract::Path(action): axum::extract::Path<String>,
            headers: HeaderMap,
            Json(body): Json<serde_json::Value>,
        ) -> Result<Json<serde_json::Value>, axum::http::StatusCode> {
            let expected = format!("Bearer {}", STORE_SECRET);
            if headers.get("authorization").and_then(|v| v.to_str().ok()) != Some(&expected) {
                return Err(axum::http::StatusCode::UNAUTHORIZED);
            }
            let text = |name: &str| body[name].as_str().unwrap_or_default().to_string();
            Ok(Json(match action.as_str() {
                "token" => {
                    fake.verifiers.lock().unwrap().push(text("code_verifier"));
                    serde_json::json!({ "token": text("code") })
                }
                "introspect" => serde_json::json!({
                    "active": !fake.revoked.lock().unwrap().contains(&text("grantId"))
                }),
                _ => {
                    fake.revoked.lock().unwrap().insert(text("grantId"));
                    serde_json::json!({ "success": true })
                }
            }))
        }

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        let listener = TcpListener::from_std(listener).unwrap();
        let app = Router::new()
            .route("/api/auth/store/:action", post(handle))
            .with_state(fake);
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        PortalStore::new(&url, STORE_SECRET, STORE_ORIGIN).unwrap()
    }

    fn state_with_portal(portal: Option<PortalStore>) -> Arc<AppState> {
        let mut state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        Arc::get_mut(&mut state).unwrap().portal = portal;
        state
    }

    fn header_value(response: &str, prefix: &str) -> Option<String> {
        response
            .lines()
            .take_while(|line| !line.is_empty())
            .find_map(|line| {
                let (name, value) = line.split_once(": ")?;
                let full = format!("{}: {}", name.to_ascii_lowercase(), value);
                full.strip_prefix(prefix).map(str::to_string)
            })
    }

    async fn get_raw(state: &Arc<AppState>, path: &str, headers: &str) -> (u16, String) {
        send_http(
            state.clone(),
            &format!(
                "GET {} HTTP/1.1\r\nHost: localhost\r\n{}Connection: close\r\n\r\n",
                path, headers
            ),
        )
        .await
    }

    fn store_token(profile: &str) -> String {
        sign_test_jwt(&test_claims(Some("micelia"), "client", Some(profile)))
    }

    #[tokio::test]
    async fn portal_login_binds_state_and_pkce_and_sets_host_cookie() {
        let fake = FakePortal::default();
        let state = state_with_portal(Some(fake_portal(fake.clone())));

        let (status, start) = get_raw(&state, "/api/auth/portal/start", "").await;
        assert_eq!(status, 303);
        let location = header_value(&start, "location: ").unwrap();
        let cookie = header_value(&start, "set-cookie: ").unwrap();
        for flag in [
            "HttpOnly",
            "Secure",
            "SameSite=Lax",
            "Path=/",
            "Max-Age=600",
        ] {
            assert!(cookie.contains(flag), "{flag}");
        }
        let pending = cookie.split(';').next().unwrap();
        let (login_state, verifier) = pending
            .strip_prefix("__Host-micelia-login=")
            .unwrap()
            .split_once('.')
            .unwrap();
        assert!(location.contains(&format!("state={}&", login_state)));
        assert!(location.ends_with(&format!("code_challenge={}", challenge(verifier))));
        assert!(!location.contains(verifier));

        let jar = format!("Cookie: {}\r\n", pending);
        let callback = |state_value: &str, rest: &str| {
            format!("/api/auth/portal/callback?state={}&{}", state_value, rest)
        };
        let token = store_token("employee");
        let code = format!("code={}", token);

        // state ajeno o sin cookie: no se canjea nada.
        for (path, headers) in [
            (callback("otro", &code), jar.as_str()),
            (callback(login_state, &code), ""),
        ] {
            let (_, response) = get_raw(&state, &path, headers).await;
            assert_eq!(
                header_value(&response, "location: ").unwrap(),
                "/admin.html?login=failed"
            );
        }
        assert!(fake.verifiers.lock().unwrap().is_empty());

        let (_, denied) = get_raw(&state, &callback(login_state, "error=denied"), &jar).await;
        assert_eq!(
            header_value(&denied, "location: ").unwrap(),
            "/admin.html?login=denied"
        );
        let other = format!("code={}", store_token("monitoring"));
        let (_, denied) = get_raw(&state, &callback(login_state, &other), &jar).await;
        assert_eq!(
            header_value(&denied, "location: ").unwrap(),
            "/admin.html?login=denied"
        );
        assert!(!denied.contains("__Host-micelia-session"));

        let (status, done) = get_raw(&state, &callback(login_state, &code), &jar).await;
        assert_eq!(status, 303);
        assert_eq!(header_value(&done, "location: ").unwrap(), "/admin.html");
        let session = header_value(&done, "set-cookie: ").unwrap();
        assert!(session.starts_with(&format!("__Host-micelia-session={};", token)));
        assert!(session.contains("Max-Age=3600") && session.contains("HttpOnly"));
        assert_eq!(fake.verifiers.lock().unwrap().last().unwrap(), verifier);
    }

    #[tokio::test]
    async fn cookie_writes_and_logout_require_own_origin() {
        let fake = FakePortal::default();
        let state = state_with_portal(Some(fake_portal(fake.clone())));
        let body = checkout_body("ana@cliente.cl", ONE_500G);
        assert_eq!(
            call(&state, "POST", "/api/store/checkout", "", &body)
                .await
                .0,
            200
        );

        let cookie = format!(
            "Cookie: __Host-micelia-session={}\r\n",
            store_token("employee")
        );
        let own = format!("{}Origin: {}\r\n", cookie, STORE_ORIGIN);
        let sibling = format!("{}Origin: https://otro.pinguinoseguro.cl\r\n", cookie);
        let change = r#"{"order_id":1,"new_status":"En Reparto"}"#;

        assert_eq!(call(&state, "GET", "/api/orders", &cookie, "").await.0, 200);
        for headers in [&cookie, &sibling] {
            assert_eq!(
                call(&state, "PUT", "/api/orders/status", headers, change)
                    .await
                    .0,
                403
            );
            assert_eq!(
                call(&state, "POST", "/api/auth/portal/logout", headers, "")
                    .await
                    .0,
                403
            );
        }
        assert_eq!(
            call(&state, "PUT", "/api/orders/status", &own, change)
                .await
                .0,
            200
        );

        let (_, cors) = get_raw(
            &state,
            "/api/store/catalog",
            "Origin: https://evil.example\r\n",
        )
        .await;
        assert!(!cors
            .to_ascii_lowercase()
            .contains("access-control-allow-origin"));

        assert_eq!(
            call(&state, "POST", "/api/auth/portal/logout", &own, "")
                .await
                .0,
            200
        );
        assert!(fake.revoked.lock().unwrap().contains("sess-1"));
        let (status, response) = call(&state, "GET", "/api/orders", &cookie, "").await;
        assert_eq!(
            (status, response["error"].as_str()),
            (401, Some("session_revoked"))
        );
    }

    #[tokio::test]
    async fn open_socket_closes_after_revocation_at_the_portal() {
        let fake = FakePortal::default();
        let mut portal = fake_portal(fake.clone());
        portal.ttl = std::time::Duration::from_millis(100);
        let state = state_with_portal(Some(portal));
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = build_app(state, ".".to_string());
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });

        let mut stream = TcpStream::connect(addr).await.unwrap();
        let request = format!(
            "GET /ws HTTP/1.1\r\nHost: localhost\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Version: 13\r\nAuthorization: Bearer {}\r\n\r\n",
            store_token("employee")
        );
        stream.write_all(request.as_bytes()).await.unwrap();
        let mut chunk = [0u8; 1024];
        assert!(stream.read(&mut chunk).await.unwrap() > 0);
        fake.revoked.lock().unwrap().insert("sess-1".to_string());

        let closed = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let mut received = Vec::new();
            loop {
                let n = stream.read(&mut chunk).await.unwrap_or(0);
                received.extend_from_slice(&chunk[..n]);
                // Trama de cierre sin cuerpo.
                if n == 0 || received.ends_with(&[0x88, 0x00]) {
                    break;
                }
            }
        })
        .await;
        assert!(closed.is_ok());
        server.abort();
    }

    #[tokio::test]
    async fn sessions_fail_closed_and_portal_session_tokens_are_rejected() {
        let auth = |token: &str| format!("Authorization: Bearer {}\r\n", token);
        let good = store_token("employee");

        // Portal caído o sin configurar: se niega la gestión, la compra sigue.
        let down = PortalStore::new("http://127.0.0.1:1", STORE_SECRET, STORE_ORIGIN).unwrap();
        for portal in [Some(down), None] {
            let state = state_with_portal(portal);
            assert_eq!(
                call(&state, "GET", "/api/orders", &auth(&good), "").await.0,
                503
            );
            let body = checkout_body("ana@cliente.cl", ONE_500G);
            assert_eq!(
                call(&state, "POST", "/api/store/checkout", "", &body)
                    .await
                    .0,
                200
            );
        }

        let state = state_with_portal(None);
        assert_eq!(get_raw(&state, "/api/auth/portal/start", "").await.0, 404);

        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        let mut portal_session = test_claims(Some("micelia"), "client", Some("employee"));
        portal_session.token_type = Some("session".to_string());
        portal_session.aud = None;
        let mut wrong_audience = test_claims(Some("micelia"), "client", Some("employee"));
        wrong_audience.aud = Some("otra".to_string());
        let mut without_grant = test_claims(Some("micelia"), "client", Some("employee"));
        without_grant.session_id = None;
        for claims in [portal_session, wrong_audience, without_grant] {
            let header = auth(&sign_test_jwt(&claims));
            assert_eq!(call(&state, "GET", "/api/orders", &header, "").await.0, 401);
        }
        // La cookie antigua del portal no sirve en la tienda.
        let old = format!("Cookie: session={}\r\n", good);
        assert_eq!(call(&state, "GET", "/api/orders", &old, "").await.0, 401);
    }

    #[tokio::test]
    async fn security_headers_are_added_to_app_responses() {
        let state = test_state(None, None);
        for path in ["/health", "/api/orders", "/no-existe"] {
            let (_, response) = send_http(
                state.clone(),
                &format!(
                    "GET {} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
                    path
                ),
            )
            .await;
            assert_eq!(
                header_value(&response, "x-content-type-options: ").as_deref(),
                Some("nosniff"),
                "{path}"
            );
            assert_eq!(
                header_value(&response, "x-frame-options: ").as_deref(),
                Some("SAMEORIGIN"),
                "{path}"
            );
            assert_eq!(
                header_value(&response, "referrer-policy: ").as_deref(),
                Some("strict-origin-when-cross-origin"),
                "{path}"
            );
            assert_eq!(
                header_value(&response, "permissions-policy: ").as_deref(),
                Some(super::PERMISSIONS_POLICY),
                "{path}"
            );
            assert_eq!(
                header_value(&response, "content-security-policy: ").as_deref(),
                Some(super::CONTENT_SECURITY_POLICY),
                "{path}"
            );
        }
    }

    async fn post_raw(
        state: &Arc<AppState>,
        path: &str,
        headers: &str,
        body: &str,
    ) -> (u16, String) {
        send_http(
            state.clone(),
            &format!(
                "POST {} HTTP/1.1\r\nHost: localhost\r\n{}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                path,
                headers,
                body.len(),
                body
            ),
        )
        .await
    }

    fn session_cookie_pair(response: &str) -> String {
        header_value(response, "set-cookie: ")
            .expect("set-cookie header")
            .split(';')
            .next()
            .unwrap()
            .to_string()
    }

    #[tokio::test]
    async fn admin_users_require_admin_role_and_tenant_scope() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        let admin = bearer("admin", "portal_admin", Some("admin@micelia.cl"));
        let create =
            r#"{"name":"Ana","email":"ana@micelia.cl","role":"employee","send_invitation":true}"#;
        let (status, created) = call(&state, "POST", "/api/admin/users", &admin, create).await;
        assert_eq!(status, 201);
        assert_eq!(created["user"]["email"], "ana@micelia.cl");
        assert_eq!(created["user"]["role"], "employee");
        assert_eq!(created["user"]["active"], true);
        assert_eq!(created["invitation_sent"], false);
        assert!(created["user"].get("password").is_none());
        assert!(created["user"].get("password_hash").is_none());
        let user_id = created["user"]["id"].as_str().unwrap().to_string();

        let (status, listing) = call(&state, "GET", "/api/admin/users", &admin, "").await;
        assert_eq!(status, 200);
        assert_eq!(listing["total"], 1);
        assert_eq!(listing["users"][0]["email"], "ana@micelia.cl");

        for (role, profile) in [
            ("client", "employee"),
            ("client", "technician"),
            ("client", "monitoring"),
            ("client", "client"),
        ] {
            let auth = bearer(role, profile, Some("otro@micelia.cl"));
            assert_eq!(
                call(&state, "GET", "/api/admin/users", &auth, "").await.0,
                403,
                "{profile} no lista usuarios"
            );
            assert_eq!(
                call(&state, "POST", "/api/admin/users", &auth, create)
                    .await
                    .0,
                403,
                "{profile} no crea usuarios"
            );
            let patch = r#"{"active":false}"#;
            assert_eq!(
                call(
                    &state,
                    "PATCH",
                    &format!("/api/admin/users/{user_id}"),
                    &auth,
                    patch
                )
                .await
                .0,
                403
            );
            let reset = r#"{"mode":"email"}"#;
            assert_eq!(
                call(
                    &state,
                    "POST",
                    &format!("/api/admin/users/{user_id}/reset-password"),
                    &auth,
                    reset
                )
                .await
                .0,
                403
            );
        }

        assert_eq!(call(&state, "GET", "/api/admin/users", "", "").await.0, 401);

        let m2m_state = test_state(Some("m2m-secret"), Some(TEST_RSA_PUBLIC_PEM));
        let machine = "X-API-Key: m2m-secret\r\nX-Tenant-Id: micelia\r\n";
        assert_eq!(
            call(&m2m_state, "GET", "/api/admin/users", machine, "")
                .await
                .0,
            403
        );

        let other_admin = format!(
            "Authorization: Bearer {}\r\n",
            sign_test_jwt(&test_claims(
                Some("laespiguita"),
                "admin",
                Some("portal_admin")
            ))
        );
        let (status, other_list) = call(&state, "GET", "/api/admin/users", &other_admin, "").await;
        assert_eq!(status, 200);
        assert_eq!(other_list["total"], 0);
        let patch = r#"{"active":false}"#;
        assert_eq!(
            call(
                &state,
                "PATCH",
                &format!("/api/admin/users/{user_id}"),
                &other_admin,
                patch
            )
            .await
            .0,
            404
        );
        let crossed = format!("{admin}X-Tenant-Id: laespiguita\r\n");
        assert_eq!(
            call(&state, "GET", "/api/admin/users", &crossed, "")
                .await
                .0,
            403
        );
    }

    #[tokio::test]
    async fn admin_users_validate_dto_passwords_and_duplicate_email() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        let admin = bearer("admin", "portal_admin", Some("admin@micelia.cl"));
        let invite = r#"{"name":"  Ana Pérez  ","email":"  Ana@Micelia.CL ","role":"employee","send_invitation":true}"#;
        let (status, created) = call(&state, "POST", "/api/admin/users", &admin, invite).await;
        assert_eq!(status, 201);
        assert_eq!(created["user"]["name"], "Ana Pérez");
        assert_eq!(created["user"]["email"], "ana@micelia.cl");
        assert_eq!(created["user"]["last_login_at"], serde_json::Value::Null);

        let duplicate = r#"{"name":"Otra","email":"ANA@micelia.cl","role":"technician","send_invitation":true}"#;
        let (status, body) = call(&state, "POST", "/api/admin/users", &admin, duplicate).await;
        assert_eq!(status, 409);
        assert_eq!(body["error"], "email_conflict");

        for (payload, expected_code) in [
            (
                r#"{"name":"Beto","email":"beto@micelia.cl","role":"technician","send_invitation":false,"password":"corta"}"#,
                "weak_password",
            ),
            (
                r#"{"name":"Beto","email":"beto@micelia.cl","role":"technician","send_invitation":false}"#,
                "password_required",
            ),
            (
                r#"{"name":"Beto","email":"beto@micelia.cl","role":"technician","send_invitation":true,"password":"clave-temporal-123"}"#,
                "password_not_allowed",
            ),
            (
                r#"{"name":"Beto","email":"beto@micelia.cl","role":"superadmin","send_invitation":true}"#,
                "invalid_payload",
            ),
            (
                r#"{"name":"Beto","email":"beto@micelia.cl","role":"technician","send_invitation":true,"tenant_id":"impacta"}"#,
                "invalid_payload",
            ),
            (
                r#"{"name":"Beto","email":"no-es-correo","role":"technician","send_invitation":true}"#,
                "invalid_email",
            ),
        ] {
            let (status, body) = call(&state, "POST", "/api/admin/users", &admin, payload).await;
            assert_eq!(status, 400, "{payload}");
            assert_eq!(body["error"], expected_code, "{payload}");
        }

        let temp = r#"{"name":"Beto","email":"beto@micelia.cl","role":"technician","send_invitation":false,"password":"clave-temporal-123"}"#;
        let (status, created_temp) = call(&state, "POST", "/api/admin/users", &admin, temp).await;
        assert_eq!(status, 201);
        assert_eq!(created_temp["invitation_sent"], false);
        let serialized = created_temp.to_string();
        assert!(!serialized.contains("clave-temporal-123"));
        assert!(!serialized.contains("password_hash"));

        let (status, filtered) = call(
            &state,
            "GET",
            "/api/admin/users?search=beto&role=technician&status=active",
            &admin,
            "",
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(filtered["total"], 1);
        assert_eq!(filtered["users"][0]["email"], "beto@micelia.cl");

        let (status, empty) = call(
            &state,
            "GET",
            "/api/admin/users?status=inactive",
            &admin,
            "",
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(empty["total"], 0);

        for (query, expected_code) in [
            ("role=superadmin", "invalid_role"),
            ("status=deleted", "invalid_status"),
        ] {
            let (status, body) = call(
                &state,
                "GET",
                &format!("/api/admin/users?{query}"),
                &admin,
                "",
            )
            .await;
            assert_eq!(status, 400);
            assert_eq!(body["error"], expected_code);
        }
    }

    #[tokio::test]
    async fn admin_users_protect_last_admin_and_reset_password() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        let admin = bearer("admin", "portal_admin", Some("admin@micelia.cl"));
        let first = r#"{"name":"Primera Admin","email":"admin1@micelia.cl","role":"admin","send_invitation":false,"password":"clave-admin-12345"}"#;
        let (status, created) = call(&state, "POST", "/api/admin/users", &admin, first).await;
        assert_eq!(status, 201);
        let first_id = created["user"]["id"].as_str().unwrap().to_string();

        let demote = r#"{"role":"employee"}"#;
        let (status, body) = call(
            &state,
            "PATCH",
            &format!("/api/admin/users/{first_id}"),
            &admin,
            demote,
        )
        .await;
        assert_eq!(status, 409);
        assert_eq!(body["error"], "last_admin");
        let deactivate = r#"{"active":false}"#;
        let (status, body) = call(
            &state,
            "PATCH",
            &format!("/api/admin/users/{first_id}"),
            &admin,
            deactivate,
        )
        .await;
        assert_eq!(status, 409);
        assert_eq!(body["error"], "last_admin");

        for (payload, expected_code) in [
            ("{}", "no_changes"),
            (r#"{"role":"root"}"#, "invalid_payload"),
            (
                r#"{"role":"employee","tenant_id":"impacta"}"#,
                "invalid_payload",
            ),
        ] {
            let (status, body) = call(
                &state,
                "PATCH",
                &format!("/api/admin/users/{first_id}"),
                &admin,
                payload,
            )
            .await;
            assert_eq!(status, 400, "{payload}");
            assert_eq!(body["error"], expected_code, "{payload}");
        }
        assert_eq!(
            call(&state, "PATCH", "/api/admin/users/999", &admin, demote)
                .await
                .0,
            404
        );
        assert_eq!(
            call(&state, "PATCH", "/api/admin/users/abc", &admin, demote)
                .await
                .0,
            404
        );

        let second = r#"{"name":"Segunda Admin","email":"admin2@micelia.cl","role":"admin","send_invitation":true}"#;
        let (status, created2) = call(&state, "POST", "/api/admin/users", &admin, second).await;
        assert_eq!(status, 201);
        let second_id = created2["user"]["id"].as_str().unwrap().to_string();

        let (status, updated) = call(
            &state,
            "PATCH",
            &format!("/api/admin/users/{first_id}"),
            &admin,
            demote,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(updated["user"]["role"], "employee");

        // Ahora la segunda es la única admin activa.
        for payload in [r#"{"active":false}"#, r#"{"role":"technician"}"#] {
            let (status, body) = call(
                &state,
                "PATCH",
                &format!("/api/admin/users/{second_id}"),
                &admin,
                payload,
            )
            .await;
            assert_eq!(status, 409);
            assert_eq!(body["error"], "last_admin");
        }

        let (status, updated) = call(
            &state,
            "PATCH",
            &format!("/api/admin/users/{first_id}"),
            &admin,
            deactivate,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(updated["user"]["active"], false);

        let weak_reset = r#"{"mode":"temporary","temporary_password":"corta"}"#;
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/admin/users/{first_id}/reset-password"),
            &admin,
            weak_reset,
        )
        .await;
        assert_eq!(status, 400);
        assert_eq!(body["error"], "weak_password");

        let temp_reset = r#"{"mode":"temporary","temporary_password":"nueva-clave-1234"}"#;
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/admin/users/{first_id}/reset-password"),
            &admin,
            temp_reset,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["user_id"], first_id);
        assert_eq!(body["mode"], "temporary");
        assert_eq!(body["status"], "updated");
        assert!(!body.to_string().contains("nueva-clave-1234"));

        let email_reset = r#"{"mode":"email"}"#;
        let (status, body) = call(
            &state,
            "POST",
            &format!("/api/admin/users/{first_id}/reset-password"),
            &admin,
            email_reset,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(body["mode"], "email");
        assert_eq!(body["status"], "pending_delivery");
        assert!(body.get("token").is_none());

        for payload in [
            r#"{"mode":"email","temporary_password":"x"}"#,
            r#"{"mode":"sms"}"#,
            r#"{"mode":"temporary"}"#,
        ] {
            let (status, _) = call(
                &state,
                "POST",
                &format!("/api/admin/users/{first_id}/reset-password"),
                &admin,
                payload,
            )
            .await;
            assert_eq!(status, 400, "{payload}");
        }
        assert_eq!(
            call(
                &state,
                "POST",
                "/api/admin/users/999/reset-password",
                &admin,
                email_reset
            )
            .await
            .0,
            404
        );
    }

    #[tokio::test]
    async fn admin_local_login_creates_revocable_session_and_respects_roles() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        let portal_admin = bearer("admin", "portal_admin", Some("admin@micelia.cl"));
        let admin_user = r#"{"name":"Admin Local","email":"admin.local@micelia.cl","role":"admin","send_invitation":false,"password":"clave-admin-12345"}"#;
        let (status, created_admin) = call(
            &state,
            "POST",
            "/api/admin/users",
            &portal_admin,
            admin_user,
        )
        .await;
        assert_eq!(status, 201);
        let admin_id = created_admin["user"]["id"].as_str().unwrap().to_string();
        let employee_user = r#"{"name":"Empleado Local","email":"empleado@micelia.cl","role":"employee","send_invitation":false,"password":"clave-empleado-123"}"#;
        let (status, created_emp) = call(
            &state,
            "POST",
            "/api/admin/users",
            &portal_admin,
            employee_user,
        )
        .await;
        assert_eq!(status, 201);
        let employee_id = created_emp["user"]["id"].as_str().unwrap().to_string();

        let wrong_login = r#"{"email":"empleado@micelia.cl","password":"otra-clave-12345"}"#;
        let (status, response) = post_raw(&state, "/api/admin/auth/login", "", wrong_login).await;
        assert_eq!(status, 401);
        assert!(response.contains("\"error\":\"invalid_credentials\""));
        assert!(!response.to_ascii_lowercase().contains("set-cookie"));

        let unknown_login = r#"{"email":"nadie@micelia.cl","password":"clave-empleado-123"}"#;
        assert_eq!(
            post_raw(&state, "/api/admin/auth/login", "", unknown_login)
                .await
                .0,
            401
        );

        let employee_login = r#"{"email":"empleado@micelia.cl","password":"clave-empleado-123"}"#;
        let (status, response) =
            post_raw(&state, "/api/admin/auth/login", "", employee_login).await;
        assert_eq!(status, 200);
        assert!(!response.contains("clave-empleado-123"));
        assert!(!response.contains("password_hash"));
        let cookie_header = header_value(&response, "set-cookie: ").expect("cookie de sesión");
        assert!(cookie_header.starts_with("__Host-micelia-session="));
        for flag in [
            "HttpOnly",
            "Secure",
            "SameSite=Lax",
            "Path=/",
            "Max-Age=43200",
        ] {
            assert!(cookie_header.contains(flag), "{flag}");
        }
        let employee_cookie = session_cookie_pair(&response);
        let session_headers = format!("Cookie: {employee_cookie}\r\n");
        let (status, session) = get_raw(&state, "/api/auth/session", &session_headers).await;
        assert_eq!(status, 200);
        assert!(session.contains(&format!("\"sub\":\"{employee_id}\"")));
        assert!(session.contains("\"role\":\"client\""));
        assert!(session.contains("\"profile\":\"employee\""));
        assert!(session.contains("\"tenant_id\":\"micelia\""));

        // Empleado autenticado no puede gestionar usuarios.
        assert_eq!(
            call(&state, "GET", "/api/admin/users", &session_headers, "")
                .await
                .0,
            403
        );

        let admin_login = r#"{"email":"admin.local@micelia.cl","password":"clave-admin-12345"}"#;
        let (status, response) = post_raw(&state, "/api/admin/auth/login", "", admin_login).await;
        assert_eq!(status, 200);
        let admin_cookie = session_cookie_pair(&response);
        let admin_cookie_header = format!("Cookie: {admin_cookie}\r\n");
        assert_eq!(
            call(&state, "GET", "/api/admin/users", &admin_cookie_header, "")
                .await
                .0,
            200
        );

        // Escrituras con cookie exigen Origin propio.
        let create_payload = r#"{"name":"Nuevo","email":"nuevo@micelia.cl","role":"monitoring","send_invitation":true}"#;
        assert_eq!(
            call(
                &state,
                "POST",
                "/api/admin/users",
                &admin_cookie_header,
                create_payload
            )
            .await
            .0,
            403
        );
        let with_origin = format!("{}Origin: {}\r\n", admin_cookie_header, STORE_ORIGIN);
        assert_eq!(
            call(
                &state,
                "POST",
                "/api/admin/users",
                &with_origin,
                create_payload
            )
            .await
            .0,
            201
        );

        // Restablecer contraseña temporal revoca las sesiones locales.
        let reset_payload = r#"{"mode":"temporary","temporary_password":"empleado-nueva-123"}"#;
        let (status, _) = call(
            &state,
            "POST",
            &format!("/api/admin/users/{employee_id}/reset-password"),
            &portal_admin,
            reset_payload,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            get_raw(&state, "/api/auth/session", &session_headers)
                .await
                .0,
            401
        );
        let old_password_login =
            r#"{"email":"empleado@micelia.cl","password":"clave-empleado-123"}"#;
        assert_eq!(
            post_raw(&state, "/api/admin/auth/login", "", old_password_login)
                .await
                .0,
            401
        );

        // Cierre de sesión local con Origin propio.
        assert_eq!(
            call(
                &state,
                "POST",
                "/api/auth/portal/logout",
                &admin_cookie_header,
                ""
            )
            .await
            .0,
            403
        );
        let (status, body) =
            call(&state, "POST", "/api/auth/portal/logout", &with_origin, "").await;
        assert_eq!(status, 200);
        assert_eq!(body["revoked"], true);
        assert_eq!(
            get_raw(&state, "/api/auth/session", &admin_cookie_header)
                .await
                .0,
            401
        );

        let deactivate = r#"{"active":false}"#;
        let (status, _) = call(
            &state,
            "PATCH",
            &format!("/api/admin/users/{employee_id}"),
            &portal_admin,
            deactivate,
        )
        .await;
        assert_eq!(status, 200);
        let new_password_login =
            r#"{"email":"empleado@micelia.cl","password":"empleado-nueva-123"}"#;
        assert_eq!(
            post_raw(&state, "/api/admin/auth/login", "", new_password_login)
                .await
                .0,
            401
        );

        // Admin local puede desactivarse si queda otra admin activa.
        let second_admin = r#"{"name":"Admin Dos","email":"admin2.local@micelia.cl","role":"admin","send_invitation":true}"#;
        assert_eq!(
            call(
                &state,
                "POST",
                "/api/admin/users",
                &portal_admin,
                second_admin
            )
            .await
            .0,
            201
        );
        let (status, _) = call(
            &state,
            "PATCH",
            &format!("/api/admin/users/{admin_id}"),
            &portal_admin,
            deactivate,
        )
        .await;
        assert_eq!(status, 200);
    }

    #[tokio::test]
    async fn public_seo_assets_are_served_with_safe_metadata_and_content_types() {
        let state = test_state(None, Some(TEST_RSA_PUBLIC_PEM));
        let dashboard = format!("{}/../dashboard", env!("CARGO_MANIFEST_DIR"));
        let (status, llms_response) = send_http_with_static(
            state.clone(),
            "GET /llms.txt HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            &dashboard,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            header_value(&llms_response, "content-type: ").as_deref(),
            Some("text/plain; charset=utf-8")
        );
        let llms = llms_response.split_once("\r\n\r\n").unwrap().1;
        assert!(llms.starts_with("# Micelia\n> "));
        for forbidden in ["ü", "RUT", "precio", "prueba", "@"] {
            assert!(!llms.to_lowercase().contains(&forbidden.to_lowercase()));
        }

        let (status, sitemap_response) = send_http_with_static(
            state,
            "GET /sitemap.xml HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
            &dashboard,
        )
        .await;
        assert_eq!(status, 200);
        assert_eq!(
            header_value(&sitemap_response, "content-type: ").as_deref(),
            Some("application/xml; charset=utf-8")
        );
        let sitemap = sitemap_response.split_once("\r\n\r\n").unwrap().1;
        assert!(sitemap.contains("https://micelia.pinguinoseguro.cl/"));
        for url in [
            "https://micelia.pinguinoseguro.cl/",
            "https://micelia.pinguinoseguro.cl/biblioteca.html",
            "https://micelia.pinguinoseguro.cl/articulos/receta_tacos/",
            "https://micelia.pinguinoseguro.cl/articulos/guia_autocultivo/",
        ] {
            assert!(sitemap.contains(url), "missing canonical URL {url}");
            assert!(llms.contains(url), "missing llms.txt URL {url}");
        }
        for excluded in ["/admin", "/login", "/api/"] {
            assert!(!sitemap.contains(excluded));
        }

        let index = include_str!("../../dashboard/index.html");
        let library = include_str!("../../dashboard/biblioteca.html");
        for html in [index, library] {
            assert!(html.contains("name=\"description\""));
            assert!(html.contains("rel=\"canonical\""));
            assert!(html.contains("property=\"og:title\""));
            assert!(html.contains("name=\"twitter:card\""));
            assert!(html.contains("type=\"application/ld+json\""));
            assert!(html.contains("rel=\"alternate\" type=\"text/plain\" href=\"/llms.txt\""));
            assert!(!html.contains('ü'));
        }
        let article_path = format!(
            "{}/../dashboard/articulos/receta_tacos/index.html",
            env!("CARGO_MANIFEST_DIR")
        );
        let article = std::fs::read_to_string(article_path).expect("generated public article");
        for expected in [
            "<link rel=\"canonical\" href=\"https://micelia.pinguinoseguro.cl/articulos/receta_tacos/\">",
            "<link rel=\"alternate\" type=\"text/plain\" href=\"/llms.txt\">",
            "property=\"og:title\"",
            "name=\"twitter:card\"",
            "type=\"application/ld+json\"",
        ] {
            assert!(article.contains(expected), "missing article metadata {expected}");
        }
        let robots = include_str!("../../dashboard/robots.txt");
        assert!(robots.contains("Sitemap: https://micelia.pinguinoseguro.cl/sitemap.xml"));
    }
}

#[cfg(test)]
mod pg_reconnect_tests {
    use super::{
        connect_pg, init_pg_schema, supervise_pg_connection, PgConnectionFuture, PgHandle,
        PgRetryConfig,
    };
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Arc, Mutex as StdMutex,
    };
    use std::time::{Duration, SystemTime, UNIX_EPOCH};

    #[derive(Debug)]
    struct FakeClient {
        id: usize,
    }

    #[test]
    fn retry_delay_doubles_and_caps_at_max() {
        let retry = PgRetryConfig {
            initial_delay: Duration::from_millis(100),
            max_delay: Duration::from_millis(350),
        };
        let second = retry.next_delay(Duration::from_millis(100));
        assert_eq!(second, Duration::from_millis(200));
        let third = retry.next_delay(second);
        assert_eq!(third, Duration::from_millis(350));
        assert_eq!(retry.next_delay(third), Duration::from_millis(350));
    }

    #[tokio::test]
    async fn supervisor_retries_initial_failures_and_reconnects_after_disconnect() {
        use tokio::sync::oneshot;

        let attempts = Arc::new(AtomicUsize::new(0));
        let activations = Arc::new(StdMutex::new(Vec::<usize>::new()));
        let deactivations = Arc::new(AtomicUsize::new(0));

        let (disconnect_tx, disconnect_rx) = oneshot::channel::<Result<(), String>>();
        let disconnect_rx = Arc::new(tokio::sync::Mutex::new(Some(disconnect_rx)));

        let connect_attempts = attempts.clone();
        let connect = move || {
            let attempt = connect_attempts.fetch_add(1, Ordering::SeqCst);
            let disconnect_rx = disconnect_rx.clone();
            async move {
                match attempt {
                    0 | 1 => Err("postgres offline".to_string()),
                    2 => {
                        let rx = disconnect_rx
                            .lock()
                            .await
                            .take()
                            .expect("primera conexión disponible");
                        let connection: PgConnectionFuture = Box::pin(async move {
                            rx.await
                                .unwrap_or_else(|_| Err("señal perdida".to_string()))
                        });
                        Ok((FakeClient { id: 1 }, connection))
                    }
                    other => {
                        let connection: PgConnectionFuture = Box::pin(std::future::pending());
                        Ok((FakeClient { id: other }, connection))
                    }
                }
            }
        };

        let activations_for_activate = activations.clone();
        let activate = move |client: FakeClient| {
            let activations = activations_for_activate.clone();
            async move {
                activations.lock().unwrap().push(client.id);
            }
        };
        let deactivations_for_deactivate = deactivations.clone();
        let deactivate = move || {
            let deactivations = deactivations_for_deactivate.clone();
            async move {
                deactivations.fetch_add(1, Ordering::SeqCst);
            }
        };

        let retry = PgRetryConfig {
            initial_delay: Duration::from_millis(1),
            max_delay: Duration::from_millis(4),
        };
        let supervisor = tokio::spawn(supervise_pg_connection(
            "TestPG",
            "postgresql://user:secret@localhost:5432/test".to_string(),
            retry,
            connect,
            activate,
            deactivate,
        ));

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if activations.lock().unwrap().first().copied() == Some(1) {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("debe activar tras dos fallos iniciales");
        assert!(attempts.load(Ordering::SeqCst) >= 3);
        assert_eq!(*activations.lock().unwrap(), vec![1]);
        assert_eq!(deactivations.load(Ordering::SeqCst), 0);

        disconnect_tx
            .send(Err("connection closed".to_string()))
            .unwrap();

        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if activations.lock().unwrap().len() >= 2 {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("debe reconectar tras caer la conexión");
        let seen = activations.lock().unwrap().clone();
        assert_eq!(seen[0], 1);
        assert!(
            seen[1] >= 3,
            "la reconexión debe usar un cliente nuevo: {seen:?}"
        );
        assert_eq!(deactivations.load(Ordering::SeqCst), 1);
        supervisor.abort();
    }

    #[tokio::test]
    async fn supervisor_retries_until_real_postgres_and_initializes_schema() {
        let Some(url) = std::env::var("MICELIA_TEST_DATABASE_URL")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        else {
            eprintln!(
                "MICELIA_TEST_DATABASE_URL no definido; se omite prueba de reconexión PostgreSQL"
            );
            return;
        };

        let attempts = Arc::new(AtomicUsize::new(0));
        let active_client = PgHandle::default();
        let tenant = format!(
            "reconn{}",
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        );
        let retry = PgRetryConfig {
            initial_delay: Duration::from_millis(5),
            max_delay: Duration::from_millis(20),
        };

        let connect_attempts = attempts.clone();
        let valid_url = url.clone();
        let connect = move || {
            let attempt = connect_attempts.fetch_add(1, Ordering::SeqCst);
            let valid_url = valid_url.clone();
            async move {
                let target = if attempt == 0 {
                    // Primer intento contra un puerto local cerrado, sin credenciales.
                    "postgresql://postgres@127.0.0.1:1/micelia".to_string()
                } else {
                    valid_url
                };
                connect_pg(&target).await
            }
        };

        let active_for_activate = active_client.clone();
        let tenant_for_activate = tenant.clone();
        let activate = move |client: tokio_postgres::Client| {
            let active = active_for_activate.clone();
            let tenant = tenant_for_activate.clone();
            async move {
                init_pg_schema(&client, &tenant).await;
                active.set(Some(Arc::new(client))).await;
            }
        };
        let active_for_deactivate = active_client.clone();
        let deactivate = move || {
            let active = active_for_deactivate.clone();
            async move {
                active.set(None).await;
            }
        };

        let supervisor = tokio::spawn(supervise_pg_connection(
            "TestPGReal",
            url.clone(),
            retry,
            connect,
            activate,
            deactivate,
        ));

        let client = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Some(client) = active_client.get().await {
                    break client;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("debe conectar tras el primer intento fallido");

        assert!(attempts.load(Ordering::SeqCst) >= 2);
        let row = client
            .query_opt(
                "SELECT display_name FROM portal_tenants WHERE id = $1",
                &[&tenant],
            )
            .await
            .expect("consultar tenant inicializado")
            .expect("init_pg_schema debe crear el tenant por defecto");
        let _: String = row.get(0);
        client
            .query(
                "SELECT id FROM truthsync_orders WHERE tenant_id = $1 LIMIT 1",
                &[&tenant],
            )
            .await
            .expect("tabla truthsync_orders disponible tras init_pg_schema");
        supervisor.abort();
    }
}
