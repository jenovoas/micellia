use std::{io, sync::Arc};
use tokio::net::{TcpListener as TokioTcpListener, TcpStream};
use tokio::sync::broadcast;
use tokio::sync::RwLock;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, BufReader};
use serde::{Serialize, Deserialize};
use axum::{
    routing::{get, put},
    Router,
    extract::ws::{WebSocketUpgrade, WebSocket, Message},
    response::IntoResponse,
    Json,
};
use tower_http::cors::CorsLayer;

// Configuración por defecto
const DEFAULT_TCP_BIND_ADDR: &str = "127.0.0.1";
const TCP_PORT: u16 = 4000;
const HTTP_PORT: u16 = 8080;
const PG_URL: &str = "postgresql://postgres:postgres@localhost:5432/micelia";
const REDIS_URL: &str = "redis://127.0.0.1:6379/";

// Estado del cultivo y la cámara autónoma
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ChamberState {
    cell_id: String,
    current_state: String,
    temp_raw: i64,
    hum_raw: i64,
    co2_raw: i64,
    diff_press_raw: i64,
    damper_closed: bool,
    extractor_active: bool,
}

impl Default for ChamberState {
    fn default() -> Self {
        Self {
            cell_id: "cell_001".to_string(),
            current_state: "FRUCTIFICACION".to_string(),
            temp_raw: (19.5 * 216000.0) as i64, // ~19.5°C
            hum_raw: (92.15 * 216000.0) as i64, // ~92.15%
            co2_raw: 780 * 216000,           // 780 ppm
            diff_press_raw: 2160,            // 0.01 units
            damper_closed: false,
            extractor_active: true,
        }
    }
}

// Telemetría entrante de los sensores del firmware
#[derive(Debug, Deserialize, Serialize, Clone)]
struct TelemetryPayload {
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

struct AppState {
    chamber: RwLock<ChamberState>,
    tx: broadcast::Sender<serde_json::Value>,
    pg_client: Option<tokio_postgres::Client>,
    redis_client: Option<redis::aio::Connection>,
    orders_api_token: Option<String>,
}

#[tokio::main]
async fn main() {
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

    // Conexión opcional a base de datos PostgreSQL (TruthSync)
    let pg_client = match tokio_postgres::connect(&pg_url, tokio_postgres::NoTls).await {
        Ok((client, connection)) => {
            tokio::spawn(async move {
                if let Err(e) = connection.await {
                    eprintln!("Error de conexión en Postgres: {}", e);
                }
            });
            println!("TruthSync: Conectado a PostgreSQL en {}", sanitize_database_url(&pg_url));
            
            // Crear tabla de ledger si no existe
            let _ = client.execute(
                "CREATE TABLE IF NOT EXISTS truthsync_ledger (
                    id SERIAL PRIMARY KEY,
                    timestamp TIMESTAMPTZ DEFAULT NOW(),
                    cell_id TEXT,
                    state_from TEXT,
                    state_to TEXT,
                    signature TEXT
                )",
                &[]
            ).await;
            
            // Crear tabla de pedidos si no existe
            let _ = client.execute(
                "CREATE TABLE IF NOT EXISTS truthsync_orders (
                    id SERIAL PRIMARY KEY,
                    timestamp TIMESTAMPTZ DEFAULT NOW(),
                    customer_name TEXT,
                    customer_email TEXT,
                    items TEXT,
                    total_amount INT,
                    status TEXT DEFAULT 'Procesando',
                    signature TEXT
                )",
                &[]
            ).await;

            // Ejecutar migración para agregar columna status en caso de que ya exista la tabla vieja
            let _ = client.execute(
                "ALTER TABLE truthsync_orders ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'Procesando'",
                &[]
            ).await;
            Some(client)
        }
        Err(_) => {
            println!("TruthSync: Operando en modo 'Ledger local simulado' (Postgres offline)");
            None
        }
    };

    // Conexión opcional a Redis (Caché de estado)
    let redis_conn = match redis::Client::open(redis_url.as_str()) {
        Ok(client) => match client.get_tokio_connection().await {
            Ok(conn) => {
                println!("State Cache: Conectado a Redis en {}", sanitize_database_url(&redis_url));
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

    let orders_api_token = parse_orders_api_token(std::env::var("ORDERS_API_TOKEN").ok());
    if orders_api_token.is_none() {
        eprintln!("AVISO: ORDERS_API_TOKEN no configurado; /api/orders y /ws operarán en modo fail-closed (401 Unauthorized).");
    }

    // Inicializar estado compartido y canal de transmisión
    let (tx, _) = broadcast::channel(100);
    let app_state = Arc::new(AppState {
        chamber: RwLock::new(ChamberState::default()),
        tx,
        pg_client,
        redis_client: redis_conn,
        orders_api_token,
    });

    // Clonar estado para las distintas tareas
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

    let listener_http = tokio::net::TcpListener::bind(format!("0.0.0.0:{}", http_port)).await.unwrap();
    println!("API Gateway: Servidor HTTP/WebSocket listo en http://0.0.0.0:{}", http_port);
    axum::serve(listener_http, app).await.unwrap();
}

fn build_app(state: Arc<AppState>, static_dir: String) -> Router {
    let ws_route = Router::new()
        .route("/ws", get(ws_handler))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_ws_auth,
        ));

    let orders_routes = Router::new()
        .route("/api/orders", get(get_orders).post(create_order))
        .route("/api/orders/status", put(update_order_status))
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            require_orders_auth,
        ));

    Router::new()
        .merge(ws_route)
        .merge(orders_routes)
        .fallback_service(tower_http::services::ServeDir::new(static_dir))
        .layer(CorsLayer::permissive())
        .with_state(state)
}

