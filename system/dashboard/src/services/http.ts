export type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

export type ApiErrorKind =
  | "network"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "validation"
  | "unavailable"
  | "server"
  | "unknown";

export class ApiError extends Error {
  readonly status: number;
  readonly kind: ApiErrorKind;
  readonly code?: string;

  constructor(status: number, message: string, kind: ApiErrorKind, code?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.kind = kind;
    this.code = code;
  }
}

export interface JsonRequestOptions {
  fetchImpl: FetchLike;
  url: string;
  method?: string;
  body?: unknown;
  signal?: AbortSignal;
  credentials?: RequestCredentials;
  headers?: Record<string, string>;
}

function errorKindForStatus(status: number): ApiErrorKind {
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 405 || status === 501) return "unavailable";
  if (status === 409) return "conflict";
  if (status === 400 || status === 422) return "validation";
  if (status === 502 || status === 503) return "server";
  if (status >= 500) return "server";
  return "unknown";
}

function extractMessage(payload: unknown, fallback: string): { message: string; code?: string } {
  if (!payload || typeof payload !== "object") return { message: fallback };
  const record = payload as Record<string, unknown>;
  const messageCandidate = record.message ?? record.error ?? record.detail;
  const codeCandidate = record.code ?? record.error;
  const message =
    typeof messageCandidate === "string" && messageCandidate.trim() !== ""
      ? messageCandidate
      : fallback;
  const code = typeof codeCandidate === "string" && codeCandidate.trim() !== "" ? codeCandidate : undefined;
  return code === undefined ? { message } : { message, code };
}

export async function requestJson<T>(options: JsonRequestOptions): Promise<T> {
  const {
    fetchImpl,
    url,
    method = "GET",
    body,
    signal,
    credentials = "include",
    headers = {},
  } = options;

  const init: RequestInit = {
    method,
    credentials,
    headers: {
      Accept: "application/json",
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  if (signal !== undefined) init.signal = signal;

  let response: Response;
  try {
    response = await fetchImpl(url, init);
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    throw new ApiError(0, "No se pudo conectar con el servidor.", "network", "network_error");
  }

  let payload: unknown = undefined;
  const contentType = response.headers?.get?.("content-type") ?? "";
  if (response.status !== 204) {
    try {
      const text = await response.text();
      if (text.trim() !== "") {
        payload = contentType.includes("json") || text.trim().startsWith("{") || text.trim().startsWith("[")
          ? JSON.parse(text)
          : text;
      }
    } catch {
      payload = undefined;
    }
  }

  if (!response.ok) {
    const fallback = response.statusText?.trim() || `HTTP ${response.status}`;
    const { message, code } = extractMessage(payload, fallback);
    throw new ApiError(response.status, message, errorKindForStatus(response.status), code);
  }

  return payload as T;
}

export function isMissingEndpoint(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 404 || error.status === 405 || error.status === 501)
  );
}

export function isServiceUnavailable(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 502 || error.status === 503 || error.kind === "network")
  );
}

export function errorMessage(error: unknown, fallback = "Ocurrió un error inesperado."): string {
  if (error instanceof Error && error.message.trim() !== "") return error.message;
  return fallback;
}
