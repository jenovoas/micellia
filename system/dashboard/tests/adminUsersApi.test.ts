import { describe, expect, it } from "vitest";
import {
    ADMIN_USERS_DEFAULT_BASE,
    AdminUsersApi,
    type AdminUser,
    type CreateUserPayload,
} from "../src/services/adminUsersApi";
import { ApiError, isMissingEndpoint, isServiceUnavailable } from "../src/services/http";
import { createFakeFetch, jsonResponse } from "./helpers";

const ana: AdminUser = {
    id: "u-1",
    email: "ana@micelia.cl",
    name: "Ana Pérez",
    role: "employee",
    active: true,
    last_login_at: null,
};

describe("AdminUsersApi · listado", () => {
    it("consulta el contrato GET /api/admin/users con filtros codificados", async () => {
        const fake = createFakeFetch(() => jsonResponse({ users: [ana], total: 1 }));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });

        const result = await api.listUsers({
            search: "ana pérez",
            role: "employee",
            status: "active",
        });

        expect(api.baseUrl).toBe(ADMIN_USERS_DEFAULT_BASE);
        expect(result).toEqual({ users: [ana], total: 1 });
        expect(fake.calls).toHaveLength(1);
        expect(fake.calls[0]?.method).toBe("GET");
        expect(fake.calls[0]?.credentials).toBe("include");
        expect(fake.calls[0]?.url).toBe(
            "/api/admin/users?search=ana+p%C3%A9rez&role=employee&status=active",
        );
    });

    it("omite filtros vacíos y admite base configurable", async () => {
        const fake = createFakeFetch(() => jsonResponse({ users: [] }));
        const api = new AdminUsersApi({
            baseUrl: "/api/users/",
            fetchImpl: fake.fetchImpl,
        });

        await api.listUsers({ search: "  ", role: "", status: "" });

        expect(fake.calls[0]?.url).toBe("/api/users");
    });

    it("normaliza respuestas con arreglo directo o sin total", async () => {
        const fake = createFakeFetch(() => jsonResponse([ana]));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });

        await expect(api.listUsers()).resolves.toEqual({ users: [ana] });
    });

    it("clasifica 404/405/501 como endpoint pendiente y 503 como servicio no disponible", async () => {
        for (const status of [404, 405, 501]) {
            const fake = createFakeFetch(() => jsonResponse({ message: "No implementado" }, status));
            const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });
            const error = await api.listUsers().catch((caught: unknown) => caught);
            expect(error).toBeInstanceOf(ApiError);
            expect((error as ApiError).status).toBe(status);
            expect(isMissingEndpoint(error)).toBe(true);
            expect(AdminUsersApi.isPendingBackend(error)).toBe(true);
        }

        const fake503 = createFakeFetch(() => jsonResponse({ message: "Sin servicio" }, 503));
        const api503 = new AdminUsersApi({ fetchImpl: fake503.fetchImpl });
        const error503 = await api503.listUsers().catch((caught: unknown) => caught);
        expect(error503).toBeInstanceOf(ApiError);
        expect(isServiceUnavailable(error503)).toBe(true);
        expect(isMissingEndpoint(error503)).toBe(false);
    });

    it("convierte fallos de red en ApiError de tipo network", async () => {
        const api = new AdminUsersApi({
            fetchImpl: async () => {
                throw new TypeError("Failed to fetch");
            },
        });
        const error = await api.listUsers().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(0);
        expect((error as ApiError).kind).toBe("network");
    });

    it("rechaza listados con forma inválida", async () => {
        const fake = createFakeFetch(() => jsonResponse({ users: "no" }));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });
        const error = await api.listUsers().catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(502);
    });
});

