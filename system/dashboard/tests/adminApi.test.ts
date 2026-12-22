import { describe, expect, it } from "vitest";
import { AdminApi } from "../src/services/adminApi";
import { ApiError } from "../src/services/http";
import { createFakeFetch, jsonResponse, testOrder, testSession } from "./helpers";

describe("AdminApi", () => {
    it("lee la sesión real de /api/auth/session", async () => {
        const fake = createFakeFetch(() => jsonResponse(testSession));
        const api = new AdminApi({ fetchImpl: fake.fetchImpl });

        await expect(api.getSession()).resolves.toEqual(testSession);
        expect(fake.calls[0]?.url).toBe("/api/auth/session");
        expect(fake.calls[0]?.method).toBe("GET");
        expect(fake.calls[0]?.credentials).toBe("include");
    });

    it("rechaza sesiones inválidas y propaga 401", async () => {
        const fakeInvalid = createFakeFetch(() => jsonResponse({ authenticated: true }));
        const apiInvalid = new AdminApi({ fetchImpl: fakeInvalid.fetchImpl });
        await expect(apiInvalid.getSession()).rejects.toMatchObject({ status: 502 });

        const fake401 = createFakeFetch(() => jsonResponse({ message: "Sesión requerida" }, 401));
        const api401 = new AdminApi({ fetchImpl: fake401.fetchImpl });
        const error = await api401.getSession().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(401);
    });

    it("envía el borrador de ingreso propio a /api/admin/auth/login", async () => {
        const fake = createFakeFetch(() => jsonResponse({ status: "ok" }));
        const api = new AdminApi({ fetchImpl: fake.fetchImpl });

        await api.staffLogin({ email: " equipo@micelia.cl ", password: "secreto-largo-123" });

        expect(fake.calls[0]?.url).toBe("/api/admin/auth/login");
        expect(fake.calls[0]?.method).toBe("POST");
        expect(fake.calls[0]?.body).toEqual({
            email: "equipo@micelia.cl",
            password: "secreto-largo-123",
        });
    });

    it("valida localmente el ingreso propio", async () => {
        const fake = createFakeFetch(() => jsonResponse({}));
        const api = new AdminApi({ fetchImpl: fake.fetchImpl });
        await expect(api.staffLogin({ email: "mal", password: "x" })).rejects.toMatchObject({
            kind: "validation",
        });
        expect(fake.calls).toHaveLength(0);
    });

    it("consulta pedidos, actualiza estado y verifica TruthSync", async () => {
        const fake = createFakeFetch((call) => {
            if (call.url === "/api/orders") return jsonResponse([testOrder]);
            if (call.url === "/api/orders/status") {
                return jsonResponse({ status: "success", order_id: 17, new_status: "Entregado" });
            }
            if (call.url === "/api/truthsync/verify") {
                return jsonResponse({
                    tenant_id: "micelia",
                    chain_valid: true,
                    ledger_entries: 2,
                    orders_count: 1,
                    latest_ledger_signature: "b".repeat(64),
                });
            }
            return jsonResponse({}, 404);
        });
        const api = new AdminApi({ fetchImpl: fake.fetchImpl });

        await expect(api.getOrders()).resolves.toEqual([testOrder]);
        await api.updateOrderStatus(17, "Entregado");
        expect(fake.calls[1]?.method).toBe("PUT");
        expect(fake.calls[1]?.url).toBe("/api/orders/status");
        expect(fake.calls[1]?.body).toEqual({ order_id: 17, new_status: "Entregado" });

        const truth = await api.verifyTruthSync();
        expect(truth.chain_valid).toBe(true);
        expect(truth.ledger_entries).toBe(2);
    });

    it("cierra sesión con POST /api/auth/portal/logout", async () => {
        const fake = createFakeFetch(() => jsonResponse({ revoked: true }));
        const api = new AdminApi({ fetchImpl: fake.fetchImpl });
        await api.logout();
        expect(fake.calls[0]?.method).toBe("POST");
        expect(fake.calls[0]?.url).toBe("/api/auth/portal/logout");
    });

    it("trata revoked=false como fallo de logout", async () => {
        const fake = createFakeFetch(() => jsonResponse({ revoked: false }));
        const api = new AdminApi({ fetchImpl: fake.fetchImpl });
        const error = await api.logout().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(503);
        expect((error as ApiError).code).toBe("logout_not_revoked");
    });
});
