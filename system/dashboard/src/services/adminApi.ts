import { ApiError, errorMessage, requestJson, type FetchLike } from "./http";

export const ORDER_STATUSES = [
  "Pendiente de pago",
  "Procesando",
  "Cosechando",
  "En Reparto",
  "Entregado",
] as const;
export type OrderStatus = (typeof ORDER_STATUSES)[number];

export interface AuthSession {
  authenticated?: boolean;
  sub: string;
  email?: string | null;
  role: string;
  profile: string;
  tenant_id: string;
  is_machine?: boolean;
}

export interface Order {
  id: number | string;
  tenant_id?: string;
  timestamp: string;
  customer_name: string;
  customer_email: string;
  items: string;
  total_amount: number;
  status: string;
  signature: string;
  prev_signature?: string;
}

export interface TruthSyncVerification {
  tenant_id: string;
  chain_valid: boolean;
  ledger_entries: number;
  orders_count: number;
  latest_ledger_signature?: string | null;
  latest_order_signature?: string | null;
}

export interface StaffLoginPayload {
  email: string;
  password: string;
}

export const ADMIN_AUTH_DEFAULT_BASE = "/api/admin/auth";
export const PORTAL_LOGIN_URL = "/api/auth/portal/start";
export const PORTAL_LOGOUT_URL = "/api/auth/portal/logout";

export interface AdminApiOptions {
  baseUrl?: string;
  authBaseUrl?: string;
  fetchImpl?: FetchLike;
  credentials?: RequestCredentials;
}

function trimSlash(value: string): string {
  return value.endsWith("/") ? value.slice(0, -1) : value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class AdminApi {
  readonly baseUrl: string;
  readonly authBaseUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly credentials: RequestCredentials;

  constructor(options: AdminApiOptions = {}) {
    this.baseUrl = trimSlash(options.baseUrl ?? "");
    this.authBaseUrl = trimSlash(options.authBaseUrl ?? ADMIN_AUTH_DEFAULT_BASE);
    this.fetchImpl = options.fetchImpl ?? ((input, init) => fetch(input, init));
    this.credentials = options.credentials ?? "include";
  }

  private endpoint(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  async getSession(signal?: AbortSignal): Promise<AuthSession> {
    const raw = await requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url: this.endpoint("/api/auth/session"),
      method: "GET",
      credentials: this.credentials,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!isRecord(raw) || typeof raw.sub !== "string" || typeof raw.tenant_id !== "string") {
      throw new ApiError(502, "La sesión recibida del servidor es inválida.", "server", "invalid_session");
    }
    return raw as unknown as AuthSession;
  }

  /** Borrador de ingreso propio de administración; PIN-123 lo implementará en backend. */
  async staffLogin(payload: StaffLoginPayload, signal?: AbortSignal): Promise<unknown> {
    const email = payload.email.trim();
    if (email === "" || !email.includes("@")) {
      throw new ApiError(400, "Ingresa un correo electrónico válido.", "validation", "validation_error");
    }
    if (payload.password === "") {
      throw new ApiError(400, "Ingresa tu contraseña.", "validation", "validation_error");
    }
    return requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url: `${this.authBaseUrl}/login`,
      method: "POST",
      body: { email, password: payload.password },
      credentials: this.credentials,
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  async logout(): Promise<void> {
    const raw = await requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url: this.endpoint(PORTAL_LOGOUT_URL),
      method: "POST",
      credentials: this.credentials,
    });
    if (
      raw &&
      typeof raw === "object" &&
      !Array.isArray(raw) &&
      (raw as Record<string, unknown>).revoked === false
    ) {
      throw new ApiError(503, "El portal no confirmó la revocación de la sesión.", "server", "logout_not_revoked");
    }
  }

  async getOrders(signal?: AbortSignal): Promise<Order[]> {
    const raw = await requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url: this.endpoint("/api/orders"),
      method: "GET",
      credentials: this.credentials,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!Array.isArray(raw)) {
      throw new ApiError(502, "La respuesta de pedidos es inválida.", "server", "invalid_response");
    }
    return raw as Order[];
  }

  async updateOrderStatus(
    orderId: number | string,
    newStatus: OrderStatus,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url: this.endpoint("/api/orders/status"),
      method: "PUT",
      body: { order_id: orderId, new_status: newStatus },
      credentials: this.credentials,
      ...(signal !== undefined ? { signal } : {}),
    });
  }

  async verifyTruthSync(signal?: AbortSignal): Promise<TruthSyncVerification> {
    const raw = await requestJson<unknown>({
      fetchImpl: this.fetchImpl,
      url: this.endpoint("/api/truthsync/verify"),
      method: "GET",
      credentials: this.credentials,
      ...(signal !== undefined ? { signal } : {}),
    });
    if (!isRecord(raw) || typeof raw.chain_valid !== "boolean") {
      throw new ApiError(502, "La respuesta de TruthSync es inválida.", "server", "invalid_response");
    }
    return raw as unknown as TruthSyncVerification;
  }

  static describeError(error: unknown, fallback = "No se pudo completar la solicitud."): string {
    return errorMessage(error, fallback);
  }
}

export function createAdminApi(options: AdminApiOptions = {}): AdminApi {
  return new AdminApi(options);
}
