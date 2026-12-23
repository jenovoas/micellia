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

## Despliegue

### 1. Migración

Archivo: `system/migrations/001_admin_users.sql`. Crea `admin_users`,
`admin_user_tokens` y `admin_user_sessions` con índices y claves foráneas; no
modifica ni elimina tablas existentes. **No se aplica automáticamente** por el
proceso Cortex y no fue ejecutada contra ningún entorno por este cambio.

Orden recomendado:

1. Respaldo de la base y ventana de mantenimiento sin escrituras de usuarios.
2. Aplicar la migración **antes** de desplegar el binario/endpoints nuevos (sin
   las tablas, `/api/admin/users` responde 503 `users_schema_missing`):
   ```sh
   psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -f system/migrations/001_admin_users.sql
   ```
3. Verificar que existan `admin_users`, `admin_user_tokens` y
   `admin_user_sessions`.
4. Configurar las variables de entorno y desplegar el binario nuevo.
5. Crear el primer administrador (sección 3).

Idempotencia: todas las sentencias usan `CREATE TABLE IF NOT EXISTS` /
`CREATE INDEX IF NOT EXISTS`; repetir el archivo no duplica estructuras ni
modifica datos. `DATABASE_URL` debe venir del gestor de secretos/entorno; no
versionar credenciales.

Reversión:

- Revertir primero el binario a la versión anterior: las tablas son aditivas y
  la versión previa las ignora, por lo que no requiere tocar datos.
- Si además se decide retirar el esquema, detener escrituras del panel, respaldar
  y ejecutar en este orden (destructivo e irreversible para usuarios/sesiones):
  ```sql
  DROP TABLE IF EXISTS admin_user_sessions;
  DROP TABLE IF EXISTS admin_user_tokens;
  DROP TABLE IF EXISTS admin_users;
  ```
  La migración no tiene tabla de versiones ni pasos de datos; el rollback es
  manual y debe coordinarse igual que la aplicación.

### 2. Variables de entorno (valores por defecto, sin secretos)

| Variable | Valor por defecto | Uso |
| --- | --- | --- |
| `DATABASE_URL` | URL local de desarrollo definida en `PG_URL` de `system/cortex/src/main.rs` (sin credenciales reales; en producción definir por entorno/gestor de secretos) | PostgreSQL de TruthSync, portal y usuarios del panel; también lo usa `create-admin`. Si el servidor no conecta y `MICELIA_ALLOW_MEMORY_USERS` no está activo, `/api/admin/users` responde 503. |
| `MICELIA_ALLOW_MEMORY_USERS` | vacío / `0` (desactivado) | Solo desarrollo/tests: con `1` usa `MemoryStore` en memoria para usuarios (se pierde al reiniciar). En producción dejarlo desactivado. |
| `DEFAULT_TENANT_ID` | `micelia` (se valida y cae a `micelia` si es inválido) | Tenant por defecto para login local y valor por defecto de `--tenant` en `create-admin`. |
| `STORE_PUBLIC_ORIGIN` | vacío (fail-closed) o el origen configurado del portal si existe | Origen propio exigido en escrituras con cookie (`Origin`); p. ej. el dominio público de la tienda, sin secretos. Debe configurarse para el panel con sesión local. |
| `MICELIA_TEST_DATABASE_URL` | vacío (pruebas PostgreSQL omitidas) | Solo pruebas: URL de PostgreSQL efímero para concurrencia y CLI; nunca apuntar a producción. En CI se usa el service `postgres:16-alpine`. |

### 3. Primer administrador del dueño (`jnovoas@pinguinoseguro.cl`)

No existía un comando/endpoint de bootstrap; se implementó el subcomando
`cortex create-admin` (código en `system/cortex/src/bootstrap.rs`):

```sh
cortex create-admin \
  --email jnovoas@pinguinoseguro.cl \
  --name "Administración Micelia" \
  --tenant micelia
```

- Requiere `DATABASE_URL` apuntando a la base con la migración aplicada.
- Solicita la contraseña por **stdin sin eco** (si la entrada no es terminal,
  lee una línea de stdin); no acepta contraseña por argumento ni variable de
  entorno.
- Valida la política (mínimo 12 caracteres, máximo 72 bytes), calcula **bcrypt
  coste 12** y guarda solo el hash. La clave nunca se imprime, registra ni
  escribe en archivos; la salida solo muestra `id`, `email` y `tenant`.
- Es idempotente: si el correo ya existe en el tenant no crea duplicados ni
  cambia rol, estado o hash de contraseña; informa que ya existe y termina con
  código 0. La inserción usa `ON CONFLICT DO NOTHING` para tolerar carreras.
- En el binario desplegado está en `/usr/local/bin/cortex`; también puede
  ejecutarse con `cargo run --release --manifest-path system/Cargo.toml -p cortex
  -- create-admin ...` desde el repositorio. No requiere SMTP ni otros servicios.

## Verificación local

- `make -C system check`
- `make -C system test` (incluye pruebas de rol admin vs. resto, 403/401,
  aislamiento por tenant, validación DTO, 409 por duplicado, contraseñas nunca
  expuestas, protección del último admin, restablecimiento, sesión local,
  bootstrap idempotente en memoria/PostgreSQL y prueba de integración del
  comando `create-admin` por stdin sin filtrar la clave).
- Prueba de concurrencia PostgreSQL: con `MICELIA_TEST_DATABASE_URL` definido,
  `cargo test` aplica `system/migrations/001_admin_users.sql` en una base efímera
  y valida PATCH parciales concurrentes, la carrera login/reset (incluida una
  variante forzada con `LOCK TABLE` para garantizar el orden) y la guarda
  `last_admin` con dos conexiones. En CI el job Rust levanta un service
  `postgres:16-alpine`; sin la variable, esa prueba se omite y el resto corre
  contra `MemoryStore`.
