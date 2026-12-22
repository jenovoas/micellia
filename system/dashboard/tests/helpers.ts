import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach } from "vitest";
import type { AdminApp } from "../src/admin/app";
import { AdminApp as AdminAppClass } from "../src/admin/app";
import type { FetchLike } from "../src/services/http";

const adminHtml = readFileSync(resolve(process.cwd(), "admin.html"), "utf8");
const createdApps: AdminApp[] = [];

afterEach(() => {
    for (const app of createdApps.splice(0)) app.destroy();
});

export interface FetchCall {
    url: string;
    method: string;
    body: unknown;
    headers: HeadersInit | undefined;
    credentials: RequestCredentials | undefined;
}

export interface FakeFetch {
    fetchImpl: FetchLike;
    calls: FetchCall[];
    setHandler(handler: FakeHandler): void;
}

export type FakeHandler = (call: FetchCall) => Response | Promise<Response>;

export function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { "Content-Type": "application/json" },
    });
}

export function emptyResponse(status = 204): Response {
    return new Response(null, { status });
}

export function createFakeFetch(handler: FakeHandler): FakeFetch {
    const calls: FetchCall[] = [];
    let currentHandler = handler;
    const fetchImpl: FetchLike = async (input, init = {}) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        let body: unknown = undefined;
        if (typeof init.body === "string") {
            try {
                body = JSON.parse(init.body);
            } catch {
                body = init.body;
            }
        }
        const call: FetchCall = {
            url,
            method: init.method ?? "GET",
            body,
            headers: init.headers,
            credentials: init.credentials,
        };
        calls.push(call);
        return currentHandler(call);
    };
    return {
        fetchImpl,
        calls,
        setHandler(next: FakeHandler) {
            currentHandler = next;
        },
    };
}

export function installDialogPolyfill(): void {
    const proto = HTMLDialogElement.prototype as unknown as {
        showModal?: () => void;
        close?: () => void;
        open?: boolean;
    };
    if (typeof proto.showModal !== "function") {
        proto.showModal = function showModal(this: HTMLDialogElement) {
            this.setAttribute("open", "");
            this.dispatchEvent(new Event("open"));
        };
    }
    if (typeof proto.close !== "function") {
        proto.close = function close(this: HTMLDialogElement) {
            if (!this.hasAttribute("open")) return;
            this.removeAttribute("open");
            this.dispatchEvent(new Event("close"));
        };
    }
    if (!Object.getOwnPropertyDescriptor(proto, "open")) {
        Object.defineProperty(proto, "open", {
            get(this: HTMLDialogElement) {
                return this.hasAttribute("open");
            },
            set(this: HTMLDialogElement, value: boolean) {
                if (value) this.setAttribute("open", "");
                else this.removeAttribute("open");
            },
            configurable: true,
        });
    }
}

export function mountAdminDom(): void {
    installDialogPolyfill();
    const parsed = new DOMParser().parseFromString(adminHtml, "text/html");
    for (const script of parsed.body.querySelectorAll("script")) script.remove();
    document.body.replaceChildren(...Array.from(parsed.body.childNodes));
    document.title = "Administración · Micelia";
    history.replaceState(null, "", "/admin.html");
}

export function navigateTo(view: string): void {
    history.replaceState(null, "", `/admin.html#${view}`);
    window.dispatchEvent(new HashChangeEvent("hashchange"));
}

export async function flush(): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
}

export async function startApp(
    fakeFetch: FakeFetch,
    options: { webSocketFactory?: (url: string) => WebSocket | null; url?: string } = {},
): Promise<AdminApp> {
    mountAdminDom();
    if (options.url) history.replaceState(null, "", options.url);
    const app = new AdminAppClass(document, {
        fetchImpl: fakeFetch.fetchImpl,
        webSocketFactory: options.webSocketFactory ?? (() => null),
    });
    await app.start();
    await flush();
    createdApps.push(app);
    return app;
}

export const testSession = {
    authenticated: true,
    sub: "usr-001",
    email: "equipo@micelia.cl",
    role: "client",
    profile: "employee",
    tenant_id: "micelia",
    is_machine: false,
};

export const testOrder = {
    id: 17,
    timestamp: "2026-12-22T12:00:00Z",
    customer_name: "Cliente Real",
    customer_email: "cliente@example.cl",
    items: "Pack Adulto Mayor 500 g x1",
    total_amount: 12990,
    status: "Procesando",
    signature: "a".repeat(64),
};

export const testUser = {
    id: "u-1",
    email: "ana@micelia.cl",
    name: "Ana Pérez",
    role: "employee",
    active: true,
    last_login_at: "2026-12-21T10:30:00Z",
};

export function defaultHandler(overrides: {
    session?: () => Response;
    orders?: () => Response;
    truth?: () => Response;
    users?: () => Response;
} = {}): FakeHandler {
    return (call) => {
        const path = call.url.split("?")[0] ?? call.url;
        if (path === "/api/auth/session") {
            return overrides.session ? overrides.session() : jsonResponse(testSession);
        }
        if (path === "/api/orders" && call.method === "GET") {
            return overrides.orders ? overrides.orders() : jsonResponse([]);
        }
        if (path === "/api/truthsync/verify") {
            return overrides.truth
                ? overrides.truth()
                : jsonResponse({
                      tenant_id: "micelia",
                      chain_valid: true,
                      ledger_entries: 0,
                      orders_count: 0,
                      latest_ledger_signature: null,
                      latest_order_signature: null,
                  });
        }
        if (path === "/api/auth/portal/logout") {
            return jsonResponse({ revoked: true });
        }
        if (path === "/api/admin/users" && call.method === "GET") {
            return overrides.users ? overrides.users() : jsonResponse({ users: [] });
        }
        return jsonResponse({ message: "No encontrado" }, 404);
    };
}
