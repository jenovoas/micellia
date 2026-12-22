import { describe, expect, it } from "vitest";
import { createFakeFetch, defaultHandler, flush, jsonResponse, navigateTo, startApp, testOrder } from "./helpers";

class FakeSocket {
    readyState = 0;
    sent: string[] = [];
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    onerror: ((event: Event) => void) | null = null;

    constructor(readonly url: string) {}

    send(data: string): void {
        this.sent.push(data);
    }

    close(): void {
        this.readyState = 3;
    }

    open(): void {
        this.readyState = 1;
        this.onopen?.(new Event("open"));
    }

    emit(payload: unknown): void {
        this.onmessage?.({ data: JSON.stringify(payload) } as MessageEvent);
    }
}

describe("Monitoreo en tiempo real", () => {
    it("actualiza telemetría S60 y estado solo con mensajes reales del WebSocket", async () => {
        const sockets: FakeSocket[] = [];
        const fake = createFakeFetch(defaultHandler());
        await startApp(fake, {
            webSocketFactory: (url) => {
                const socket = new FakeSocket(url);
                sockets.push(socket);
                return socket as unknown as WebSocket;
            },
        });
        expect(sockets).toHaveLength(1);
        const socket = sockets[0]!;
        expect(socket.url).toBe("ws://localhost:3000/ws");

        navigateTo("monitoreo");
        expect(document.getElementById("ws-status")?.textContent).toBe("Conectando…");
        expect(document.getElementById("temp-float")?.textContent).toBe("Sin datos");

        socket.open();
        expect(document.getElementById("ws-status")?.textContent).toBe("Conexión activa");

        socket.emit({
            cell_id: "cell-01",
            temp_raw: 20 * 216000,
            hum_raw: 90 * 216000,
            co2_raw: 800 * 216000,
            current_state: "FRUCTIFICACION",
        });

        expect(document.getElementById("temp-float")?.textContent).toBe("20.00 °C");
        expect(document.getElementById("temp-s60")?.textContent).toBe("20° 0' 0\" 0'''");
        expect(document.getElementById("hum-float")?.textContent).toBe("90.00 %");
        expect(document.getElementById("co2-float")?.textContent).toBe("800 ppm");
        expect(document.getElementById("current-state-badge")?.textContent).toBe("Fructificación");
        expect(document.getElementById("btn-next-state")?.textContent).toBe("Avanzar a Cosecha");
        const steps = document.querySelectorAll(".timeline-step");
        expect(steps[3]?.classList.contains("is-active")).toBe(true);
        expect(steps[0]?.classList.contains("is-done")).toBe(true);

        (document.getElementById("btn-next-state") as HTMLButtonElement).click();
        expect(socket.sent).toEqual([JSON.stringify({ action: "next_state" })]);
        expect(document.getElementById("log-viewport")?.textContent).toContain("Estado de cámara");

        socket.readyState = 3;
        (document.getElementById("btn-trigger-alert") as HTMLButtonElement).click();
        expect(document.getElementById("log-viewport")?.textContent).toContain(
            "Sin conexión con Cortex: no se aplicó ningún cambio.",
        );
    });

    it("invalida la caché de pedidos cuando llegan eventos en otras vistas y recarga al volver", async () => {
        let orders = [testOrder];
        let socket: FakeSocket | null = null;
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/orders" && call.method === "GET") return jsonResponse(orders);
            if (path === "/api/truthsync/verify") {
                return jsonResponse({
                    tenant_id: "micelia",
                    chain_valid: true,
                    ledger_entries: orders.length,
                    orders_count: orders.length,
                });
            }
            if (path === "/api/admin/users" && call.method === "GET") return jsonResponse({ users: [] });
            return defaultHandler()(call);
        });
        await startApp(fake, {
            webSocketFactory: (url) => {
                socket = new FakeSocket(url);
                return socket as unknown as WebSocket;
            },
        });
        socket!.open();
        const orderCalls = (): number =>
            fake.calls.filter((call) => call.method === "GET" && call.url.split("?")[0] === "/api/orders").length;

        navigateTo("monitoreo");
        await flush();
        const initialCalls = orderCalls();

        orders = [
            { ...testOrder, status: "Entregado" },
            { ...testOrder, id: 18, customer_name: "Cliente Nuevo", status: "Procesando" },
        ];
        socket!.emit({ type: "order", customer_name: "Cliente Nuevo", total_amount: 12990 });
        await flush();
        expect(orderCalls()).toBe(initialCalls);

        navigateTo("pedidos");
        await flush();
        expect(orderCalls()).toBe(initialCalls + 1);
        expect(document.getElementById("orders-content")?.textContent).toContain("Cliente Nuevo");
        expect(document.querySelector<HTMLSelectElement>('select[data-order-id="17"]')?.value).toBe("Entregado");

        navigateTo("usuarios");
        await flush();
        const afterFirstRefresh = orderCalls();
        orders = [
            { ...testOrder, status: "Cosechando" },
            { ...testOrder, id: 18, customer_name: "Cliente Nuevo", status: "Entregado" },
        ];
        socket!.emit({ type: "order_status_update", order_id: 17, new_status: "Cosechando" });
        await flush();
        expect(orderCalls()).toBe(afterFirstRefresh);

        navigateTo("pedidos");
        await flush();
        expect(orderCalls()).toBe(afterFirstRefresh + 1);
        expect(document.querySelector<HTMLSelectElement>('select[data-order-id="17"]')?.value).toBe("Cosechando");
    });

    it("cambia de bitácora con clic y teclado sin perder accesibilidad", async () => {
        const fake = createFakeFetch(defaultHandler());
        await startApp(fake, { webSocketFactory: () => null });
        navigateTo("monitoreo");
        await flush();

        const obs = document.getElementById("tab-obs") as HTMLButtonElement;
        const sec = document.getElementById("tab-sec") as HTMLButtonElement;
        expect(obs.getAttribute("aria-selected")).toBe("true");
        expect(sec.getAttribute("aria-selected")).toBe("false");

        sec.click();
        expect(sec.getAttribute("aria-selected")).toBe("true");
        expect(sec.tabIndex).toBe(0);
        expect(obs.tabIndex).toBe(-1);
        expect(document.getElementById("log-viewport")?.textContent).toContain("Sin registros en esta sesión.");

        document.querySelector(".tab-buttons")?.dispatchEvent(
            new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }),
        );
        expect(obs.getAttribute("aria-selected")).toBe("true");
        expect(document.activeElement).toBe(obs);
    });
});