describe("AdminUsersApi · altas, edición y contraseña", () => {
    it("valida localmente antes de llamar al servidor", async () => {
        const fake = createFakeFetch(() => jsonResponse({ user: ana }, 201));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });

        const invalid: CreateUserPayload[] = [
            { email: "no-es-correo", name: "Ana", role: "employee", send_invitation: true },
            { email: "ana@micelia.cl", name: "  ", role: "employee", send_invitation: true },
            {
                email: "ana@micelia.cl",
                name: "Ana",
                role: "employee",
                send_invitation: false,
                password: "corta",
            },
        ];
        for (const payload of invalid) {
            const error = await api.createUser(payload).catch((caught: unknown) => caught);
            expect(error).toBeInstanceOf(ApiError);
            expect((error as ApiError).kind).toBe("validation");
        }
        expect(fake.calls).toHaveLength(0);
    });

    it("envía POST de creación con invitación sin contraseña y sin afirmar envío", async () => {
        const fake = createFakeFetch(() => jsonResponse({ user: ana, invitation_sent: false }, 201));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });

        const result = await api.createUser({
            name: " Ana Pérez ",
            email: " ana@micelia.cl ",
            role: "employee",
            send_invitation: true,
        });

        expect(result).toEqual({ user: ana, invitation_sent: false });
        expect(fake.calls[0]?.method).toBe("POST");
        expect(fake.calls[0]?.url).toBe("/api/admin/users");
        expect(fake.calls[0]?.body).toEqual({
            name: "Ana Pérez",
            email: "ana@micelia.cl",
            role: "employee",
            send_invitation: true,
        });
    });

    it("conserva invitation_sent false cuando el backend no envió correo", async () => {
        const fake = createFakeFetch(() => jsonResponse({ user: ana, invitation_sent: false }, 201));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });

        const result = await api.createUser({
            name: "Ana Pérez",
            email: "ana@micelia.cl",
            role: "employee",
            send_invitation: true,
        });

        expect(result).toEqual({ user: ana, invitation_sent: false });
        expect(fake.calls[0]?.body).toEqual({
            name: "Ana Pérez",
            email: "ana@micelia.cl",
            role: "employee",
            send_invitation: true,
        });
    });

    it("envía contraseña temporal cuando no hay invitación", async () => {
        const fake = createFakeFetch(() => jsonResponse({ user: ana }, 201));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });
        const result = await api.createUser({
            name: "Ana Pérez",
            email: "ana@micelia.cl",
            role: "technician",
            send_invitation: false,
            password: "una-clave-larga-123",
        });
        expect(result.invitation_sent).toBe(false);
        expect(fake.calls[0]?.body).toEqual({
            name: "Ana Pérez",
            email: "ana@micelia.cl",
            role: "technician",
            send_invitation: false,
            password: "una-clave-larga-123",
        });
    });

    it("reporta conflicto 409 con mensaje del servidor", async () => {
        const fake = createFakeFetch(() =>
            jsonResponse({ message: "El correo ya está registrado", code: "email_taken" }, 409),
        );
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });
        const error = await api
            .createUser({
                name: "Ana",
                email: "ana@micelia.cl",
                role: "employee",
                send_invitation: true,
            })
            .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).status).toBe(409);
        expect((error as ApiError).message).toBe("El correo ya está registrado");
        expect((error as ApiError).code).toBe("email_taken");
    });

    it("actualiza con PATCH /api/admin/users/:id y codifica el id", async () => {
        const fake = createFakeFetch(() => jsonResponse({ user: { ...ana, role: "admin", active: false } }));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });

        const result = await api.updateUser("u/1", { role: "admin", active: false });

        expect(result.user.role).toBe("admin");
        expect(fake.calls[0]?.method).toBe("PATCH");
        expect(fake.calls[0]?.url).toBe("/api/admin/users/u%2F1");
        expect(fake.calls[0]?.body).toEqual({ role: "admin", active: false });
    });

    it("rechaza PATCH vacío sin llamar al servidor", async () => {
        const fake = createFakeFetch(() => jsonResponse({ user: ana }));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });
        const error = await api.updateUser("u-1", {}).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).kind).toBe("validation");
        expect(fake.calls).toHaveLength(0);
    });

    it("restablece con modo email y modo temporal, incluido 204", async () => {
        const fake = createFakeFetch((call) => {
            if (call.body && (call.body as { mode?: string }).mode === "email") {
                return jsonResponse({ user_id: "u-1", mode: "email", status: "pending_delivery" });
            }
            return new Response(null, { status: 204 });
        });
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });

        const emailResult = await api.resetPassword("u-1", { mode: "email" });
        expect(emailResult).toEqual({ user_id: "u-1", mode: "email", status: "pending_delivery" });
        expect(fake.calls[0]?.url).toBe("/api/admin/users/u-1/reset-password");
        expect(fake.calls[0]?.body).toEqual({ mode: "email" });

        const temporaryResult = await api.resetPassword("u-1", {
            mode: "temporary",
            temporary_password: "clave-temporal-1234",
        });
        expect(temporaryResult).toEqual({ user_id: "u-1", mode: "temporary", status: "updated" });
        expect(fake.calls[1]?.body).toEqual({
            mode: "temporary",
            temporary_password: "clave-temporal-1234",
        });
    });

    it("conserva status pending_delivery al restablecer por correo sin envío real", async () => {
        const fake = createFakeFetch(() =>
            jsonResponse({ user_id: "u-1", mode: "email", status: "pending_delivery" }),
        );
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });

        const result = await api.resetPassword("u-1", { mode: "email" });

        expect(result).toEqual({ user_id: "u-1", mode: "email", status: "pending_delivery" });
        expect(fake.calls[0]?.body).toEqual({ mode: "email" });
    });

    it("rechaza contraseña temporal corta", async () => {
        const fake = createFakeFetch(() => jsonResponse({}));
        const api = new AdminUsersApi({ fetchImpl: fake.fetchImpl });
        const error = await api
            .resetPassword("u-1", { mode: "temporary", temporary_password: "123" })
            .catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(ApiError);
        expect((error as ApiError).kind).toBe("validation");
        expect(fake.calls).toHaveLength(0);
    });
});
