# API de usuarios del panel de administración (PIN-130)

Contrato implementado en `system/cortex` para que el panel de administración
fusionado (PIN-123) cree, edite, desactive y restablezca contraseñas de usuarios.

## Autenticación y autorización

- Los endpoints `/api/admin/users*` exigen sesión autenticada.
- Solo el rol **`admin`** humano puede gestionar usuarios. Cualquier otro perfil
  (`employee`, `technician`, `monitoring`, `client`) o un token máquina de
  servicio responde **403** `forbidden_role`.
- Sin credenciales responde **401**.
- El `tenant_id` se toma exclusivamente del token/sesión verificado por el
  servidor; nunca del cuerpo ni de un parámetro manipulable. Si llega
  `X-Tenant-Id` distinto al del token/sesión, responde **403** `cross_tenant_denied`.
- Todos los usuarios, búsquedas, actualizaciones y restablecimientos se filtran
  por el `tenant_id` autenticado. Un `id` de otro tenant responde **404**.
- El panel admite dos formas de sesión administrativa:
  1. Sesión del portal (JWT RS256 con `role = "admin"` y perfil `portal_admin`).
  2. Sesión local emitida por `POST /api/admin/auth/login` (cookie
     `__Host-micelia-session` opaca, `HttpOnly`, `Secure`, `SameSite=Lax`,
     `Path=/`, duración 12 h; solo se guarda el SHA-256 del token en servidor).
- Las escrituras con cookie exigen `Origin` propio (`STORE_PUBLIC_ORIGIN` o el
  origen del portal configurado); sin él responden **403** `bad_origin`.
- Las sesiones locales se revocan al cerrar sesión, al restablecer la contraseña
  de forma temporal y al desactivar el usuario. Cada petición vuelve a leer rol y
  estado activo del usuario, por lo que una degradación o desactivación surte
  efecto inmediato.

## Roles y reglas de negocio

Roles válidos: `admin`, `employee`, `technician`, `monitoring`.

- Correo normalizado a minúsculas y sin espacios exteriores. La unicidad es por
  tenant y sin distinguir mayúsculas: un duplicado responde **409** `email_conflict`.
- Nombre obligatorio (máx. 120 caracteres, sin caracteres de control).
- Contraseña: mínimo 12 caracteres y máximo 72 bytes (límite de bcrypt). En
  producción se almacena con **bcrypt coste 12**; en pruebas unitarias se usa
  coste 4. Nunca se devuelve, registra ni incluye en mensajes de error. El hash
  tampoco forma parte de los DTO públicos.
- Invitación (`send_invitation: true`): no se acepta `password`; se registra un
  token de invitación aleatorio de 32 bytes del que solo se guarda su SHA-256
  (vigencia 7 días). El token en claro no se devuelve ni se registra.
- Contraseña temporal (`send_invitation: false`): `password` es obligatoria.
- Restablecimiento temporal: actualiza el hash y revoca las sesiones locales del
  usuario.
- Restablecimiento por correo (`mode: "email"`): registra un token SHA-256 de
  vigencia 1 hora.
- **Último administrador:** no se puede degradar ni desactivar a un administrador
  activo si no queda otro administrador activo en el mismo tenant. Responde
  **409** `last_admin`. La comprobación se hace en el servidor; en PostgreSQL la
  actualización bloquea las filas de administradores activos y aplica la guarda
  en la misma sentencia.
- Migración aditiva: `system/migrations/001_admin_users.sql`. **No se aplica
  automáticamente** y no se ejecutó contra ningún entorno. Si falta, los
  endpoints responden **503** `users_schema_missing` sin modificar datos.
- En desarrollo/pruebas sin PostgreSQL puede habilitarse almacenamiento en
  memoria con `MICELIA_ALLOW_MEMORY_USERS=1` (se pierde al reiniciar). En
  producción sin PostgreSQL los endpoints responden **503**
  `users_store_unavailable`.

## Endpoints

Base: `/api/admin/users`.

### `GET /api/admin/users?search=&role=&status=`

Filtros opcionales:

- `search`: texto libre sobre nombre y correo (sin distinguir mayúsculas; máx. 120).
- `role`: `admin | employee | technician | monitoring`.
- `status`: `active | inactive`.

Respuesta **200**:

```json
{
  "users": [
    {
      "id": "1",
      "email": "ana@micelia.cl",
      "name": "Ana Pérez",
      "role": "employee",
      "active": true,
      "created_at": "2026-12-22 23:50:00+00",
      "last_login_at": null
    }
  ],
  "total": 1
}
```

Errores de filtro: **400** `invalid_role`, `invalid_status`, `invalid_search`,
`invalid_query`.

### `POST /api/admin/users`

Invitación:

```json
{ "name": "Ana Pérez", "email": "ana@micelia.cl", "role": "employee", "send_invitation": true }
```

Contraseña temporal:

```json
{
  "name": "Ana Pérez",
  "email": "ana@micelia.cl",
  "role": "employee",
  "send_invitation": false,
  "password": "clave-temporal-123"
}
```

Respuesta **201**:

```json
{
  "user": {
    "id": "1",
    "email": "ana@micelia.cl",
    "name": "Ana Pérez",
    "role": "employee",
    "active": true,
    "created_at": "2026-12-22 23:50:00+00",
    "last_login_at": null
  },
  "invitation_sent": false
}
```

