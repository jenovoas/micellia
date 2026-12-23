import {
  ApiError,
  errorMessage,
  isMissingEndpoint,
  isServiceUnavailable,
  requestJson,
  type FetchLike,
} from "./http";

/**
 * Contrato de administración de usuarios del panel (PIN-123/PIN-130).
 *
 * Endpoints bajo `baseUrl` (por defecto `/api/admin/users`):
 *  - GET    {baseUrl}?search=&role=&status=     -> { users: AdminUser[], total?: number }
 *  - POST   {baseUrl}                           -> { user: AdminUser, invitation_sent: false }
 *  - PATCH  {baseUrl}/:id                       -> { user: AdminUser }
 *  - POST   {baseUrl}/:id/reset-password        -> { user_id, mode, status: "pending_delivery" | "updated" }
 *
 * Sin transporte de correo, el backend no afirma envíos: `invitation_sent` es
 * `false` y el modo email responde `pending_delivery`. La UI lo comunica y
 * orienta a usar contraseña temporal.
 *
 * Si responden 404/405/501 el cliente lo clasifica como endpoint pendiente y la UI
 * muestra un estado honesto, sin datos de ejemplo.
 */

export const ADMIN_USERS_DEFAULT_BASE = "/api/admin/users";
export const ADMIN_USER_ROLES = ["admin", "employee", "technician", "monitoring"] as const;
export type AdminUserRole = (typeof ADMIN_USER_ROLES)[number];
export type AdminUserStatusFilter = "" | "active" | "inactive";

export interface AdminUser {
  id: string;
  email: string;
  name: string;
  role: AdminUserRole;
  active: boolean;
  created_at?: string;
  last_login_at?: string | null;
}

export interface ListUsersQuery {
  search?: string;
  role?: AdminUserRole | "";
  status?: AdminUserStatusFilter;
}

export interface ListUsersResponse {
  users: AdminUser[];
  total?: number;
}

export interface CreateUserPayload {
  email: string;
  name: string;
  role: AdminUserRole;
  send_invitation: boolean;
  password?: string;
}

export interface CreateUserResponse {
  user: AdminUser;
  invitation_sent: boolean;
}

export interface UpdateUserPayload {
  role?: AdminUserRole;
  active?: boolean;
}

export interface UpdateUserResponse {
  user: AdminUser;
}

export type ResetPasswordPayload =
  | { mode: "email" }
  | { mode: "temporary"; temporary_password: string };

export interface ResetPasswordResponse {
  user_id: string;
  mode: "email" | "temporary";
  status: "pending_delivery" | "updated";
}

export interface AdminUsersApiOptions {
  baseUrl?: string;
  fetchImpl?: FetchLike;
  credentials?: RequestCredentials;
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const MIN_PASSWORD_LENGTH = 12;

function cleanBaseUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim();
  if (trimmed === "") return ADMIN_USERS_DEFAULT_BASE;
  return trimmed.endsWith("/") ? trimmed.slice(0, -1) : trimmed;
}

