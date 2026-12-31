//! Administración de usuarios del panel (PIN-130).
//!
//! - Todas las lecturas/escrituras se acotan al `tenant_id` verificado del token.
//! - Solo el rol `admin` (nunca tokens máquina) gestiona usuarios.
//! - Las contraseñas se guardan con bcrypt (coste por defecto 12 en producción)
//!   y jamás se incluyen en respuestas, logs ni mensajes de error.
//! - Correos e invitaciones/restablecimientos se almacenan como hash SHA-256;
//!   el token en claro no se devuelve ni se registra.

use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use axum::{
    extract::{
        rejection::{JsonRejection, QueryRejection},
        Extension, Path, Query, State,
    },
    http::{header, HeaderMap, HeaderValue, StatusCode},
    response::IntoResponse,
    Json,
};
use base64::Engine;
use rand::RngCore;
use serde::{Deserialize, Serialize};
use tokio::sync::{Mutex, RwLock};

use crate::auth::{check_tenant_active, is_valid_tenant_id, AuthContext, AuthError};
use crate::portal::SESSION_COOKIE;
use crate::truthsync::sha256_hex;
use crate::AppState;

const MIN_PASSWORD_CHARS: usize = 12;
const MAX_PASSWORD_BYTES: usize = 72;
const MAX_NAME_CHARS: usize = 120;
const MAX_EMAIL_LEN: usize = 254;
const INVITATION_TTL_SECS: i64 = 7 * 24 * 60 * 60;
const PASSWORD_RESET_TTL_SECS: i64 = 60 * 60;
const SESSION_TTL_SECS: i64 = 12 * 60 * 60;

#[cfg(not(test))]
const BCRYPT_COST: u32 = 12;
#[cfg(test)]
const BCRYPT_COST: u32 = 4;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AdminUserRole {
    Admin,
    Employee,
    Technician,
    Monitoring,
}

impl AdminUserRole {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Admin => "admin",
            Self::Employee => "employee",
            Self::Technician => "technician",
            Self::Monitoring => "monitoring",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "admin" => Some(Self::Admin),
            "employee" => Some(Self::Employee),
            "technician" => Some(Self::Technician),
            "monitoring" => Some(Self::Monitoring),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
pub struct AdminUserDto {
    pub id: String,
    pub email: String,
    pub name: String,
    pub role: AdminUserRole,
    pub active: bool,
    pub created_at: String,
    pub last_login_at: Option<String>,
}

impl AdminUserDto {
    fn from_row(row: &UserRow) -> Self {
        Self {
            id: row.id.to_string(),
            email: row.email.clone(),
            name: row.name.clone(),
            role: row.role,
            active: row.active,
            created_at: row.created_at.clone(),
            last_login_at: row.last_login_at.clone(),
        }
    }
}

#[derive(Clone)]
pub(crate) struct UserRow {
    id: i64,
    tenant_id: String,
    email: String,
    name: String,
    role: AdminUserRole,
    active: bool,
    password_hash: Option<String>,
    created_at: String,
    last_login_at: Option<String>,
}

impl UserRow {
    fn into_auth_context(self) -> AuthContext {
        match self.role {
            AdminUserRole::Admin => AuthContext {
                tenant_id: self.tenant_id,
                user_id: self.id.to_string(),
                email: Some(self.email),
                role: "admin".to_string(),
                profile: "admin".to_string(),
                is_machine: false,
                // `None` distingue una sesión local ya validada de un JWT del portal.
                session_id: None,
            },
            other => AuthContext {
                tenant_id: self.tenant_id,
                user_id: self.id.to_string(),
                email: Some(self.email),
                role: "client".to_string(),
                profile: other.as_str().to_string(),
                is_machine: false,
                session_id: None,
            },
        }
    }
}

#[derive(Default)]
struct MemoryStore {
    users: Vec<UserRow>,
    tokens: Vec<MemoryToken>,
    next_token_id: i64,
    sessions: Vec<MemorySession>,
}

#[allow(dead_code)]
struct MemoryToken {
    tenant_id: String,
    user_id: i64,
    purpose: &'static str,
    token_hash: String,
    expires_at: i64,
    used: bool,
}

struct MemorySession {
    tenant_id: String,
    user_id: i64,
    token_hash: String,
    expires_at: i64,
    revoked: bool,
}

pub struct AdminUsersStore {
    allow_memory: bool,
    /// Conexión dedicada para transacciones coherentes de administración de usuarios.
    pg: Mutex<Option<tokio_postgres::Client>>,
    memory: RwLock<MemoryStore>,
}

pub(crate) enum UpdateOutcome {
    Updated(AdminUserDto),
    NotFound,
    LastAdmin,
}

impl AdminUsersStore {
    pub fn new(allow_memory: bool) -> Self {
        Self {
            allow_memory,
            pg: Mutex::new(None),
            memory: RwLock::new(MemoryStore {
                next_token_id: 1,
                ..MemoryStore::default()
            }),
        }
    }

    pub fn with_pg(allow_memory: bool, client: tokio_postgres::Client) -> Self {
        Self {
            allow_memory,
            pg: Mutex::new(Some(client)),
            memory: RwLock::new(MemoryStore {
                next_token_id: 1,
                ..MemoryStore::default()
            }),
        }
    }

    /// Permite al supervisor de PostgreSQL adjuntar o retirar la conexión
    /// dedicada cuando la base aparece o se cae en tiempo de ejecución.
    pub(crate) async fn set_pg_client(&self, client: Option<tokio_postgres::Client>) {
        *self.pg.lock().await = client;
    }

    fn unavailable() -> AuthError {
        AuthError::unavailable(
            "users_store_unavailable",
            "El almacén de usuarios no está configurado.",
        )
    }

    fn db_error(error: tokio_postgres::Error) -> AuthError {
        if error.code() == Some(&tokio_postgres::error::SqlState::UNDEFINED_TABLE) {
            return AuthError::unavailable(
                "users_schema_missing",
                "Falta aplicar la migración de usuarios del panel.",
            );
        }
        eprintln!("AdminUsers: error de almacenamiento: {}", error);
        AuthError::internal(
            "users_store_error",
            "No se pudieron guardar los datos de usuarios.",
        )
    }