`invitation_sent` es siempre `false`: no hay transporte de correo integrado, por
lo que la API nunca afirma que una invitación fue enviada. El token de
invitación solo se registra como hash en el servidor. El panel muestra el aviso
«correo no disponible, usar contraseña temporal».

Errores: **400** `invalid_payload`, `invalid_name`, `invalid_email`,
`weak_password`, `password_too_long`, `password_required`,
`password_not_allowed`; **409** `email_conflict`.

### `PATCH /api/admin/users/:id`

```json
{ "role": "technician", "active": false }
```

Ambos campos son opcionales, pero debe enviarse al menos uno; cuerpo vacío o
desconocido responde **400** (`no_changes` / `invalid_payload`). Respuesta **200**:

```json
{ "user": { "...": "usuario actualizado" } }
```

Errores: **400**, **404** `user_not_found`, **409** `last_admin`.

### `POST /api/admin/users/:id/reset-password`

Por correo:

```json
{ "mode": "email" }
```

Respuesta **200**:

```json
{ "user_id": "1", "mode": "email", "status": "pending_delivery" }
```

`pending_delivery` indica que el token de restablecimiento quedó registrado
(hash SHA-256), pero no existe transporte de correo que lo entregue; la API no
responde `sent`. El panel muestra «correo no disponible, usar contraseña
temporal».

Contraseña temporal:

```json
{ "mode": "temporary", "temporary_password": "nueva-clave-1234" }
```

Respuesta **200**:

```json
{ "user_id": "1", "mode": "temporary", "status": "updated" }
```

Errores: **400** `invalid_mode`, `invalid_payload`, `weak_password`,
`password_too_long`, `password_required`; **404** `user_not_found`.

### `POST /api/admin/auth/login` (opcional, consumido por el panel)

```json
{ "email": "admin.local@micelia.cl", "password": "clave-admin-12345" }
```

- Usa `DEFAULT_TENANT_ID` o, si se envía, `X-Tenant-Id` válido y activo.
- Verifica el hash bcrypt y que el usuario esté activo. Respuesta genérica **401**
  `invalid_credentials` ante correo inexistente, contraseña incorrecta o cuenta
  inactiva (sin distinguir el motivo).
- En éxito responde **200** `{ "status": "ok", "user": { ... } }` y entrega la
  cookie de sesión local descrita arriba. No devuelve el token en el cuerpo.
- Actualiza `last_login_at`.

## Forma de errores

```json
{ "status": "error", "error": "codigo", "message": "Texto en español" }
```

## Diferencias observadas con el contrato borrador del panel (PIN-123)

- El panel envía `PATCH` con `role` y `active` siempre juntos; el backend acepta
  ambos o cualquiera de los dos y valida que haya al menos un cambio.
- El panel tolera `total` opcional y `created_at`/`last_login_at` opcionales; el
  backend siempre entrega `total`, `created_at` y `last_login_at` (`null` si no hay
  ingreso). Los `id` se serializan como string.
- El panel ya consume `POST /api/admin/auth/login`; el borrador lo marcaba como
  opcional. Se implementó con sesión local opaca y cookie `__Host-micelia-session`
  y sigue funcionando el ingreso por portal.
- Al recibir 404/405/501 el panel muestra el estado “backend pendiente”; con este
  backend esos códigos ya no aparecen salvo error de ruta. Los 409 (`email_conflict`
  y `last_admin`) se muestran como conflicto.
- **Límite conocido:** el repositorio no contiene transporte SMTP ni proveedor de
  correo saliente. Para no dar una respuesta falsa, `POST /api/admin/users` con
  `send_invitation: true` devuelve `invitation_sent: false` y `reset-password`
  con `mode: "email"` devuelve `status: "pending_delivery"`; ambos guardan solo el
  hash del token y no afirman envío. El panel informa «correo no disponible, usar
  contraseña temporal». No se implementó SMTP ni consumo de tokens.
- Tampoco existe aún un endpoint público que consuma los tokens de invitación o
  restablecimiento por correo; mientras tanto, la cuenta se puede activar con
  `reset-password` en modo `temporary` desde administración.

## Migración (aditiva, no aplicada)

Archivo: `system/migrations/001_admin_users.sql`. Crea `admin_users`,
`admin_user_tokens` y `admin_user_sessions` con índices y claves foráneas; no
modifica ni elimina tablas existentes. Aplicación manual sugerida cuando se
autorice (no ejecutada por este trabajo):

```sh
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f system/migrations/001_admin_users.sql
```

## Verificación local

- `make -C system check`
- `make -C system test` (incluye pruebas de rol admin vs. resto, 403/401,
  aislamiento por tenant, validación DTO, 409 por duplicado, contraseñas nunca
  expuestas, protección del último admin, restablecimiento y sesión local).
- Prueba de concurrencia PostgreSQL: con `MICELIA_TEST_DATABASE_URL` definido,
  `cargo test` aplica `system/migrations/001_admin_users.sql` en una base efímera
  y valida PATCH parciales concurrentes, la carrera login/reset y la guarda
  `last_admin` con dos conexiones. En CI el job Rust levanta un service
  `postgres:16-alpine`; sin la variable, esa prueba se omite y el resto corre
  contra `MemoryStore`.