function validationError(message: string): ApiError {
  return new ApiError(400, message, "validation", "validation_error");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeUser(raw: unknown): AdminUser {
  if (!isRecord(raw)) throw new ApiError(502, "Respuesta de usuario inválida.", "server", "invalid_response");
  const id = raw.id;
  const email = raw.email;
  const name = raw.name;
  const role = raw.role;
  const active = raw.active;
  if (
    (typeof id !== "string" && typeof id !== "number") ||
    typeof email !== "string" ||
    typeof name !== "string" ||
    typeof role !== "string" ||
    typeof active !== "boolean"
  ) {
    throw new ApiError(502, "Respuesta de usuario incompleta.", "server", "invalid_response");
  }
  const user: AdminUser = {
    id: String(id),
    email,
    name,
    role: role as AdminUserRole,
    active,
  };
  if (typeof raw.created_at === "string") user.created_at = raw.created_at;
  if (typeof raw.last_login_at === "string" || raw.last_login_at === null) {
    user.last_login_at = raw.last_login_at;
  }
  return user;
}

function normalizeUserList(raw: unknown): ListUsersResponse {
  const source = Array.isArray(raw) ? { users: raw } : raw;
  if (!isRecord(source) || !Array.isArray(source.users)) {
    throw new ApiError(502, "Respuesta de listado de usuarios inválida.", "server", "invalid_response");
  }
  const users = source.users.map(normalizeUser);
  const total = typeof source.total === "number" && Number.isFinite(source.total) ? source.total : undefined;
  return total === undefined ? { users } : { users, total };
}

function normalizeCreateResponse(raw: unknown): CreateUserResponse {
  if (isRecord(raw) && "user" in raw) {
    return {
      user: normalizeUser(raw.user),
      invitation_sent: raw.invitation_sent === true,
    };
  }
  return { user: normalizeUser(raw), invitation_sent: false };
}

function normalizeUpdateResponse(raw: unknown): UpdateUserResponse {
  if (isRecord(raw) && "user" in raw) return { user: normalizeUser(raw.user) };
  return { user: normalizeUser(raw) };
}

function normalizeResetResponse(raw: unknown, userId: string, payload: ResetPasswordPayload): ResetPasswordResponse {
  if (raw === undefined || raw === null) {
    return {
      user_id: userId,
      mode: payload.mode,
      status: payload.mode === "email" ? "pending_delivery" : "updated",
    };
  }
  if (!isRecord(raw)) {
    throw new ApiError(502, "Respuesta de restablecimiento inválida.", "server", "invalid_response");
  }
  const mode = raw.mode === "email" || raw.mode === "temporary" ? raw.mode : payload.mode;
  const status =
    raw.status === "pending_delivery" || raw.status === "updated"
      ? raw.status
      : mode === "email"
        ? "pending_delivery"
        : "updated";
  return {
    user_id: typeof raw.user_id === "string" || typeof raw.user_id === "number" ? String(raw.user_id) : userId,
    mode,
    status,
  };
}

export class AdminUsersApi {
  readonly baseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly credentials: RequestCredentials;

  constructor(options: AdminUsersApiOptions = {}) {
    this.baseUrl = cleanBaseUrl(options.baseUrl ?? ADMIN_USERS_DEFAULT_BASE);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.credentials = options.credentials ?? "include";
  }

  static isPendingBackend(error: unknown): boolean {
    return isMissingEndpoint(error) || isServiceUnavailable(error);
  }

  static isUnavailable(error: unknown): boolean {
    return error instanceof ApiError && (error.kind === "unavailable" || error.kind === "network");
  }

  static describeError(error: unknown, fallback = "No se pudo completar la solicitud."): string {
    return errorMessage(error, fallback);
  }

  async listUsers(query: ListUsersQuery = {}, signal?: AbortSignal): Promise<ListUsersResponse> {
    const params = new URLSearchParams();
    const search = query.search?.trim();
    if (search) params.set("search", search);
    if (query.role) params.set("role", query.role);
    if (query.status) params.set("status", query.status);
    const suffix = params.toString();
    const url = suffix === "" ? this.baseUrl : `${this.baseUrl}?${suffix}`;
    const raw = await requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url,
      method: "GET",
      credentials: this.credentials,
      ...(signal !== undefined ? { signal } : {}),
    });
    return normalizeUserList(raw);
  }

  async createUser(payload: CreateUserPayload, signal?: AbortSignal): Promise<CreateUserResponse> {
    const email = payload.email.trim();
    const name = payload.name.trim();
    if (!EMAIL_PATTERN.test(email)) throw validationError("Ingresa un correo electrónico válido.");
    if (name === "") throw validationError("Ingresa el nombre del usuario.");
    if (!ADMIN_USER_ROLES.includes(payload.role)) throw validationError("Selecciona un rol válido.");
    if (!payload.send_invitation) {
      const password = payload.password ?? "";
      if (password.length < MIN_PASSWORD_LENGTH) {
        throw validationError(`La contraseña temporal debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
      }
    }

    const body: CreateUserPayload = {
      email,
      name,
      role: payload.role,
      send_invitation: payload.send_invitation,
    };
    if (!payload.send_invitation) body.password = payload.password;

    const raw = await requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url: this.baseUrl,
      method: "POST",
      body,
      credentials: this.credentials,
      ...(signal !== undefined ? { signal } : {}),
    });
    return normalizeCreateResponse(raw);
  }

  async updateUser(
    userId: string,
    payload: UpdateUserPayload,
    signal?: AbortSignal,
  ): Promise<UpdateUserResponse> {
    const id = userId.trim();
    if (id === "") throw validationError("Identificador de usuario inválido.");
    const body: UpdateUserPayload = {};
    if (payload.role !== undefined) {
      if (!ADMIN_USER_ROLES.includes(payload.role)) throw validationError("Selecciona un rol válido.");
      body.role = payload.role;
    }
    if (payload.active !== undefined) body.active = payload.active;
    if (body.role === undefined && body.active === undefined) {
      throw validationError("No hay cambios para guardar.");
    }

    const raw = await requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url: `${this.baseUrl}/${encodeURIComponent(id)}`,
      method: "PATCH",
      body,
      credentials: this.credentials,
      ...(signal !== undefined ? { signal } : {}),
    });
    return normalizeUpdateResponse(raw);
  }

  async resetPassword(
    userId: string,
    payload: ResetPasswordPayload,
    signal?: AbortSignal,
  ): Promise<ResetPasswordResponse> {
    const id = userId.trim();
    if (id === "") throw validationError("Identificador de usuario inválido.");
    const body: ResetPasswordPayload =
      payload.mode === "email"
        ? { mode: "email" }
        : { mode: "temporary", temporary_password: payload.temporary_password };
    if (body.mode === "temporary" && body.temporary_password.length < MIN_PASSWORD_LENGTH) {
      throw validationError(`La contraseña temporal debe tener al menos ${MIN_PASSWORD_LENGTH} caracteres.`);
    }

    const raw = await requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url: `${this.baseUrl}/${encodeURIComponent(id)}/reset-password`,
      method: "POST",
      body,
      credentials: this.credentials,
      ...(signal !== undefined ? { signal } : {}),
    });
    return normalizeResetResponse(raw, id, body);
  }
}

export function createAdminUsersApi(options: AdminUsersApiOptions = {}): AdminUsersApi {
  return new AdminUsersApi(options);
}

export const ADMIN_USERS_ENDPOINTS = {
  list: "GET /api/admin/users?search=&role=&status=",
  create: "POST /api/admin/users",
  update: "PATCH /api/admin/users/:id",
  resetPassword: "POST /api/admin/users/:id/reset-password",
} as const;
