import { describe, expect, it } from "vitest";
import { createFakeFetch, defaultHandler, flush, jsonResponse, navigateTo, startApp, testUser } from "./helpers";

const secondUser = {
    id: "u-2",
    email: "luis@micelia.cl",
    name: "Luis Soto",
    role: "technician",
    active: false,
    last_login_at: null,
};

function queryOf(url: string): URLSearchParams {
    return new URL(url, "http://localhost").searchParams;
}

function fill(id: string, value: string): void {
    (document.getElementById(id) as HTMLInputElement).value = value;
}

function submit(id: string): void {
    document.getElementById(id)?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
}

describe("Módulo Usuarios y accesos", () => {
    it("muestra un estado honesto de PIN-123 cuando el backend responde 404, sin filas ni toasts falsos", async () => {
        const fake = createFakeFetch((call) => {
            if (call.url.split("?")[0] === "/api/admin/users") {
                return jsonResponse({ message: "Not Found" }, 404);
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        const content = document.getElementById("users-content");
        expect(content?.querySelector(".notice--pending")).not.toBeNull();
        const text = content?.textContent ?? "";
        expect(text).toContain("PIN-123");
        expect(text).toContain("HTTP 404");
        expect(text).toContain("No hay usuarios de ejemplo");
        expect(content?.querySelectorAll("tbody tr")).toHaveLength(0);
        expect(content?.textContent).not.toContain("@micelia.cl");
        expect((document.getElementById("users-filter-form") as HTMLFormElement).hidden).toBe(true);
        expect((document.getElementById("btn-new-user") as HTMLButtonElement).hidden).toBe(true);
        expect(document.querySelectorAll("#toast-region .toast")).toHaveLength(0);

        const retry = document.querySelector<HTMLButtonElement>('[data-action="retry-users"]');
        expect(retry).not.toBeNull();
        const callsBefore = fake.calls.filter((call) => call.url.split("?")[0] === "/api/admin/users").length;
        retry?.click();
        await flush();
        const callsAfter = fake.calls.filter((call) => call.url.split("?")[0] === "/api/admin/users").length;
        expect(callsAfter).toBe(callsBefore + 1);

        const details = content?.querySelector(".notice__details");
        expect(details?.textContent).toContain("GET /api/admin/users");
        expect(details?.textContent).toContain("PATCH /api/admin/users/:id");
    });

    it("distingue el estado vacío real del estado pendiente", async () => {
        const fake = createFakeFetch(defaultHandler({ users: () => jsonResponse({ users: [] }) }));
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        const content = document.getElementById("users-content");
        expect(content?.textContent).toContain("Aún no hay usuarios en esta organización.");
        expect(content?.querySelector(".notice--pending")).toBeNull();
        const createFirst = content?.querySelector<HTMLButtonElement>('[data-action="open-create-user"]');
        expect(createFirst).not.toBeNull();
        createFirst?.click();
        expect(document.getElementById("user-modal")?.hasAttribute("open")).toBe(true);
        const temporaryRadio = document.querySelector<HTMLInputElement>(
            'input[name="create-access-mode"][value="temporary"]',
        );
        expect(temporaryRadio?.checked).toBe(true);
        expect((document.getElementById("create-password-field") as HTMLElement).hidden).toBe(false);
    });

    it("lista usuarios reales, filtra contra el contrato y limpia filtros", async () => {
        const allUsers = [testUser, secondUser];
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/admin/users") {
                const params = queryOf(call.url);
                const search = params.get("search")?.toLowerCase();
                const role = params.get("role");
                const status = params.get("status");
                const users = allUsers.filter((user) => {
                    if (search && !`${user.name} ${user.email}`.toLowerCase().includes(search)) return false;
                    if (role && user.role !== role) return false;
                    if (status === "active" && !user.active) return false;
                    if (status === "inactive" && user.active) return false;
                    return true;
                });
                return jsonResponse({ users, total: users.length });
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        expect(document.querySelectorAll("#users-content tbody tr")).toHaveLength(2);
        expect(document.getElementById("users-summary")?.textContent).toBe("2 usuarios");
        expect(document.getElementById("users-content")?.textContent).toContain("Ana Pérez");
        expect(document.getElementById("users-content")?.textContent).toContain("luis@micelia.cl");
        expect((document.getElementById("users-filter-form") as HTMLFormElement).hidden).toBe(false);
        expect((document.getElementById("btn-new-user") as HTMLButtonElement).hidden).toBe(false);

        fill("users-search", "ana");
        (document.getElementById("users-role-filter") as HTMLSelectElement).value = "employee";
        submit("users-filter-form");
        await flush();
        const filteredCall = fake.calls.filter((call) => call.url.startsWith("/api/admin/users?")).at(-1);
        expect(filteredCall?.url).toBe("/api/admin/users?search=ana&role=employee");
        expect(document.querySelectorAll("#users-content tbody tr")).toHaveLength(1);
        expect(document.querySelector("#users-content tbody")?.textContent).toContain("Ana Pérez");

        (document.getElementById("users-clear-filters") as HTMLButtonElement).click();
        await flush();
        expect(fake.calls.at(-1)?.url).toBe("/api/admin/users");
        expect(document.querySelectorAll("#users-content tbody tr")).toHaveLength(2);
        expect((document.getElementById("users-search") as HTMLInputElement).value).toBe("");
    });

    it("crea un usuario con invitación y refresca la lista real", async () => {
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/admin/users" && call.method === "POST") {
                return jsonResponse({ user: { ...testUser, id: "u-3", email: "nuevo@micelia.cl", name: "Nuevo" }, invitation_sent: true }, 201);
            }
            if (path === "/api/admin/users" && call.method === "GET") {
                return jsonResponse({ users: [testUser] });
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        (document.getElementById("btn-new-user") as HTMLButtonElement).click();
        const dialog = document.getElementById("user-modal");
        expect(dialog?.hasAttribute("open")).toBe(true);
        fill("create-user-name", "Nuevo Usuario");
        fill("create-user-email", "nuevo@micelia.cl");
        (document.getElementById("create-user-role") as HTMLSelectElement).value = "technician";
        const invitationRadio = document.querySelector<HTMLInputElement>(
            'input[name="create-access-mode"][value="invitation"]',
        );
        invitationRadio!.checked = true;
        invitationRadio!.dispatchEvent(new Event("change", { bubbles: true }));
        expect((document.getElementById("create-password-field") as HTMLElement).hidden).toBe(true);
        submit("create-user-form");
        await flush();

        const createCall = fake.calls.find((call) => call.method === "POST" && call.url === "/api/admin/users");
        expect(createCall?.body).toEqual({
            name: "Nuevo Usuario",
            email: "nuevo@micelia.cl",
            role: "technician",
            send_invitation: true,
        });
        expect(dialog?.hasAttribute("open")).toBe(false);
        expect(document.querySelectorAll("#toast-region .toast--success")).toHaveLength(1);
        expect(document.querySelector("#toast-region")?.textContent).toContain("nuevo@micelia.cl");
        const getCalls = fake.calls.filter((call) => call.method === "GET" && call.url.startsWith("/api/admin/users"));
        expect(getCalls.length).toBeGreaterThanOrEqual(2);
    });

    it("valida y envía contraseña temporal al crear, y conserva el modal ante error 409", async () => {
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/admin/users" && call.method === "POST") {
                return jsonResponse({ message: "El correo ya está registrado" }, 409);
            }
            if (path === "/api/admin/users") return jsonResponse({ users: [testUser] });
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        (document.getElementById("btn-new-user") as HTMLButtonElement).click();
        fill("create-user-name", "Otra Persona");
        fill("create-user-email", "ana@micelia.cl");
        const tempRadio = document.querySelector<HTMLInputElement>('input[name="create-access-mode"][value="temporary"]');
        tempRadio!.checked = true;
        tempRadio!.dispatchEvent(new Event("change", { bubbles: true }));
        expect((document.getElementById("create-password-field") as HTMLElement).hidden).toBe(false);

        fill("create-user-password", "corta");
        submit("create-user-form");
        await flush();
        expect(document.getElementById("create-user-password-error")?.hidden).toBe(false);
        expect(fake.calls.some((call) => call.method === "POST" && call.url === "/api/admin/users")).toBe(false);

        fill("create-user-password", "clave-temporal-123");
        submit("create-user-form");
        await flush();

        const createCall = fake.calls.find((call) => call.method === "POST" && call.url === "/api/admin/users");
        expect(createCall?.body).toEqual({
            name: "Otra Persona",
            email: "ana@micelia.cl",
            role: "employee",
            send_invitation: false,
            password: "clave-temporal-123",
        });
        const dialog = document.getElementById("user-modal");
        expect(dialog?.hasAttribute("open")).toBe(true);
        expect(document.getElementById("create-user-alert")?.textContent).toContain("Ya existe un usuario");
        expect(document.querySelectorAll("#toast-region .toast--success")).toHaveLength(0);
    });

    it("edita rol/estado con PATCH y restablece contraseña con POST", async () => {
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/admin/users/u-1" && call.method === "PATCH") {
                return jsonResponse({ user: { ...testUser, role: "admin", active: false } });
            }
            if (path === "/api/admin/users/u-1/reset-password" && call.method === "POST") {
                return jsonResponse({ user_id: "u-1", mode: "temporary", status: "updated" });
            }
            if (path === "/api/admin/users") return jsonResponse({ users: [testUser] });
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        const editButton = document.querySelector<HTMLButtonElement>('[data-action="edit-user"][data-user-id="u-1"]');
        editButton?.click();
        const editDialog = document.getElementById("edit-user-modal");
        expect(editDialog?.hasAttribute("open")).toBe(true);
        expect(document.getElementById("edit-user-email")?.textContent).toBe("ana@micelia.cl");
        (document.getElementById("edit-user-role") as HTMLSelectElement).value = "admin";
        (document.getElementById("edit-user-active") as HTMLInputElement).checked = false;
        submit("edit-user-form");
        await flush();

        const patchCall = fake.calls.find((call) => call.method === "PATCH" && call.url === "/api/admin/users/u-1");
        expect(patchCall?.body).toEqual({ role: "admin", active: false });
        expect(editDialog?.hasAttribute("open")).toBe(false);
        expect(document.querySelector("#toast-region")?.textContent).toContain("Cambios guardados");

        const resetButton = document.querySelector<HTMLButtonElement>(
            '[data-action="reset-user-password"][data-user-id="u-1"]',
        );
        resetButton?.click();
        const resetDialog = document.getElementById("reset-password-modal");
        expect(resetDialog?.hasAttribute("open")).toBe(true);
        const tempMode = document.querySelector<HTMLInputElement>('input[name="reset-mode"][value="temporary"]');
        tempMode!.checked = true;
        tempMode!.dispatchEvent(new Event("change", { bubbles: true }));
        expect(document.getElementById("reset-password-submit")?.textContent).toBe("Guardar contraseña");
        fill("reset-password-value", "nueva-clave-1234");
        submit("reset-password-form");
        await flush();

        const resetCall = fake.calls.find((call) => call.url === "/api/admin/users/u-1/reset-password");
        expect(resetCall?.method).toBe("POST");
        expect(resetCall?.body).toEqual({ mode: "temporary", temporary_password: "nueva-clave-1234" });
        expect(resetDialog?.hasAttribute("open")).toBe(false);
        expect(document.querySelector("#toast-region")?.textContent).toContain("Contraseña temporal actualizada");
    });

    it("avisa que no hubo correo y abre contraseña temporal directa para el usuario creado", async () => {
        const created = { ...testUser, id: "u-3", email: "nuevo@micelia.cl", name: "Nuevo Usuario" };
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/admin/users" && call.method === "POST") {
                return jsonResponse({ user: created, invitation_sent: false }, 201);
            }
            if (path === "/api/admin/users/u-3/reset-password" && call.method === "POST") {
                return jsonResponse({ user_id: "u-3", mode: "temporary", status: "updated" });
            }
            if (path === "/api/admin/users" && call.method === "GET") {
                return jsonResponse({ users: [testUser, created] });
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        (document.getElementById("btn-new-user") as HTMLButtonElement).click();
        fill("create-user-name", "Nuevo Usuario");
        fill("create-user-email", "nuevo@micelia.cl");
        (document.getElementById("create-user-role") as HTMLSelectElement).value = "technician";
        const invitationRadio = document.querySelector<HTMLInputElement>(
            'input[name="create-access-mode"][value="invitation"]',
        );
        invitationRadio!.checked = true;
        invitationRadio!.dispatchEvent(new Event("change", { bubbles: true }));
        submit("create-user-form");
        await flush();

        const createCall = fake.calls.find((call) => call.method === "POST" && call.url === "/api/admin/users");
        expect(createCall?.body).toEqual({
            name: "Nuevo Usuario",
            email: "nuevo@micelia.cl",
            role: "technician",
            send_invitation: true,
        });
        expect(document.querySelectorAll("#toast-region .toast--success")).toHaveLength(0);
        const status = document.getElementById("users-action-status");
        expect(status?.hidden).toBe(false);
        expect(status?.getAttribute("role")).toBe("status");
        expect(status?.textContent).toContain("Correo no disponible: usa una contraseña temporal");
        expect(status?.textContent).toContain("sin correo enviado");
        expect(status?.textContent).toContain("nuevo@micelia.cl");

        const directAction = status?.querySelector<HTMLButtonElement>(
            '[data-action="assign-temporary-password"][data-user-id="u-3"]',
        );
        expect(directAction).not.toBeNull();
        directAction?.click();
        const resetDialog = document.getElementById("reset-password-modal");
        expect(resetDialog?.hasAttribute("open")).toBe(true);
        expect(document.getElementById("reset-user-email")?.textContent).toBe("nuevo@micelia.cl");
        const temporaryRadio = document.querySelector<HTMLInputElement>(
            'input[name="reset-mode"][value="temporary"]',
        );
        expect(temporaryRadio?.checked).toBe(true);
        expect((document.getElementById("reset-password-field") as HTMLElement).hidden).toBe(false);
        expect(document.getElementById("reset-password-submit")?.textContent).toBe("Guardar contraseña");
        expect(document.activeElement).toBe(document.getElementById("reset-password-value"));

        fill("reset-password-value", "clave-temporal-1234");
        submit("reset-password-form");
        await flush();

        const resetCall = fake.calls.find((call) => call.url === "/api/admin/users/u-3/reset-password");
        expect(resetCall?.body).toEqual({ mode: "temporary", temporary_password: "clave-temporal-1234" });
        expect(resetDialog?.hasAttribute("open")).toBe(false);
        expect(document.querySelector("#toast-region")?.textContent).toContain("Contraseña temporal actualizada");
        expect(status?.hidden).toBe(true);
    });

    it("ante pending_delivery no muestra éxito de correo y cambia a contraseña temporal en el mismo diálogo", async () => {
        const fake = createFakeFetch((call) => {
            const path = call.url.split("?")[0];
            if (path === "/api/admin/users/u-1/reset-password" && call.method === "POST") {
                const body = call.body as { mode?: string };
                if (body.mode === "email") {
                    return jsonResponse({ user_id: "u-1", mode: "email", status: "pending_delivery" });
                }
                return jsonResponse({ user_id: "u-1", mode: "temporary", status: "updated" });
            }
            if (path === "/api/admin/users") return jsonResponse({ users: [testUser] });
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        document
            .querySelector<HTMLButtonElement>('[data-action="reset-user-password"][data-user-id="u-1"]')
            ?.click();
        const resetDialog = document.getElementById("reset-password-modal");
        expect(resetDialog?.hasAttribute("open")).toBe(true);
        submit("reset-password-form");
        await flush();

        expect(fake.calls.find((call) => call.url === "/api/admin/users/u-1/reset-password")?.body).toEqual({
            mode: "email",
        });
        expect(resetDialog?.hasAttribute("open")).toBe(true);
        expect(document.querySelectorAll("#toast-region .toast--success")).toHaveLength(0);
        const status = document.getElementById("reset-password-status");
        expect(status?.hidden).toBe(false);
        expect(status?.getAttribute("role")).toBe("status");
        expect(status?.textContent).toContain("Correo no disponible: usa una contraseña temporal");
        const temporaryRadio = document.querySelector<HTMLInputElement>(
            'input[name="reset-mode"][value="temporary"]',
        );
        expect(temporaryRadio?.checked).toBe(true);
        expect((document.getElementById("reset-password-field") as HTMLElement).hidden).toBe(false);
        expect(document.getElementById("reset-password-submit")?.textContent).toBe("Guardar contraseña");
        expect(document.activeElement).toBe(document.getElementById("reset-password-value"));

        fill("reset-password-value", "nueva-clave-1234");
        submit("reset-password-form");
        await flush();

        const resetCalls = fake.calls.filter((call) => call.url === "/api/admin/users/u-1/reset-password");
        expect(resetCalls).toHaveLength(2);
        expect(resetCalls[1]?.body).toEqual({ mode: "temporary", temporary_password: "nueva-clave-1234" });
        expect(resetDialog?.hasAttribute("open")).toBe(false);
        expect(document.querySelector("#toast-region")?.textContent).toContain("Contraseña temporal actualizada");
    });

    it("escapa nombres y correos maliciosos como texto", async () => {
        const payload = '<img src=x onerror="window.__xss=1">&"\'';
        const fake = createFakeFetch(
            defaultHandler({
                users: () =>
                    jsonResponse({
                        users: [{ ...testUser, name: payload, email: `x${payload}@micelia.cl` }],
                    }),
            }),
        );
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        const content = document.getElementById("users-content");
        expect(content?.querySelector("img")).toBeNull();
        expect(content?.textContent).toContain(payload);
        expect((window as unknown as { __xss?: number }).__xss).toBeUndefined();
    });
});
