import { describe, expect, it } from "vitest";
import {
    createFakeFetch,
    defaultHandler,
    flush,
    jsonResponse,
    navigateTo,
    startApp,
    testOrder,
    testSession,
    testUser,
} from "./helpers";

describe("Resumen, pedidos y ledger con datos reales", () => {
    it("calcula el resumen solo con respuestas reales y marca usuarios como pendientes", async () => {
        const orders = [
            testOrder,
            { ...testOrder, id: 18, status: "Entregado", customer_name: "Otro Cliente" },
            { ...testOrder, id: 19, status: "Procesando", customer_name: "Tercer Cliente" },
        ];
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/orders") return jsonResponse(orders);
            if (path === "/api/truthsync/verify") {
                return jsonResponse({
                    tenant_id: "micelia",
                    chain_valid: true,
                    ledger_entries: 5,
                    orders_count: 3,
                    latest_ledger_signature: "f".repeat(64),
                });
            }
            if (path === "/api/admin/users") return jsonResponse({ message: "No encontrado" }, 404);
            return defaultHandler()(call);
        });
        await startApp(fake);

        const overview = document.getElementById("overview-content")?.textContent ?? "";
        expect(overview).toContain(testSession.email);
        expect(overview).toContain("micelia");
        expect(overview).toContain("Pedidos registrados");
        expect(overview).toContain("Procesando: 2 · Entregado: 1");
        expect(overview).toContain("Íntegra");
        expect(overview).toContain("5 eventos en el ledger · 3 pedidos verificados");
        expect(overview).toContain("No disponible");
        expect(overview).toContain("La gestión de usuarios no está disponible en este momento.");
        expect(overview).not.toMatch(/PIN-|Forja|Iris|Vera|Max|contrato borrador/i);
        expect(overview).not.toContain("Usuarios de ejemplo");
    });

    it("muestra errores honestos en el resumen sin inventar métricas", async () => {
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/orders") return jsonResponse({ message: "Base de datos no disponible" }, 503);
            if (path === "/api/truthsync/verify") return jsonResponse({ message: "Sin acceso" }, 403);
            if (path === "/api/admin/users") return jsonResponse({ message: "Error interno" }, 500);
            return defaultHandler()(call);
        });
        await startApp(fake);

        const overview = document.getElementById("overview-content")?.textContent ?? "";
        expect(overview).toContain("No disponible");
        expect(overview).toContain("Base de datos no disponible");
        expect(overview).toContain("Sin acceso");
        expect(overview).toContain("Error interno");
        expect(overview).not.toContain("La gestión de usuarios no está disponible en este momento.");
    });

    it("lista pedidos reales, filtra y actualiza estado con PUT", async () => {
        let orders = [
            testOrder,
            { ...testOrder, id: 18, customer_name: "María López", status: "Entregado" },
        ];
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/orders" && call.method === "GET") return jsonResponse(orders);
            if (path === "/api/orders/status" && call.method === "PUT") {
                const body = call.body as { order_id: number; new_status: string };
                orders = orders.map((order) =>
                    order.id === body.order_id ? { ...order, status: body.new_status } : order,
                );
                return jsonResponse({ status: "success", order_id: body.order_id, new_status: body.new_status });
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("pedidos");
        await flush();

        expect(document.querySelectorAll("#orders-content tbody tr")).toHaveLength(2);
        expect(document.getElementById("orders-summary")?.textContent).toBe("2 pedidos registrados");
        expect(document.getElementById("orders-content")?.textContent).toContain("Cliente Real");

        (document.getElementById("orders-search") as HTMLInputElement).value = "maría";
        document.getElementById("orders-filter-form")?.dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
        );
        expect(document.querySelectorAll("#orders-content tbody tr")).toHaveLength(1);
        expect(document.getElementById("orders-summary")?.textContent).toBe("1 de 2 pedidos");

        (document.getElementById("orders-clear-filters") as HTMLButtonElement).click();
        expect(document.querySelectorAll("#orders-content tbody tr")).toHaveLength(2);

        const select = document.querySelector<HTMLSelectElement>('select[data-order-id="17"]');
        expect(select?.value).toBe("Procesando");
        select!.value = "En Reparto";
        select!.dispatchEvent(new Event("change", { bubbles: true }));
        await flush();

        const put = fake.calls.find((call) => call.method === "PUT" && call.url === "/api/orders/status");
        expect(put?.body).toEqual({ order_id: 17, new_status: "En Reparto" });
        expect(document.querySelector("#toast-region")?.textContent).toContain("Pedido #17 actualizado");
        const refreshed = document.querySelector<HTMLSelectElement>('select[data-order-id="17"]');
        expect(refreshed?.value).toBe("En Reparto");
    });

    it("revierte el selector y avisa si el servidor rechaza el cambio de estado", async () => {
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/orders" && call.method === "GET") return jsonResponse([testOrder]);
            if (path === "/api/orders/status") return jsonResponse({ message: "Sin permiso para despachar" }, 403);
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("pedidos");
        await flush();

        const select = document.querySelector<HTMLSelectElement>('select[data-order-id="17"]');
        select!.value = "Entregado";
        select!.dispatchEvent(new Event("change", { bubbles: true }));
        await flush();

        expect(select?.value).toBe("Procesando");
        expect(select?.disabled).toBe(false);
        expect(document.querySelector("#toast-region .toast--error")?.textContent).toContain(
            "No se pudo actualizar el pedido #17",
        );
        expect(document.querySelector("#toast-region .toast--success")).toBeNull();
    });

    it("muestra error honesto y reintento si fallan los pedidos", async () => {
        const fake = createFakeFetch((call) => {
            if (call.url === "/api/orders") return jsonResponse({ message: "Sin conexión con PostgreSQL" }, 503);
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("pedidos");
        await flush();

        expect((document.getElementById("orders-filter-form") as HTMLFormElement).hidden).toBe(true);
        expect(document.querySelector("#orders-content .notice--error")?.textContent).toContain(
            "No se pudieron cargar los pedidos",
        );
        expect(document.querySelector("#orders-content .notice--error")?.textContent).toContain("503");
        expect(document.querySelector("#orders-content tbody")).toBeNull();
        expect(document.querySelector('[data-action="retry-orders"]')).not.toBeNull();
    });

    it("escapa datos maliciosos de pedidos como texto", async () => {
        const payload = '<img src=x onerror="window.__xss=1">';
        const fake = createFakeFetch(
            defaultHandler({
                orders: () =>
                    jsonResponse([
                        {
                            ...testOrder,
                            customer_name: payload,
                            customer_email: `x${payload}@micelia.cl`,
                            items: payload,
                            signature: payload,
                        },
                    ]),
            }),
        );
        await startApp(fake);
        navigateTo("pedidos");
        await flush();

        const content = document.getElementById("orders-content");
        expect(content?.querySelector("img")).toBeNull();
        expect(content?.textContent).toContain(payload);
        expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
    });

    it("verifica el ledger, muestra discrepancia real y expone firmas sin inventar", async () => {
        const latest = "c".repeat(64);
        const fake = createFakeFetch((call) => {
            if (call.url === "/api/truthsync/verify") {
                return jsonResponse({
                    tenant_id: "micelia",
                    chain_valid: false,
                    ledger_entries: 4,
                    orders_count: 2,
                    latest_ledger_signature: latest,
                    latest_order_signature: latest,
                });
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("ledger");
        await flush();

        const content = document.getElementById("ledger-content")?.textContent ?? "";
        expect(content).toContain("Discrepancia detectada");
        expect(content).toContain("Revisa el ledger antes de continuar");
        expect(content).toContain(latest);
        const stats = new Map(
            Array.from(document.querySelectorAll("#ledger-content .ledger-stat")).map((stat) => [
                stat.querySelector(".ledger-stat__label")?.textContent ?? "",
                stat.querySelector(".ledger-stat__value")?.textContent ?? "",
            ]),
        );
        expect(stats.get("Eventos en el ledger")).toBe("4");
        expect(stats.get("Pedidos verificados")).toBe("2");
        expect(stats.get("Última firma del ledger")).toBe(latest);
        expect(stats.get("Última firma de pedido")).toBe(latest);
    });

    it("muestra el contador real de usuarios cuando el backend está disponible", async () => {
        const fake = createFakeFetch(
            defaultHandler({ users: () => jsonResponse({ users: [testUser], total: 1 }) }),
        );
        await startApp(fake);
        const overview = document.getElementById("overview-content")?.textContent ?? "";
        expect(overview).toContain("Usuarios y accesos");
        expect(overview).toContain("Cuentas registradas en micelia.");
        expect(overview).not.toMatch(/PIN-|Forja|Iris|Vera|Max|contrato borrador/i);
    });
});