fn resolve_tcp_bind_addr(raw: Option<String>, port: u16) -> String {
    let host = raw
        .and_then(|value| {
            let trimmed = value.trim().to_string();
            if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            }
        })
        .unwrap_or_else(|| DEFAULT_TCP_BIND_ADDR.to_string());
    format!("{}:{}", host, port)
}

fn parse_orders_api_token(raw: Option<String>) -> Option<String> {
    raw.and_then(|token| {
        let trimmed = token.trim();
        if trimmed.is_empty() {
            None
        } else {
            Some(trimmed.to_string())
        }
    })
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

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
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

fn extract_presented_token(headers: &axum::http::HeaderMap) -> Option<&str> {
    if let Some(auth_val) = headers.get(axum::http::header::AUTHORIZATION) {
        let auth_str = auth_val.to_str().ok()?;
        if auth_str.len() >= 7 && auth_str[..7].eq_ignore_ascii_case("bearer ") {
            let token = auth_str[7..].trim();
            if !token.is_empty() {
                return Some(token);
            }
        }
        return None;
    }

    if let Some(api_key_val) = headers.get("x-api-key") {
        let api_key_str = api_key_val.to_str().ok()?.trim();
        if !api_key_str.is_empty() {
            return Some(api_key_str);
        }
    }

    None
}

fn is_orders_authorized(expected_token: Option<&str>, headers: &axum::http::HeaderMap) -> bool {
    let Some(expected) = expected_token.filter(|t| !t.trim().is_empty()) else {
        // Fail-closed: si no hay token configurado en el servidor, rechazar siempre.
        return false;
    };
    let Some(presented) = extract_presented_token(headers) else {
        return false;
    };
    constant_time_eq(expected.as_bytes(), presented.as_bytes())
}

async fn require_orders_auth(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    if !is_orders_authorized(state.orders_api_token.as_deref(), request.headers()) {
        return (
            axum::http::StatusCode::UNAUTHORIZED,
            axum::Json(serde_json::json!({
                "status": "error",
                "error": "unauthorized"
            })),
        )
            .into_response();
    }
    next.run(request).await
}

#[derive(Debug, Deserialize)]
struct WsAuthQuery {
    token: Option<String>,
}

fn extract_ws_token(headers: &axum::http::HeaderMap, uri: &axum::http::Uri) -> Option<String> {
    if let Some(header_token) = extract_presented_token(headers) {
        return Some(header_token.to_string());
    }

    if let Ok(axum::extract::Query(query)) = axum::extract::Query::<WsAuthQuery>::try_from_uri(uri) {
        if let Some(token) = query.token {
            let trimmed = token.trim();
            if !trimmed.is_empty() {
                return Some(trimmed.to_string());
            }
        }
    }

    None
}

fn is_ws_authorized(
    expected_token: Option<&str>,
    headers: &axum::http::HeaderMap,
    uri: &axum::http::Uri,
) -> bool {
    let Some(expected) = expected_token.filter(|t| !t.trim().is_empty()) else {
        // Fail-closed: si no hay token configurado en el servidor, rechazar siempre.
        return false;
    };
    let Some(presented) = extract_ws_token(headers, uri) else {
        return false;
    };
    constant_time_eq(expected.as_bytes(), presented.as_bytes())
}

async fn require_ws_auth(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    if !is_ws_authorized(
        state.orders_api_token.as_deref(),
        request.headers(),
        request.uri(),
    ) {
        return (
            axum::http::StatusCode::UNAUTHORIZED,
            axum::Json(serde_json::json!({
                "status": "error",
                "error": "unauthorized"
            })),
        )
            .into_response();
    }
    next.run(request).await
}

const MAX_TELEMETRY_FRAME_BYTES: usize = 4096;

// Cada muestra de telemetría ocupa una línea JSON terminada en '\n'.
async fn handle_node_connection(socket: TcpStream, addr: std::net::SocketAddr, state: Arc<AppState>) {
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

                // Procesar telemetría recibida y aplicar reglas MIP/Yatra.
                let mut chamber = state.chamber.write().await;
                chamber.cell_id = telemetry.cell_id.clone();
                chamber.temp_raw = telemetry.temp_raw;
                chamber.hum_raw = telemetry.hum_raw;
                chamber.co2_raw = telemetry.co2_raw;
                chamber.diff_press_raw = telemetry.diff_press_raw;

                // Regla de control de CO2 (umbral de 800 ppm).
                let co2_ppm = telemetry.co2_raw / 216000;
                chamber.extractor_active = co2_ppm > 800;

                // Regla de control de presión diferencial (prevención de Trichoderma).
                if telemetry.diff_press_raw < 500
                    && chamber.current_state != "CONTAMINACION_ALERTA"
                    && chamber.current_state != "SANITIZACION"
                {
                    let old_state = chamber.current_state.clone();
                    chamber.current_state = "CONTAMINACION_ALERTA".to_string();
                    chamber.damper_closed = true;
                    println!("MIP ALERT: ¡Pérdida de flujo de aire detectada! Hermetización activa. Transición: {} -> CONTAMINACION_ALERTA", old_state);
                    log_state_transition(&state, &chamber.cell_id, &old_state, "CONTAMINACION_ALERTA").await;
                }

                // Transmitir actualización al canal WebSocket.
                let _ = state.tx.send(serde_json::to_value(chamber.clone()).unwrap());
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
mod orders_auth_tests {
    use super::{build_app, constant_time_eq, parse_orders_api_token, resolve_tcp_bind_addr, sanitize_database_url, AppState, ChamberState};
    use std::sync::Arc;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::{broadcast, RwLock};

    fn test_state(orders_api_token: Option<&str>) -> Arc<AppState> {
        let (tx, _) = broadcast::channel(16);
        Arc::new(AppState {
            chamber: RwLock::new(ChamberState::default()),
            tx,
            pg_client: None,
            redis_client: None,
            orders_api_token: orders_api_token.map(str::to_string),
        })
    }

    async fn send_http_request(
        orders_api_token: Option<&str>,
        raw_request: &str,
    ) -> (u16, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = build_app(test_state(orders_api_token), ".".to_string());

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

    #[test]
    fn constant_time_eq_handles_equal_and_unequal_slices() {
        assert!(constant_time_eq(b"secret-token", b"secret-token"));
        assert!(!constant_time_eq(b"secret-token", b"secret-tokeN"));
        assert!(!constant_time_eq(b"secret-token", b"short"));
        assert!(!constant_time_eq(b"", b"nonempty"));
    }

    #[test]
    fn parse_orders_api_token_rejects_empty_and_whitespace() {
        assert_eq!(parse_orders_api_token(None), None);
        assert_eq!(parse_orders_api_token(Some("".to_string())), None);
        assert_eq!(parse_orders_api_token(Some("   \n\t ".to_string())), None);
        assert_eq!(
            parse_orders_api_token(Some("  token-123 \n".to_string())),
            Some("token-123".to_string())
        );
    }

    #[tokio::test]
    async fn orders_api_fails_closed_when_token_is_not_configured() {
        let (status_get, _) = send_http_request(
            None,
            "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer any-token\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status_get, 401);

        let body = r#"{"customer_name":"Test","customer_email":"t@example.com","items":"Ostra","total_amount":4500}"#;
        let post_req = format!(
            "POST /api/orders HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        let (status_post, _) = send_http_request(None, &post_req).await;
        assert_eq!(status_post, 401);

        let put_body = r#"{"order_id":1,"new_status":"Entregado"}"#;
        let put_req = format!(
            "PUT /api/orders/status HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            put_body.len(),
            put_body
        );
        let (status_put, _) = send_http_request(None, &put_req).await;
        assert_eq!(status_put, 401);
    }

    #[tokio::test]
    async fn orders_api_rejects_missing_and_invalid_tokens() {
        let (status_missing, _) = send_http_request(
            Some("expected-test-token"),
            "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status_missing, 401);

        let (status_invalid_bearer, _) = send_http_request(
            Some("expected-test-token"),
            "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer wrong-token\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status_invalid_bearer, 401);

        let (status_invalid_apikey, _) = send_http_request(
            Some("expected-test-token"),
            "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nX-API-Key: wrong-token\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status_invalid_apikey, 401);
    }

    #[tokio::test]
    async fn orders_api_accepts_valid_bearer_and_api_key_tokens() {
        let (status_get, body_get) = send_http_request(
            Some("expected-test-token"),
            "GET /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer expected-test-token\r\nConnection: close\r\n\r\n",
        )
        .await;
        assert_eq!(status_get, 200);
        assert!(body_get.contains("mock_initial_order_signature_12345"));

        let post_body = r#"{"customer_name":"Test","customer_email":"t@example.com","items":"Ostra","total_amount":4500}"#;
        let post_req = format!(
            "POST /api/orders HTTP/1.1\r\nHost: localhost\r\nAuthorization: Bearer expected-test-token\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            post_body.len(),
            post_body
        );
        let (status_post, body_post) = send_http_request(Some("expected-test-token"), &post_req).await;
        assert_eq!(status_post, 200);
        assert!(body_post.contains("\"status\":\"success\""));

        let put_body = r#"{"order_id":1,"new_status":"Entregado"}"#;
        let put_req = format!(
            "PUT /api/orders/status HTTP/1.1\r\nHost: localhost\r\nX-API-Key: expected-test-token\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            put_body.len(),
            put_body
        );
        let (status_put, body_put) = send_http_request(Some("expected-test-token"), &put_req).await;
        assert_eq!(status_put, 200);
        assert!(body_put.contains("\"status\":\"success\""));
    }

    async fn send_ws_handshake(
        orders_api_token: Option<&str>,
        path_and_query: &str,
        extra_headers: &str,
    ) -> (u16, String) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let app = build_app(test_state(orders_api_token), ".".to_string());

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

        let text = String::from_utf8_lossy(&buf).to_string();
        let status_code = text
            .lines()
            .next()
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|code| code.parse::<u16>().ok())
            .expect("valid HTTP status line");
        (status_code, text)
    }

    #[test]
    fn resolve_tcp_bind_addr_defaults_to_loopback() {
        assert_eq!(resolve_tcp_bind_addr(None, 4000), "127.0.0.1:4000");
        assert_eq!(resolve_tcp_bind_addr(Some("  \n".to_string()), 4000), "127.0.0.1:4000");
        assert_eq!(resolve_tcp_bind_addr(Some(" 10.0.0.5 ".to_string()), 4000), "10.0.0.5:4000");
    }

    #[test]
    fn sanitize_database_url_redacts_credentials_and_query_params() {
        assert_eq!(
            sanitize_database_url("postgresql://postgres:supersecret@db.micelia.local:5432/micelia"),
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
            sanitize_database_url("host=localhost port=5432 dbname=micelia user=postgres password=secret"),
            "<redacted>"
        );
    }

    #[test]
    fn sanitize_database_url_redacts_passwords_with_delimiters() {
        let with_slash =
            sanitize_database_url("postgres://user:pass/with/slash@db:5432/mydb?sslmode=require#frag");
        assert_eq!(with_slash, "postgres://db:5432/mydb");
        assert!(!with_slash.contains("user"));
        assert!(!with_slash.contains("pass/with/slash"));

        let with_query =
            sanitize_database_url("postgres://alice:p?ss=1&x=2@db:5432/mydb?sslmode=require");
        assert_eq!(with_query, "postgres://db:5432/mydb");
        assert!(!with_query.contains("alice"));
        assert!(!with_query.contains("p?ss"));

        let with_fragment =
            sanitize_database_url("postgres://alice:p#ss#word@db:5432/mydb#frag");
        assert_eq!(with_fragment, "postgres://db:5432/mydb");
        assert!(!with_fragment.contains("alice"));
        assert!(!with_fragment.contains("p#ss"));

        let with_all =
            sanitize_database_url("redis://admin:p@ss/w?rd#1:2@127.0.0.1:6379/0?timeout=5#top");
        assert_eq!(with_all, "redis://127.0.0.1:6379/0");
        assert!(!with_all.contains("admin"));
        assert!(!with_all.contains("p@ss"));

        let missing_at_userinfo =
            sanitize_database_url("postgres://user:secret_pass/mydb");
        assert_eq!(missing_at_userinfo, "postgres://<redacted>");
        assert!(!missing_at_userinfo.contains("secret_pass"));
    }

    #[tokio::test]
    async fn ws_fails_closed_when_token_is_not_configured() {
        let (status_header, _) = send_ws_handshake(
            None,
            "/ws",
            "Authorization: Bearer any-token\r\n",
        )
        .await;
        assert_eq!(status_header, 401);

        let (status_query, _) = send_ws_handshake(None, "/ws?token=any-token", "").await;
        assert_eq!(status_query, 401);
    }

    #[tokio::test]
    async fn ws_rejects_missing_and_invalid_tokens() {
        let (status_missing, _) = send_ws_handshake(Some("expected-test-token"), "/ws", "").await;
        assert_eq!(status_missing, 401);

        let (status_invalid_query, _) =
            send_ws_handshake(Some("expected-test-token"), "/ws?token=wrong-token", "").await;
        assert_eq!(status_invalid_query, 401);

        let (status_invalid_bearer, _) = send_ws_handshake(
            Some("expected-test-token"),
            "/ws",
            "Authorization: Bearer wrong-token\r\n",
        )
        .await;
        assert_eq!(status_invalid_bearer, 401);

        let (status_invalid_apikey, _) = send_ws_handshake(
            Some("expected-test-token"),
            "/ws",
            "X-API-Key: wrong-token\r\n",
        )
        .await;
        assert_eq!(status_invalid_apikey, 401);
    }

    #[tokio::test]
    async fn ws_accepts_valid_token_and_upgrades_to_websocket() {
        let (status_bearer, _) = send_ws_handshake(
            Some("expected-test-token"),
            "/ws",
            "Authorization: Bearer expected-test-token\r\n",
        )
        .await;
        assert_eq!(status_bearer, 101);

        let (status_apikey, _) = send_ws_handshake(
            Some("expected-test-token"),
            "/ws",
            "X-API-Key: expected-test-token\r\n",
        )
        .await;
        assert_eq!(status_apikey, 101);

        let (status_query, _) = send_ws_handshake(
            Some("expected-test-token"),
            "/ws?token=expected-test-token",
            "",
        )
        .await;
        assert_eq!(status_query, 101);
    }
}

#[derive(Debug, Deserialize, Serialize, Clone)]
struct OrderPayload {
    customer_name: String,
    customer_email: String,
    items: String,
    total_amount: i32,
}

#[derive(Debug, Deserialize, Serialize, Clone)]
struct OrderStatusPayload {
    order_id: i32,
    new_status: String,
}

// Obtener todas las órdenes registradas
async fn get_orders(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
) -> impl IntoResponse {
    let mut orders = Vec::new();

    if let Some(ref pg) = state.pg_client {
        let rows = pg.query(
            "SELECT id, timestamp::text, customer_name, customer_email, items, total_amount, status, signature FROM truthsync_orders ORDER BY id DESC",
            &[]
        ).await;
        if let Ok(rows_list) = rows {
            for row in rows_list {
                let id: i32 = row.get(0);
                let timestamp: String = row.get(1);
                let customer_name: String = row.get(2);
                let customer_email: String = row.get(3);
                let items: String = row.get(4);
                let total_amount: i32 = row.get(5);
                let status: String = row.get(6);
                let signature: String = row.get(7);

                orders.push(serde_json::json!({
                    "id": id,
                    "timestamp": timestamp,
                    "customer_name": customer_name,
                    "customer_email": customer_email,
                    "items": items,
                    "total_amount": total_amount,
                    "status": status,
                    "signature": signature
                }));
            }
        }
    } else {
        // En desarrollo local sin Postgres, retornamos una de prueba
        orders.push(serde_json::json!({
            "id": 1,
            "timestamp": "2026-07-16 00:00:00",
            "customer_name": "María González",
            "customer_email": "maria@ejemplo.com",
            "items": "Hongo Ostra Fresco 500g x1 (Despacho: Prat 123)",
            "total_amount": 4500,
            "status": "Procesando",
            "signature": "sha256:mock_initial_order_signature_12345"
        }));
    }

    axum::Json(orders)
}

// Manejador para crear un nuevo pedido
async fn create_order(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    Json(payload): Json<OrderPayload>,
) -> impl IntoResponse {
    let order_data = format!("{}{}{}", payload.customer_email, payload.items, payload.total_amount);
    let signature = format!("sha256:{}", zmij::sha256(order_data));
    
    println!("TruthSync Order Ledger: Registrando pedido de {} (Firma: {})", payload.customer_name, signature);

    let mut new_id = 1;

    if let Some(ref pg) = state.pg_client {
        let res = pg.query(
            "INSERT INTO truthsync_orders (customer_name, customer_email, items, total_amount, signature) VALUES ($1, $2, $3, $4, $5) RETURNING id",
            &[
                &payload.customer_name,
                &payload.customer_email,
                &payload.items,
                &payload.total_amount,
                &signature,
            ]
        ).await;
        match res {
            Ok(rows) => {
                if !rows.is_empty() {
                    new_id = rows[0].get(0);
                }
            }
            Err(e) => {
                eprintln!("TruthSync Order Error: No se pudo escribir en PostgreSQL: {}", e);
            }
        }
    } else {
        // Generar un ID local mock basado en la hora del sistema para evitar colisiones locales
        new_id = (std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_secs() % 10000) as i32;
    }

    // Broadcast del evento del pedido a todos los dashboards conectados por WS
    let order_msg = serde_json::json!({
        "type": "order",
        "id": new_id,
        "customer_name": payload.customer_name,
        "total_amount": payload.total_amount,
        "signature": signature
    });
    let _ = state.tx.send(order_msg);

    axum::Json(serde_json::json!({
        "status": "success",
        "id": new_id,
        "signature": signature
    }))
}

// Manejador para actualizar el estado de despacho de un pedido
async fn update_order_status(
    axum::extract::State(state): axum::extract::State<Arc<AppState>>,
    Json(payload): Json<OrderStatusPayload>,
) -> impl IntoResponse {
    let order_data = format!("{}{}", payload.order_id, payload.new_status);
    let signature = format!("sha256:{}", zmij::sha256(order_data));
    
    println!("TruthSync Delivery Ledger: Actualizando pedido #{} a {} (Firma: {})", payload.order_id, payload.new_status, signature);

    let mut update_ok = false;

    if let Some(ref pg) = state.pg_client {
        let res = pg.execute(
            "UPDATE truthsync_orders SET status = $1, signature = $2 WHERE id = $3",
            &[&payload.new_status, &signature, &payload.order_id]
        ).await;
        match res {
            Ok(rows) => {
                if rows > 0 {
                    update_ok = true;
                }
            }
            Err(e) => {
                eprintln!("TruthSync Update Error: No se pudo escribir en PostgreSQL: {}", e);
            }
        }
    } else {
        // En desarrollo local sin Postgres, simulamos que siempre tiene éxito
        update_ok = true;
    }

    if update_ok {
        // Broadcast de la actualización a todos por WebSocket
        let update_msg = serde_json::json!({
            "type": "order_status_update",
            "order_id": payload.order_id,
            "new_status": payload.new_status,
            "signature": signature
        });
        let _ = state.tx.send(update_msg);
    }

    axum::Json(serde_json::json!({
        "status": if update_ok { "success" } else { "error" },
        "signature": signature
    }))
}

// Manejador del canal de WebSockets
async fn ws_handler(ws: WebSocketUpgrade, axum::extract::State(state): axum::extract::State<Arc<AppState>>) -> impl IntoResponse {
    ws.on_upgrade(|socket| handle_websocket(socket, state))
}

async fn handle_websocket(mut socket: WebSocket, state: Arc<AppState>) {
    println!("WebSocket: Cliente del Dashboard conectado.");
    
    // Enviar estado actual al conectar
    let current_chamber = {
        let chamber = state.chamber.read().await;
        chamber.clone()
    };
    if let Ok(json) = serde_json::to_string(&current_chamber) {
        let _ = socket.send(Message::Text(json)).await;
    }

    let mut rx = state.tx.subscribe();

    // Bucle duplex para leer comandos del dashboard y enviar telemetría en tiempo real
    loop {
        tokio::select! {
            // Recibir actualizaciones de estado del canal interno
            Ok(msg_val) = rx.recv() => {
                if let Ok(json) = serde_json::to_string(&msg_val) {
                    if socket.send(Message::Text(json)).await.is_err() {
                        break;
                    }
                }
            }
            // Recibir acciones/comandos desde el dashboard web
            Some(result) = socket.recv() => {
                match result {
                    Ok(Message::Text(text)) => {
                        if let Ok(action) = serde_json::from_str::<DashboardAction>(&text) {
                            let mut chamber = state.chamber.write().await;
                            let old_state = chamber.current_state.clone();
                            
                            if action.action == "next_state" {
                                if chamber.current_state == "CONTAMINACION_ALERTA" {
                                    chamber.current_state = "PREPARACION".to_string();
                                    chamber.damper_closed = false;
                                    log_state_transition(&state, &chamber.cell_id, &old_state, "PREPARACION").await;
                                } else {
                                    let order = vec![
                                        "PREPARACION", "INCUBACION", "INDUCCION", "FRUCTIFICACION", "COSECHA", "SANITIZACION"
                                    ];
                                    if let Some(idx) = order.iter().position(|&x| x == chamber.current_state) {
                                        let next_idx = (idx + 1) % order.len();
                                        let next_state = order[next_idx].to_string();
                                        chamber.current_state = next_state.clone();
                                        log_state_transition(&state, &chamber.cell_id, &old_state, &next_state).await;
                                    }
                                }
                            } else if action.action == "trigger_alert" {
                                if chamber.current_state != "CONTAMINACION_ALERTA" {
                                    chamber.current_state = "CONTAMINACION_ALERTA".to_string();
                                    chamber.damper_closed = true;
                                    log_state_transition(&state, &chamber.cell_id, &old_state, "CONTAMINACION_ALERTA").await;
                                }
                            }
                            
                            // Retransmitir estado actualizado
                            let _ = state.tx.send(serde_json::to_value(chamber.clone()).unwrap());
                        }
                    }
                    _ => break,
                }
            }
        }
    }
    println!("WebSocket: Cliente del Dashboard desconectado.");
}

// Escribir en el ledger inmutable de TruthSync
async fn log_state_transition(state: &AppState, cell_id: &str, from: &str, to: &str) {
    let mock_signature = format!("sha256:{}", zmij::sha256(format!("{}{}{}", cell_id, from, to)));
    println!("TruthSync Ledger: Registrando cambio {} -> {} (Firma: {})", from, to, mock_signature);

    if let Some(ref pg) = state.pg_client {
        let res = pg.execute(
            "INSERT INTO truthsync_ledger (cell_id, state_from, state_to, signature) VALUES ($1, $2, $3, $4)",
            &[&cell_id.to_string(), &from.to_string(), &to.to_string(), &mock_signature]
        ).await;
        if let Err(e) = res {
            eprintln!("TruthSync Error: No se pudo escribir en PostgreSQL: {}", e);
        }
    }
}

// Proveer la función sha256 usando un mock simple o una función sha256 real
mod zmij {
    use sha2::{Sha256, Digest};

    pub fn sha256(data: String) -> String {
        let mut hasher = Sha256::new();
        hasher.update(data.as_bytes());
        let result = hasher.finalize();
        format!("{:x}", result)
    }
}