    async fn load_rows(&self, tenant_id: &str) -> Result<Vec<UserRow>, AuthError> {
        let pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_ref() {
            let rows = client
                .query(
                    "SELECT id, tenant_id, email, name, role, active, password_hash,
                            created_at::text, last_login_at::text
                     FROM admin_users WHERE tenant_id = $1 ORDER BY id ASC",
                    &[&tenant_id],
                )
                .await
                .map_err(Self::db_error)?;
            return rows.iter().map(row_to_user).collect();
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let guard = self.memory.read().await;
        Ok(guard
            .users
            .iter()
            .filter(|u| u.tenant_id == tenant_id)
            .cloned()
            .collect())
    }

    async fn find_user(&self, tenant_id: &str, id: i64) -> Result<Option<UserRow>, AuthError> {
        let pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_ref() {
            let row = client
                .query_opt(
                    "SELECT id, tenant_id, email, name, role, active, password_hash,
                            created_at::text, last_login_at::text
                     FROM admin_users WHERE id = $1 AND tenant_id = $2",
                    &[&id, &tenant_id],
                )
                .await
                .map_err(Self::db_error)?;
            return row.as_ref().map(row_to_user).transpose();
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let guard = self.memory.read().await;
        Ok(guard
            .users
            .iter()
            .find(|u| u.id == id && u.tenant_id == tenant_id)
            .cloned())
    }

    pub async fn list_users(
        &self,
        tenant_id: &str,
        search: Option<&str>,
        role: Option<AdminUserRole>,
        status: Option<&str>,
    ) -> Result<(Vec<AdminUserDto>, usize), AuthError> {
        let rows = self.load_rows(tenant_id).await?;
        let needle = search.map(str::to_lowercase);
        let users: Vec<AdminUserDto> = rows
            .iter()
            .filter(|row| {
                if let Some(role) = role {
                    if row.role != role {
                        return false;
                    }
                }
                match status {
                    Some("active") if !row.active => return false,
                    Some("inactive") if row.active => return false,
                    _ => {}
                }
                if let Some(needle) = &needle {
                    let haystack = format!("{} {}", row.name, row.email).to_lowercase();
                    if !haystack.contains(needle) {
                        return false;
                    }
                }
                true
            })
            .map(AdminUserDto::from_row)
            .collect();
        let total = users.len();
        Ok((users, total))
    }

    pub async fn create_user(
        &self,
        tenant_id: &str,
        email: &str,
        name: &str,
        role: AdminUserRole,
        password_hash: Option<&str>,
        invitation_token_hash: Option<&str>,
    ) -> Result<AdminUserDto, AuthError> {
        let pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_ref() {
            let purpose = "invitation";
            let result = client
                .query_opt(
                    "WITH new_user AS (
                        INSERT INTO admin_users (tenant_id, email, name, role, active, password_hash)
                        VALUES ($1, $2, $3, $4, TRUE, $5)
                        RETURNING id, tenant_id, email, name, role, active, password_hash,
                                  created_at::text, last_login_at::text
                     ), token AS (
                        INSERT INTO admin_user_tokens (tenant_id, user_id, purpose, token_hash, expires_at)
                        SELECT $1, id, $6, $7, NOW() + ($8::bigint * INTERVAL '1 second')
                        FROM new_user
                        WHERE $7::text IS NOT NULL
                     )
                     SELECT * FROM new_user",
                    &[
                        &tenant_id,
                        &email,
                        &name,
                        &role.as_str(),
                        &password_hash,
                        &purpose,
                        &invitation_token_hash,
                        &INVITATION_TTL_SECS,
                    ],
                )
                .await;
            return match result {
                Ok(Some(row)) => Ok(AdminUserDto::from_row(&row_to_user(&row)?)),
                Ok(None) => Err(AuthError::internal(
                    "users_store_error",
                    "No se pudo crear el usuario.",
                )),
                Err(error)
                    if error.code() == Some(&tokio_postgres::error::SqlState::UNIQUE_VIOLATION) =>
                {
                    Err(duplicate_email())
                }
                Err(error) => Err(Self::db_error(error)),
            };
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let mut guard = self.memory.write().await;
        if guard
            .users
            .iter()
            .any(|u| u.tenant_id == tenant_id && u.email.eq_ignore_ascii_case(email))
        {
            return Err(duplicate_email());
        }
        let id = guard.users.iter().map(|u| u.id).max().unwrap_or(0) + 1;
        let now = current_utc_timestamp();
        let row = UserRow {
            id,
            tenant_id: tenant_id.to_string(),
            email: email.to_string(),
            name: name.to_string(),
            role,
            active: true,
            password_hash: password_hash.map(str::to_string),
            created_at: now,
            last_login_at: None,
        };
        guard.users.push(row.clone());
        if let Some(token_hash) = invitation_token_hash {
            let token_id = guard.next_token_id;
            guard.next_token_id += 1;
            guard.tokens.push(MemoryToken {
                tenant_id: tenant_id.to_string(),
                user_id: id,
                purpose: "invitation",
                token_hash: token_hash.to_string(),
                expires_at: unix_now() + INVITATION_TTL_SECS,
                used: false,
            });
            let _ = token_id;
        }
        Ok(AdminUserDto::from_row(&row))
    }

    pub async fn update_user(
        &self,
        tenant_id: &str,
        id: i64,
        role: Option<AdminUserRole>,
        active: Option<bool>,
    ) -> Result<UpdateOutcome, AuthError> {
        let mut pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_mut() {
            let tx = client.transaction().await.map_err(Self::db_error)?;
            // Orden estable de bloqueo: primero admins activos del tenant (por id),
            // luego la fila objetivo. Evita deadlocks entre PATCH concurrentes.
            let active_admins = tx
                .query(
                    "SELECT id FROM admin_users
                     WHERE tenant_id = $1 AND role = 'admin' AND active = TRUE
                     ORDER BY id FOR UPDATE",
                    &[&tenant_id],
                )
                .await
                .map_err(Self::db_error)?;
            let target_row = tx
                .query_opt(
                    "SELECT id, tenant_id, email, name, role, active, password_hash,
                            created_at::text, last_login_at::text
                     FROM admin_users
                     WHERE id = $1 AND tenant_id = $2
                     FOR UPDATE",
                    &[&id, &tenant_id],
                )
                .await
                .map_err(Self::db_error)?;
            let Some(target_row) = target_row else {
                let _ = tx.rollback().await;
                return Ok(UpdateOutcome::NotFound);
            };
            let _ = row_to_user(&target_row)?;
            let role_arg = role.map(AdminUserRole::as_str);
            let active_admins_count = active_admins.len() as i64;
            // Los campos omitidos se conservan con COALESCE sobre la fila bloqueada;
            // nunca se reescriben con valores de una lectura previa.
            let updated_row = tx
                .query_opt(
                    "UPDATE admin_users
                     SET role = COALESCE($3::text, role),
                         active = COALESCE($4::boolean, active),
                         updated_at = NOW()
                     WHERE id = $1 AND tenant_id = $2
                       AND (
                         NOT (role = 'admin' AND active = TRUE)
                         OR (COALESCE($3::text, role) = 'admin' AND COALESCE($4::boolean, active) = TRUE)
                         OR $5::bigint > 1
                       )
                     RETURNING id, tenant_id, email, name, role, active, password_hash,
                               created_at::text, last_login_at::text",
                    &[&id, &tenant_id, &role_arg, &active, &active_admins_count],
                )
                .await
                .map_err(Self::db_error)?;
            let Some(updated_row) = updated_row else {
                let _ = tx.rollback().await;
                return Ok(UpdateOutcome::LastAdmin);
            };
            let updated = row_to_user(&updated_row)?;
            if !updated.active {
                tx.execute(
                    "UPDATE admin_user_sessions SET revoked_at = NOW()
                     WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL",
                    &[&tenant_id, &id],
                )
                .await
                .map_err(Self::db_error)?;
            }
            tx.commit().await.map_err(Self::db_error)?;
            return Ok(UpdateOutcome::Updated(AdminUserDto::from_row(&updated)));
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let mut guard = self.memory.write().await;
        let active_admins = guard
            .users
            .iter()
            .filter(|u| u.tenant_id == tenant_id && u.role == AdminUserRole::Admin && u.active)
            .count();
        let Some(target) = guard
            .users
            .iter_mut()
            .find(|u| u.id == id && u.tenant_id == tenant_id)
        else {
            return Ok(UpdateOutcome::NotFound);
        };
        let new_role = role.unwrap_or(target.role);
        let new_active = active.unwrap_or(target.active);
        if target.role == AdminUserRole::Admin
            && target.active
            && (new_role != AdminUserRole::Admin || !new_active)
            && active_admins <= 1
        {
            return Ok(UpdateOutcome::LastAdmin);
        }
        target.role = new_role;
        target.active = new_active;
        let updated = AdminUserDto::from_row(&target.clone());
        if !new_active {
            for session in guard.sessions.iter_mut() {
                if session.tenant_id == tenant_id && session.user_id == id {
                    session.revoked = true;
                }
            }
        }
        Ok(UpdateOutcome::Updated(updated))
    }

    pub async fn find_user_dto_by_email(
        &self,
        tenant_id: &str,
        email: &str,
    ) -> Result<Option<AdminUserDto>, AuthError> {
        Ok(self
            .find_user_by_email(tenant_id, email)
            .await?
            .map(|row| AdminUserDto::from_row(&row)))
    }

    /// Crea el primer administrador de forma idempotente: si el correo ya existe
    /// en el tenant no modifica rol, estado ni hash de contraseña.
    pub async fn ensure_admin(
        &self,
        tenant_id: &str,
        email: &str,
        name: &str,
        password_hash: &str,
    ) -> Result<(AdminUserDto, bool), AuthError> {
        let pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_ref() {
            let inserted = client
                .query_opt(
                    "INSERT INTO admin_users (tenant_id, email, name, role, active, password_hash)
                     VALUES ($1, $2, $3, 'admin', TRUE, $4)
                     ON CONFLICT DO NOTHING
                     RETURNING id, tenant_id, email, name, role, active, password_hash,
                               created_at::text, last_login_at::text",
                    &[&tenant_id, &email, &name, &password_hash],
                )
                .await
                .map_err(Self::db_error)?;
            if let Some(row) = inserted {
                return Ok((AdminUserDto::from_row(&row_to_user(&row)?), true));
            }
            let existing = client
                .query_opt(
                    "SELECT id, tenant_id, email, name, role, active, password_hash,
                            created_at::text, last_login_at::text
                     FROM admin_users
                     WHERE tenant_id = $1 AND lower(email) = lower($2)
                     LIMIT 1",
                    &[&tenant_id, &email],
                )
                .await
                .map_err(Self::db_error)?;
            return match existing {
                Some(row) => Ok((AdminUserDto::from_row(&row_to_user(&row)?), false)),
                None => Err(AuthError::internal(
                    "users_store_error",
                    "No se pudo verificar el administrador existente.",
                )),
            };
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let mut guard = self.memory.write().await;
        if let Some(existing) = guard
            .users
            .iter()
            .find(|u| u.tenant_id == tenant_id && u.email.eq_ignore_ascii_case(email))
        {
            return Ok((AdminUserDto::from_row(existing), false));
        }
        let id = guard.users.iter().map(|u| u.id).max().unwrap_or(0) + 1;
        let row = UserRow {
            id,
            tenant_id: tenant_id.to_string(),
            email: email.to_string(),
            name: name.to_string(),
            role: AdminUserRole::Admin,
            active: true,
            password_hash: Some(password_hash.to_string()),
            created_at: current_utc_timestamp(),
            last_login_at: None,
        };
        guard.users.push(row.clone());
        Ok((AdminUserDto::from_row(&row), true))
    }

    pub async fn set_password(
        &self,
        tenant_id: &str,
        id: i64,
        password_hash: &str,
    ) -> Result<bool, AuthError> {
        let mut pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_mut() {
            let tx = client.transaction().await.map_err(Self::db_error)?;
            // Bloquea la misma fila objetivo que record_login/update_user para
            // serializar el cambio de credencial con la emisión de sesiones.
            let locked = tx
                .query_opt(
                    "SELECT id FROM admin_users
                     WHERE id = $1 AND tenant_id = $2
                     FOR UPDATE",
                    &[&id, &tenant_id],
                )
                .await
                .map_err(Self::db_error)?;
            if locked.is_none() {
                let _ = tx.rollback().await;
                return Ok(false);
            }
            tx.execute(
                "UPDATE admin_users SET password_hash = $3, updated_at = NOW()
                 WHERE id = $1 AND tenant_id = $2",
                &[&id, &tenant_id, &password_hash],
            )
            .await
            .map_err(Self::db_error)?;
            // Sentencias separadas dentro de la transacción: en READ COMMITTED
            // cada una ve sesiones confirmadas mientras esperábamos el lock.
            tx.execute(
                "UPDATE admin_user_sessions SET revoked_at = NOW()
                 WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL",
                &[&tenant_id, &id],
            )
            .await
            .map_err(Self::db_error)?;
            tx.execute(
                "UPDATE admin_user_tokens SET used_at = NOW()
                 WHERE tenant_id = $1 AND user_id = $2
                   AND purpose = 'password_reset' AND used_at IS NULL",
                &[&tenant_id, &id],
            )
            .await
            .map_err(Self::db_error)?;
            tx.commit().await.map_err(Self::db_error)?;
            return Ok(true);
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let mut guard = self.memory.write().await;
        let Some(target) = guard
            .users
            .iter_mut()
            .find(|u| u.id == id && u.tenant_id == tenant_id)
        else {
            return Ok(false);
        };
        target.password_hash = Some(password_hash.to_string());
        for session in guard.sessions.iter_mut() {
            if session.tenant_id == tenant_id && session.user_id == id {
                session.revoked = true;
            }
        }
        for token in guard.tokens.iter_mut() {
            if token.tenant_id == tenant_id
                && token.user_id == id
                && token.purpose == "password_reset"
            {
                token.used = true;
            }
        }
        Ok(true)
    }

    pub async fn issue_password_reset_token(
        &self,
        tenant_id: &str,
        id: i64,
        token_hash: &str,
    ) -> Result<bool, AuthError> {
        let pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_ref() {
            let result = client
                .execute(
                    "INSERT INTO admin_user_tokens (tenant_id, user_id, purpose, token_hash, expires_at)
                     SELECT $1, id, 'password_reset', $3, NOW() + ($4::bigint * INTERVAL '1 second')
                     FROM admin_users WHERE id = $2 AND tenant_id = $1",
                    &[&tenant_id, &id, &token_hash, &PASSWORD_RESET_TTL_SECS],
                )
                .await
                .map_err(Self::db_error)?;
            return Ok(result > 0);
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let mut guard = self.memory.write().await;
        if !guard
            .users
            .iter()
            .any(|u| u.id == id && u.tenant_id == tenant_id)
        {
            return Ok(false);
        }
        let token_id = guard.next_token_id;
        guard.next_token_id += 1;
        let _ = token_id;
        guard.tokens.push(MemoryToken {
            tenant_id: tenant_id.to_string(),
            user_id: id,
            purpose: "password_reset",
            token_hash: token_hash.to_string(),
            expires_at: unix_now() + PASSWORD_RESET_TTL_SECS,
            used: false,
        });
        Ok(true)
    }

    pub async fn find_user_by_email(
        &self,
        tenant_id: &str,
        email: &str,
    ) -> Result<Option<UserRow>, AuthError> {
        let pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_ref() {
            let row = client
                .query_opt(
                    "SELECT id, tenant_id, email, name, role, active, password_hash,
                            created_at::text, last_login_at::text
                     FROM admin_users
                     WHERE tenant_id = $1 AND lower(email) = lower($2)
                     LIMIT 1",
                    &[&tenant_id, &email],
                )
                .await
                .map_err(Self::db_error)?;
            return row.as_ref().map(row_to_user).transpose();
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let guard = self.memory.read().await;
        Ok(guard
            .users
            .iter()
            .find(|u| u.tenant_id == tenant_id && u.email.eq_ignore_ascii_case(email))
            .cloned())
    }

    pub async fn record_login(
        &self,
        tenant_id: &str,
        id: i64,
        session_token_hash: &str,
        verified_password_hash: &str,
    ) -> Result<Option<UserRow>, AuthError> {
        let mut pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_mut() {
            let tx = client.transaction().await.map_err(Self::db_error)?;
            // Mismo orden de bloqueo que set_password: fila objetivo primero.
            let locked = tx
                .query_opt(
                    "SELECT active, password_hash FROM admin_users
                     WHERE id = $1 AND tenant_id = $2
                     FOR UPDATE",
                    &[&id, &tenant_id],
                )
                .await
                .map_err(Self::db_error)?;
            let Some(locked) = locked else {
                let _ = tx.rollback().await;
                return Ok(None);
            };
            let active: bool = locked.get(0);
            let password_hash: Option<String> = locked.get(1);
            if !active || password_hash.as_deref() != Some(verified_password_hash) {
                let _ = tx.rollback().await;
                return Ok(None);
            }
            let row = tx
                .query_one(
                    "UPDATE admin_users SET last_login_at = NOW(), updated_at = NOW()
                     WHERE id = $1 AND tenant_id = $2
                     RETURNING id, tenant_id, email, name, role, active, password_hash,
                               created_at::text, last_login_at::text",
                    &[&id, &tenant_id],
                )
                .await
                .map_err(Self::db_error)?;
            let user = row_to_user(&row)?;
            tx.execute(
                "INSERT INTO admin_user_sessions (token_hash, user_id, tenant_id, expires_at)
                 VALUES ($1, $2, $3, NOW() + ($4::bigint * INTERVAL '1 second'))",
                &[&session_token_hash, &id, &tenant_id, &SESSION_TTL_SECS],
            )
            .await
            .map_err(Self::db_error)?;
            tx.commit().await.map_err(Self::db_error)?;
            return Ok(Some(user));
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let mut guard = self.memory.write().await;
        let Some(target) = guard.users.iter_mut().find(|u| {
            u.id == id
                && u.tenant_id == tenant_id
                && u.active
                && u.password_hash.as_deref() == Some(verified_password_hash)
        }) else {
            return Ok(None);
        };
        target.last_login_at = Some(current_utc_timestamp());
        let updated = target.clone();
        guard.sessions.push(MemorySession {
            tenant_id: tenant_id.to_string(),
            user_id: id,
            token_hash: session_token_hash.to_string(),
            expires_at: unix_now() + SESSION_TTL_SECS,
            revoked: false,
        });
        Ok(Some(updated))
    }

    pub async fn authenticate_session(&self, token: &str) -> Result<Option<UserRow>, AuthError> {
        let token_hash = sha256_hex(token);
        let pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_ref() {
            let row = client
                .query_opt(
                    "SELECT u.id, u.tenant_id, u.email, u.name, u.role, u.active, u.password_hash,
                            u.created_at::text, u.last_login_at::text
                     FROM admin_user_sessions s
                     JOIN admin_users u ON u.id = s.user_id AND u.tenant_id = s.tenant_id
                     WHERE s.token_hash = $1 AND s.revoked_at IS NULL
                       AND s.expires_at > NOW() AND u.active = TRUE
                     LIMIT 1",
                    &[&token_hash],
                )
                .await
                .map_err(Self::db_error)?;
            return row.as_ref().map(row_to_user).transpose();
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Ok(None);
        }
        let guard = self.memory.read().await;
        let now = unix_now();
        let Some(session) = guard
            .sessions
            .iter()
            .find(|s| s.token_hash == token_hash && !s.revoked && s.expires_at > now)
        else {
            return Ok(None);
        };
        Ok(guard
            .users
            .iter()
            .find(|u| u.id == session.user_id && u.tenant_id == session.tenant_id && u.active)
            .cloned())
    }

    pub async fn revoke_session(&self, token: &str) -> Result<(), AuthError> {
        let token_hash = sha256_hex(token);
        let pg_guard = self.pg.lock().await;
        if let Some(client) = pg_guard.as_ref() {
            client
                .execute(
                    "UPDATE admin_user_sessions SET revoked_at = NOW()
                     WHERE token_hash = $1 AND revoked_at IS NULL",
                    &[&token_hash],
                )
                .await
                .map_err(Self::db_error)?;
            return Ok(());
        }
        drop(pg_guard);
        if !self.allow_memory {
            return Err(Self::unavailable());
        }
        let mut guard = self.memory.write().await;
        for session in guard.sessions.iter_mut() {
            if session.token_hash == token_hash {
                session.revoked = true;
            }
        }
        Ok(())
    }
}

fn duplicate_email() -> AuthError {
    AuthError::conflict(
        "email_conflict",
        "Ya existe un usuario con ese correo electrónico.",
    )
}

fn unix_now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0)
}

fn current_utc_timestamp() -> String {
    crate::current_utc_timestamp()
}

fn row_to_user(row: &tokio_postgres::Row) -> Result<UserRow, AuthError> {
    let role_str: String = row.get(4);
    let role = AdminUserRole::parse(&role_str)
        .filter(|r| r.as_str() == role_str)
        .ok_or_else(|| {
            AuthError::internal(
                "users_store_error",
                "Rol de usuario inválido en almacenamiento.",
            )
        })?;
    Ok(UserRow {
        id: row.get(0),
        tenant_id: row.get(1),
        email: row.get(2),
        name: row.get(3),
        role,
        active: row.get(5),
        password_hash: row.get(6),
        created_at: row.get(7),
        last_login_at: row.get(8),
    })
}

fn require_admin(auth: &AuthContext) -> Result<(), AuthError> {
    if !auth.is_admin() {
        return Err(AuthError::forbidden(
            "forbidden_role",
            "Solo administración puede gestionar usuarios.",
        ));
    }
    Ok(())
}

fn invalid_payload() -> AuthError {
    AuthError::bad_request("invalid_payload", "Cuerpo de la solicitud inválido.")
}

fn invalid_query() -> AuthError {
    AuthError::bad_request("invalid_query", "Parámetros de consulta inválidos.")
}

fn user_not_found() -> AuthError {
    AuthError::not_found("user_not_found", "Usuario no encontrado.")
}

fn parse_user_id(raw: &str) -> Result<i64, AuthError> {
    let id = raw.trim().parse::<i64>().map_err(|_| user_not_found())?;
    if id <= 0 {
        return Err(user_not_found());
    }
    Ok(id)
}

pub(crate) fn normalize_name(raw: &str) -> Result<String, AuthError> {
    let name = raw.trim();
    if name.is_empty() {
        return Err(AuthError::bad_request(
            "invalid_name",
            "Ingresa el nombre del usuario.",
        ));
    }
    if name.chars().count() > MAX_NAME_CHARS || name.chars().any(char::is_control) {
        return Err(AuthError::bad_request(
            "invalid_name",
            "Nombre de usuario inválido.",
        ));
    }
    Ok(name.to_string())
}

pub(crate) fn normalize_email(raw: &str) -> Result<String, AuthError> {
    let email = raw.trim().to_ascii_lowercase();
    if email.is_empty() || email.len() > MAX_EMAIL_LEN {
        return Err(AuthError::bad_request(
            "invalid_email",
            "Ingresa un correo electrónico válido.",
        ));
    }
    if email.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(AuthError::bad_request(
            "invalid_email",
            "Ingresa un correo electrónico válido.",
        ));
    }
    let Some((local, domain)) = email.rsplit_once('@') else {
        return Err(AuthError::bad_request(
            "invalid_email",
            "Ingresa un correo electrónico válido.",
        ));
    };
    let valid_local = !local.is_empty()
        && local.len() <= 64
        && !local.contains('@')
        && !local.starts_with('.')
        && !local.ends_with('.')
        && !local.contains("..")
        && local
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '%' | '+' | '-'));
    let valid_domain = !domain.is_empty()
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !domain.contains("..")
        && domain.split('.').all(|label| {
            !label.is_empty()
                && !label.starts_with('-')
                && !label.ends_with('-')
                && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
        });
    if !valid_local || !valid_domain {
        return Err(AuthError::bad_request(
            "invalid_email",
            "Ingresa un correo electrónico válido.",
        ));
    }
    Ok(email)
}

pub(crate) fn validate_password(password: &str) -> Result<(), AuthError> {
    if password.chars().count() < MIN_PASSWORD_CHARS {
        return Err(AuthError::bad_request(
            "weak_password",
            "La contraseña debe tener al menos 12 caracteres.",
        ));
    }
    if password.len() > MAX_PASSWORD_BYTES {
        return Err(AuthError::bad_request(
            "password_too_long",
            "La contraseña no puede superar 72 bytes.",
        ));
    }
    Ok(())
}

pub(crate) async fn hash_password(password: String) -> Result<String, AuthError> {
    tokio::task::spawn_blocking(move || bcrypt::hash(password, BCRYPT_COST))
        .await
        .map_err(|_| AuthError::internal("hash_failed", "No se pudo proteger la contraseña."))?
        .map_err(|_| AuthError::internal("hash_failed", "No se pudo proteger la contraseña."))
}

async fn verify_password(password: String, hash: String) -> bool {
    tokio::task::spawn_blocking(move || bcrypt::verify(password, &hash).unwrap_or(false))
        .await
        .unwrap_or(false)
}

fn dummy_password_hash() -> String {
    static HASH: OnceLock<String> = OnceLock::new();
    HASH.get_or_init(|| {
        bcrypt::hash("micelia-dummy-password-not-a-secret", BCRYPT_COST)
            .unwrap_or_else(|_| "invalid-dummy-hash".to_string())
    })
    .clone()
}

fn generate_token() -> String {
    let mut bytes = [0u8; 32];
    rand::thread_rng().fill_bytes(&mut bytes);
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

fn parse_json<T>(payload: Result<Json<T>, JsonRejection>) -> Result<T, AuthError> {
    payload
        .map(|Json(value)| value)
        .map_err(|_| invalid_payload())
}

#[derive(Debug, Deserialize, Default)]
pub struct ListUsersQuery {
    search: Option<String>,
    role: Option<String>,
    status: Option<String>,
}

pub async fn list_users(
    State(state): State<std::sync::Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
    query: Result<Query<ListUsersQuery>, QueryRejection>,
) -> Result<Json<serde_json::Value>, AuthError> {
    require_admin(&auth)?;
    let Query(query) = query.map_err(|_| invalid_query())?;
    let search = match query
        .search
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(search) if search.chars().count() > 120 => {
            return Err(AuthError::bad_request(
                "invalid_search",
                "El término de búsqueda es demasiado largo.",
            ));
        }
        Some(search) => Some(search.to_string()),
        None => None,
    };
    let role = match query
        .role
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some(raw) => Some(
            AdminUserRole::parse(raw)
                .ok_or_else(|| AuthError::bad_request("invalid_role", "Rol de filtro inválido."))?,
        ),
        None => None,
    };
    let status = match query
        .status
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        Some("active") => Some("active"),
        Some("inactive") => Some("inactive"),
        Some(_) => {
            return Err(AuthError::bad_request(
                "invalid_status",
                "Estado de filtro inválido.",
            ));
        }
        None => None,
    };
    let (users, total) = state
        .admin_users
        .list_users(&auth.tenant_id, search.as_deref(), role, status)
        .await?;
    Ok(Json(serde_json::json!({ "users": users, "total": total })))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct CreateUserRequest {
    name: String,
    email: String,
    role: AdminUserRole,
    send_invitation: bool,
    password: Option<String>,
}

pub async fn create_user(
    State(state): State<std::sync::Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
    payload: Result<Json<CreateUserRequest>, JsonRejection>,
) -> Result<impl IntoResponse, AuthError> {
    require_admin(&auth)?;
    let payload = parse_json(payload)?;
    let name = normalize_name(&payload.name)?;
    let email = normalize_email(&payload.email)?;

    let (password_hash, invitation_token_hash) = if payload.send_invitation {
        if payload.password.is_some() {
            return Err(AuthError::bad_request(
                "password_not_allowed",
                "No envíes contraseña cuando la invitación está activa.",
            ));
        }
        (None, Some(sha256_hex(&generate_token())))
    } else {
        let password = payload.password.as_deref().ok_or_else(|| {
            AuthError::bad_request(
                "password_required",
                "La contraseña temporal es obligatoria.",
            )
        })?;
        validate_password(password)?;
        let hash = hash_password(password.to_string()).await?;
        (Some(hash), None)
    };

    let user = state
        .admin_users
        .create_user(
            &auth.tenant_id,
            &email,
            &name,
            payload.role,
            password_hash.as_deref(),
            invitation_token_hash.as_deref(),
        )
        .await?;

    Ok((
        StatusCode::CREATED,
        Json(serde_json::json!({
            "user": user,
            // No hay transporte de correo: nunca afirmar que la invitación fue enviada.
            "invitation_sent": false,
        })),
    ))
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct UpdateUserRequest {
    role: Option<AdminUserRole>,
    active: Option<bool>,
}

pub async fn update_user(
    State(state): State<std::sync::Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
    Path(raw_id): Path<String>,
    payload: Result<Json<UpdateUserRequest>, JsonRejection>,
) -> Result<Json<serde_json::Value>, AuthError> {
    require_admin(&auth)?;
    let id = parse_user_id(&raw_id)?;
    let payload = parse_json(payload)?;
    if payload.role.is_none() && payload.active.is_none() {
        return Err(AuthError::bad_request(
            "no_changes",
            "No hay cambios para guardar.",
        ));
    }
    match state
        .admin_users
        .update_user(&auth.tenant_id, id, payload.role, payload.active)
        .await?
    {
        UpdateOutcome::Updated(user) => Ok(Json(serde_json::json!({ "user": user }))),
        UpdateOutcome::NotFound => Err(user_not_found()),
        UpdateOutcome::LastAdmin => Err(AuthError::conflict(
            "last_admin",
            "No se puede desactivar ni degradar al último administrador activo.",
        )),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ResetPasswordRequest {
    mode: String,
    temporary_password: Option<String>,
}

pub async fn reset_password(
    State(state): State<std::sync::Arc<AppState>>,
    Extension(auth): Extension<AuthContext>,
    Path(raw_id): Path<String>,
    payload: Result<Json<ResetPasswordRequest>, JsonRejection>,
) -> Result<Json<serde_json::Value>, AuthError> {
    require_admin(&auth)?;
    let id = parse_user_id(&raw_id)?;
    let payload = parse_json(payload)?;
    let mode = payload.mode.trim().to_ascii_lowercase();
    match mode.as_str() {
        "email" => {
            if payload.temporary_password.is_some() {
                return Err(AuthError::bad_request(
                    "invalid_payload",
                    "No envíes contraseña temporal en modo email.",
                ));
            }
            if state
                .admin_users
                .find_user(&auth.tenant_id, id)
                .await?
                .is_none()
            {
                return Err(user_not_found());
            }
            let token_hash = sha256_hex(&generate_token());
            if !state
                .admin_users
                .issue_password_reset_token(&auth.tenant_id, id, &token_hash)
                .await?
            {
                return Err(user_not_found());
            }
            Ok(Json(serde_json::json!({
                "user_id": id.to_string(),
                "mode": "email",
                "status": "pending_delivery",
            })))
        }
        "temporary" => {
            let password = payload.temporary_password.as_deref().ok_or_else(|| {
                AuthError::bad_request(
                    "password_required",
                    "La contraseña temporal es obligatoria.",
                )
            })?;
            validate_password(password)?;
            let hash = hash_password(password.to_string()).await?;
            if !state
                .admin_users
                .set_password(&auth.tenant_id, id, &hash)
                .await?
            {
                return Err(user_not_found());
            }
            Ok(Json(serde_json::json!({
                "user_id": id.to_string(),
                "mode": "temporary",
                "status": "updated",
            })))
        }
        _ => Err(AuthError::bad_request(
            "invalid_mode",
            "Modo de restablecimiento inválido.",
        )),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct LoginRequest {
    email: String,
    password: String,
}

fn invalid_credentials() -> AuthError {
    AuthError::unauthorized("invalid_credentials", "Correo o contraseña incorrectos.")
}

pub async fn login(
    State(state): State<std::sync::Arc<AppState>>,
    headers: HeaderMap,
    payload: Result<Json<LoginRequest>, JsonRejection>,
) -> Result<impl IntoResponse, AuthError> {
    let payload = parse_json(payload)?;
    let email = normalize_email(&payload.email).map_err(|_| invalid_credentials())?;
    if payload.password.is_empty() || payload.password.len() > 1024 {
        verify_password(payload.password, dummy_password_hash()).await;
        return Err(invalid_credentials());
    }

    let tenant_id = match headers.get("x-tenant-id") {
        Some(value) => {
            let raw = value.to_str().map_err(|_| invalid_credentials())?.trim();
            if !is_valid_tenant_id(raw) {
                return Err(AuthError::bad_request(
                    "invalid_tenant",
                    "Identificador de organización inválido.",
                ));
            }
            raw.to_string()
        }
        None => state.default_tenant_id.clone(),
    };
    let pg = state.pg_client().await;
    check_tenant_active(pg.as_deref(), &tenant_id).await?;

    let Some(user) = state
        .admin_users
        .find_user_by_email(&tenant_id, &email)
        .await?
    else {
        verify_password(payload.password, dummy_password_hash()).await;
        return Err(invalid_credentials());
    };

    let verified_hash = match user.password_hash.as_deref().filter(|h| !h.is_empty()) {
        Some(hash) => {
            let ok = verify_password(payload.password, hash.to_string()).await;
            if !ok {
                return Err(invalid_credentials());
            }
            hash.to_string()
        }
        None => {
            verify_password(payload.password, dummy_password_hash()).await;
            return Err(invalid_credentials());
        }
    };
    if !user.active {
        return Err(invalid_credentials());
    }

    let token = generate_token();
    let token_hash = sha256_hex(&token);
    let Some(updated) = state
        .admin_users
        .record_login(&tenant_id, user.id, &token_hash, &verified_hash)
        .await?
    else {
        return Err(invalid_credentials());
    };

    let cookie = format!(
        "{SESSION_COOKIE}={token}; Max-Age={SESSION_TTL_SECS}; Path=/; HttpOnly; Secure; SameSite=Lax"
    );
    let cookie_value = HeaderValue::from_str(&cookie)
        .map_err(|_| AuthError::internal("session_error", "No se pudo iniciar la sesión."))?;
    let mut response_headers = HeaderMap::new();
    response_headers.insert(header::SET_COOKIE, cookie_value);
    Ok((
        response_headers,
        Json(serde_json::json!({
            "status": "ok",
            "user": AdminUserDto::from_row(&updated),
        })),
    ))
}

pub async fn authenticate_local_session(
    state: &AppState,
    headers: &HeaderMap,
    uri: &axum::http::Uri,
    allow_query: bool,
) -> Result<Option<AuthContext>, AuthError> {
    let Some(token) = crate::auth::extract_opaque_session_token(headers) else {
        return Ok(None);
    };
    let requested_tenant = crate::auth::extract_requested_tenant(headers, uri, allow_query);
    if let Some(ref req) = requested_tenant {
        if !is_valid_tenant_id(req) {
            return Err(AuthError::bad_request(
                "invalid_tenant",
                "Identificador de organización inválido.",
            ));
        }
    }
    let Some(user) = state.admin_users.authenticate_session(&token).await? else {
        return Ok(None);
    };
    if let Some(req) = requested_tenant {
        if req != user.tenant_id {
            return Err(AuthError::forbidden(
                "cross_tenant_denied",
                "Acceso cross-tenant rechazado.",
            ));
        }
    }
    Ok(Some(user.into_auth_context()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tenant_for_test(prefix: &str) -> String {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        format!("{prefix}{nanos}")
    }

    async fn pg_client(url: &str) -> tokio_postgres::Client {
        let (client, connection) = tokio_postgres::connect(url, tokio_postgres::NoTls)
            .await
            .expect("conectar a PostgreSQL de prueba");
        tokio::spawn(async move {
            let _ = connection.await;
        });
        client
    }

    async fn pg_client_with_pid(url: &str) -> (tokio_postgres::Client, i32) {
        let client = pg_client(url).await;
        let pid: i32 = client
            .query_one("SELECT pg_backend_pid()", &[])
            .await
            .unwrap()
            .get(0);
        (client, pid)
    }

    async fn wait_for_two_lock_waits(observer: &tokio_postgres::Client, pid_a: i32, pid_b: i32) {
        for _ in 0..500 {
            let row = observer
                .query_one(
                    "SELECT COUNT(*) FROM pg_stat_activity
                     WHERE pid IN ($1, $2) AND wait_event_type = 'Lock'",
                    &[&pid_a, &pid_b],
                )
                .await
                .unwrap();
            let waiting: i64 = row.get(0);
            if waiting == 2 {
                return;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
        }
        panic!("las sesiones {pid_a}/{pid_b} no quedaron bloqueadas a tiempo");
    }

    #[tokio::test]
    async fn memory_store_preserves_partial_updates_and_credential_version() {
        let store = AdminUsersStore::new(true);
        let tenant = "micelia";
        let target = store
            .create_user(
                tenant,
                "target@micelia.cl",
                "Target",
                AdminUserRole::Employee,
                Some("hash-old"),
                None,
            )
            .await
            .unwrap();
        let target_id: i64 = target.id.parse().unwrap();

        let (role_result, active_result) = tokio::join!(
            store.update_user(tenant, target_id, Some(AdminUserRole::Technician), None),
            store.update_user(tenant, target_id, None, Some(false))
        );
        assert!(matches!(role_result.unwrap(), UpdateOutcome::Updated(_)));
        assert!(matches!(active_result.unwrap(), UpdateOutcome::Updated(_)));
        let updated = store.find_user(tenant, target_id).await.unwrap().unwrap();
        assert_eq!(updated.role, AdminUserRole::Technician);
        assert!(!updated.active);

        let login_user = store
            .create_user(
                tenant,
                "login@micelia.cl",
                "Login",
                AdminUserRole::Employee,
                Some("hash-old"),
                None,
            )
            .await
            .unwrap();
        let login_id: i64 = login_user.id.parse().unwrap();
        assert!(store
            .set_password(tenant, login_id, "hash-new")
            .await
            .unwrap());
        assert!(store
            .record_login(tenant, login_id, &sha256_hex("tok-stale"), "hash-old")
            .await
            .unwrap()
            .is_none());
        assert!(store
            .authenticate_session("tok-stale")
            .await
            .unwrap()
            .is_none());
        assert!(store
            .record_login(tenant, login_id, &sha256_hex("tok-ok"), "hash-new")
            .await
            .unwrap()
            .is_some());
        assert!(store
            .authenticate_session("tok-ok")
            .await
            .unwrap()
            .is_some());

        let race_user = store
            .create_user(
                tenant,
                "race@micelia.cl",
                "Race",
                AdminUserRole::Employee,
                Some("hash-old"),
                None,
            )
            .await
            .unwrap();
        let race_id: i64 = race_user.id.parse().unwrap();
        let race_hash = sha256_hex("tok-race");
        let (_login_result, _reset_result) = tokio::join!(
            store.record_login(tenant, race_id, &race_hash, "hash-old"),
            store.set_password(tenant, race_id, "hash-new-race")
        );
        assert!(store
            .authenticate_session("tok-race")
            .await
            .unwrap()
            .is_none());
    }

    #[tokio::test]
    async fn memory_bootstrap_admin_is_idempotent() {
        let store = AdminUsersStore::new(true);
        let tenant = "micelia";
        let (first, created) = store
            .ensure_admin(tenant, "owner@micelia.cl", "Dueño", "hash-bootstrap")
            .await
            .unwrap();
        assert!(created);
        assert_eq!(first.role, AdminUserRole::Admin);
        assert!(first.active);
        assert!(store
            .find_user_dto_by_email(tenant, "OWNER@micelia.cl")
            .await
            .unwrap()
            .is_some());

        let (second, created_again) = store
            .ensure_admin(tenant, "owner@micelia.cl", "Otro Nombre", "hash-otro")
            .await
            .unwrap();
        assert!(!created_again);
        assert_eq!(second.id, first.id);
        let row = store
            .find_user_by_email(tenant, "owner@micelia.cl")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(row.password_hash.as_deref(), Some("hash-bootstrap"));
        assert_eq!(row.name, "Dueño");
        assert_eq!(row.role, AdminUserRole::Admin);
    }

    /// Prueba real contra PostgreSQL efímero (en CI, service postgres).
    /// Sin `MICELIA_TEST_DATABASE_URL` se omite para no exigir PostgreSQL local.
    #[tokio::test]
    async fn postgres_concurrent_updates_and_login_reset_are_atomic() {
        let Some(url) = std::env::var("MICELIA_TEST_DATABASE_URL")
            .ok()
            .map(|v| v.trim().to_string())
            .filter(|v| !v.is_empty())
        else {
            eprintln!("MICELIA_TEST_DATABASE_URL no definido; se omite prueba PostgreSQL");
            return;
        };
        let setup = pg_client(&url).await;
        setup
            .execute("SELECT pg_advisory_lock($1)", &[&130130_i64])
            .await
            .unwrap();
        setup
            .batch_execute(include_str!("../../migrations/001_admin_users.sql"))
            .await
            .expect("aplicar migración de usuarios en PostgreSQL efímero");
        setup
            .execute("SELECT pg_advisory_unlock($1)", &[&130130_i64])
            .await
            .unwrap();

        let store_a = AdminUsersStore::with_pg(false, pg_client(&url).await);
        let store_b = AdminUsersStore::with_pg(false, pg_client(&url).await);
        let tenant = tenant_for_test("pgtest");

        // 1) PATCH concurrentes parciales: rol y active no se pisan entre sí.
        let target = store_a
            .create_user(
                &tenant,
                "target@pg.test",
                "Target",
                AdminUserRole::Employee,
                Some("hash-old"),
                None,
            )
            .await
            .unwrap();
        let target_id: i64 = target.id.parse().unwrap();
        let (role_result, active_result) = tokio::join!(
            store_a.update_user(&tenant, target_id, Some(AdminUserRole::Technician), None),
            store_b.update_user(&tenant, target_id, None, Some(false))
        );
        assert!(matches!(role_result.unwrap(), UpdateOutcome::Updated(_)));
        assert!(matches!(active_result.unwrap(), UpdateOutcome::Updated(_)));
        let updated = store_a
            .find_user(&tenant, target_id)
            .await
            .unwrap()
            .unwrap();
        assert_eq!(updated.role, AdminUserRole::Technician);
        assert!(!updated.active);

        // 2) Login con hash verificado obsoleto tras un reset temporal.
        let login_user = store_a
            .create_user(
                &tenant,
                "login@pg.test",
                "Login",
                AdminUserRole::Employee,
                Some("hash-old"),
                None,
            )
            .await
            .unwrap();
        let login_id: i64 = login_user.id.parse().unwrap();
        let tok_stale = format!("tok-stale-{tenant}");
        let tok_ok = format!("tok-ok-{tenant}");
        assert!(store_b
            .set_password(&tenant, login_id, "hash-new")
            .await
            .unwrap());
        assert!(store_a
            .record_login(&tenant, login_id, &sha256_hex(&tok_stale), "hash-old")
            .await
            .unwrap()
            .is_none());
        assert!(store_a
            .authenticate_session(&tok_stale)
            .await
            .unwrap()
            .is_none());
        assert!(store_a
            .record_login(&tenant, login_id, &sha256_hex(&tok_ok), "hash-new")
            .await
            .unwrap()
            .is_some());
        assert!(store_a
            .authenticate_session(&tok_ok)
            .await
            .unwrap()
            .is_some());

        // 2b) Carrera real login vs reset: en cualquier orden no queda sesión válida.
        let race_user = store_a
            .create_user(
                &tenant,
                "race@pg.test",
                "Race",
                AdminUserRole::Employee,
                Some("hash-race-old"),
                None,
            )
            .await
            .unwrap();
        let race_id: i64 = race_user.id.parse().unwrap();
        let race_token = format!("tok-race-{tenant}");
        let race_hash = sha256_hex(&race_token);
        let (_login_result, _reset_result) = tokio::join!(
            store_a.record_login(&tenant, race_id, &race_hash, "hash-race-old"),
            store_b.set_password(&tenant, race_id, "hash-race-new")
        );
        assert!(store_a
            .authenticate_session(&race_token)
            .await
            .unwrap()
            .is_none());

        // 2c) Carrera forzada y determinista login vs reset:
        // T1 (record_login) bloquea la fila objetivo y queda esperando en INSERT
        // de sessions por un LOCK TABLE SHARE del test; T2 (set_password) inicia
        // su sentencia y queda esperando la fila. Al liberar el lock, T2 debe ver
        // la sesión ya confirmada y revocarla (falla con el CTE de snapshot viejo).
        let (forced_client_a, pid_a) = pg_client_with_pid(&url).await;
        let (forced_client_b, pid_b) = pg_client_with_pid(&url).await;
        let forced_store_a = AdminUsersStore::with_pg(false, forced_client_a);
        let forced_store_b = AdminUsersStore::with_pg(false, forced_client_b);
        let forced_user = forced_store_a
            .create_user(
                &tenant,
                "forced-race@pg.test",
                "Forced Race",
                AdminUserRole::Employee,
                Some("hash-old-forced"),
                None,
            )
            .await
            .unwrap();
        let forced_id: i64 = forced_user.id.parse().unwrap();
        let forced_token = format!("tok-forced-{tenant}");
        let forced_token_hash = sha256_hex(&forced_token);
        let locker = pg_client(&url).await;
        locker.batch_execute("BEGIN").await.unwrap();
        locker
            .batch_execute("LOCK TABLE admin_user_sessions IN SHARE MODE")
            .await
            .unwrap();
        let observer = pg_client(&url).await;
        let tenant_a = tenant.clone();
        let tenant_b = tenant.clone();
        let login_task = tokio::spawn(async move {
            forced_store_a
                .record_login(&tenant_a, forced_id, &forced_token_hash, "hash-old-forced")
                .await
        });
        let reset_task = tokio::spawn(async move {
            forced_store_b
                .set_password(&tenant_b, forced_id, "hash-new-forced")
                .await
        });
        wait_for_two_lock_waits(&observer, pid_a, pid_b).await;
        locker.batch_execute("COMMIT").await.unwrap();
        let login_forced = login_task.await.unwrap().unwrap();
        let reset_forced = reset_task.await.unwrap().unwrap();
        assert!(
            login_forced.is_some(),
            "record_login debía confirmar su sesión antes del reset"
        );
        assert!(reset_forced, "set_password debía actualizar la contraseña");
        assert!(
            store_a
                .authenticate_session(&forced_token)
                .await
                .unwrap()
                .is_none(),
            "set_password debe revocar la sesión confirmada por record_login en la carrera"
        );

        // 3) Dos admins activos desactivados a la vez: solo uno puede quedar fuera.
        let admin_a = store_a
            .create_user(
                &tenant,
                "admin-a@pg.test",
                "Admin A",
                AdminUserRole::Admin,
                Some("hash-admin-a"),
                None,
            )
            .await
            .unwrap();
        let admin_b = store_a
            .create_user(
                &tenant,
                "admin-b@pg.test",
                "Admin B",
                AdminUserRole::Admin,
                Some("hash-admin-b"),
                None,
            )
            .await
            .unwrap();
        let admin_a_id: i64 = admin_a.id.parse().unwrap();
        let admin_b_id: i64 = admin_b.id.parse().unwrap();
        let (first, second) = tokio::join!(
            store_a.update_user(&tenant, admin_a_id, None, Some(false)),
            store_b.update_user(&tenant, admin_b_id, None, Some(false))
        );
        let outcomes = (first.unwrap(), second.unwrap());
        let updated_count = matches!(outcomes.0, UpdateOutcome::Updated(_)) as u8
            + matches!(outcomes.1, UpdateOutcome::Updated(_)) as u8;
        let last_admin_count = matches!(outcomes.0, UpdateOutcome::LastAdmin) as u8
            + matches!(outcomes.1, UpdateOutcome::LastAdmin) as u8;
        assert_eq!(updated_count, 1, "solo una desactivación puede ganar");
        assert_eq!(
            last_admin_count, 1,
            "la otra debe rechazarse por último admin"
        );
        let rows = store_a.load_rows(&tenant).await.unwrap();
        let active_admins = rows
            .iter()
            .filter(|u| u.role == AdminUserRole::Admin && u.active)
            .count();
        assert_eq!(active_admins, 1, "debe quedar exactamente un admin activo");

        // 4) Bootstrap idempotente del primer administrador en PostgreSQL.
        let (owner, created) = store_a
            .ensure_admin(&tenant, "owner@pg.test", "Dueño", "hash-bootstrap")
            .await
            .unwrap();
        assert!(created);
        assert_eq!(owner.role, AdminUserRole::Admin);
        assert!(owner.active);
        let (again, created_again) = store_b
            .ensure_admin(&tenant, "owner@pg.test", "Otro", "hash-other")
            .await
            .unwrap();
        assert!(!created_again);
        assert_eq!(again.id, owner.id);
        let owner_row = store_a
            .find_user_by_email(&tenant, "owner@pg.test")
            .await
            .unwrap()
            .unwrap();
        assert_eq!(owner_row.password_hash.as_deref(), Some("hash-bootstrap"));
        assert_eq!(owner_row.name, "Dueño");
        assert_eq!(owner_row.role, AdminUserRole::Admin);
    }
}
