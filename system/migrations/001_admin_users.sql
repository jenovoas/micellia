-- PIN-130 · Usuarios del panel de administración (Micelia)
-- Migración ADITIVA. No se ejecuta automáticamente desde el proceso Cortex.
-- Aplicar de forma explícita y coordinada antes de desplegar los endpoints
-- /api/admin/users; sin estas tablas los endpoints responden 503
-- (users_schema_missing) y no se altera ningún dato existente.

CREATE TABLE IF NOT EXISTS admin_users (
    id BIGSERIAL PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    email TEXT NOT NULL,
    name TEXT NOT NULL,
    role TEXT NOT NULL CHECK (role IN ('admin', 'employee', 'technician', 'monitoring')),
    active BOOLEAN NOT NULL DEFAULT TRUE,
    password_hash TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_login_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS admin_users_tenant_email_uidx
    ON admin_users (tenant_id, lower(email));

CREATE INDEX IF NOT EXISTS admin_users_tenant_role_active_idx
    ON admin_users (tenant_id, role, active);

-- Tokens de invitación / restablecimiento: solo se guarda el hash SHA-256.
CREATE TABLE IF NOT EXISTS admin_user_tokens (
    id BIGSERIAL PRIMARY KEY,
    tenant_id TEXT NOT NULL,
    user_id BIGINT NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
    purpose TEXT NOT NULL CHECK (purpose IN ('invitation', 'password_reset')),
    token_hash TEXT NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS admin_user_tokens_tenant_user_idx
    ON admin_user_tokens (tenant_id, user_id, purpose);

-- Sesiones locales del panel (cookie opaca; solo hash SHA-256 del token).
CREATE TABLE IF NOT EXISTS admin_user_sessions (
    id BIGSERIAL PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id BIGINT NOT NULL REFERENCES admin_users (id) ON DELETE CASCADE,
    tenant_id TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS admin_user_sessions_tenant_user_idx
    ON admin_user_sessions (tenant_id, user_id);
