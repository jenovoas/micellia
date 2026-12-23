import { describe, expect, it } from "vitest";
import { createFakeFetch, defaultHandler, flush, jsonResponse, startApp, testSession } from "./helpers";

function hidden(element: Element | null): boolean {
    return element?.hasAttribute("hidden") ?? false;
}

describe("Acceso y guard de sesión", () => {
    it("muestra el acceso del equipo cuando /api/auth/session responde 401", async () => {
        const fake = createFakeFetch(defaultHandler({ session: () => jsonResponse({ message: "Sesión requerida" }, 401) }));
        await startApp(fake);

        expect(hidden(document.getElementById("auth-screen"))).toBe(false);
        expect(hidden(document.getElementById("admin-shell"))).toBe(true);
        expect(hidden(document.getElementById("session-check"))).toBe(true);
        expect(document.getElementById("portal-login-link")?.getAttribute("href")).toBe("/api/auth/portal/start");
        expect(hidden(document.getElementById("auth-gate-error"))).toBe(true);
        expect(fake.calls.map((call) => call.url)).toContain("/api/auth/session");
    });

    it("explica el rechazo del portal proveniente de ?login=denied", async () => {
        const fake = createFakeFetch(defaultHandler({ session: () => jsonResponse({}, 403) }));
        await startApp(fake, { url: "/admin.html?login=denied" });

        const error = document.getElementById("auth-gate-error");
        expect(hidden(error)).toBe(false);
        expect(error?.textContent).toContain("no tiene acceso al panel");
        expect(hidden(document.getElementById("admin-shell"))).toBe(true);
    });

    it("prepara el ingreso propio y muestra un aviso claro si el servicio aún no responde", async () => {
        const fake = createFakeFetch((call) => {
            if (call.url === "/api/admin/auth/login") {
                return jsonResponse({ message: "No encontrado" }, 404);
            }
            return defaultHandler({ session: () => jsonResponse({}, 401) })(call);
        });
        await startApp(fake);

        const email = document.getElementById("staff-email") as HTMLInputElement;
        const password = document.getElementById("staff-password") as HTMLInputElement;
        email.value = "equipo@micelia.cl";
        password.value = "clave-super-segura-123";
        const form = document.getElementById("staff-login-form") as HTMLFormElement;
        form.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
        await flush();

        const loginCall = fake.calls.find((call) => call.url === "/api/admin/auth/login");
        expect(loginCall?.method).toBe("POST");
        expect(loginCall?.body).toEqual({ email: "equipo@micelia.cl", password: "clave-super-segura-123" });
        const error = document.getElementById("staff-login-error");
        expect(hidden(error)).toBe(false);
        expect(error?.textContent).toContain("El ingreso de administración no está disponible en este momento");
        expect(error?.textContent).toContain("Intenta nuevamente en unos minutos");
        expect(error?.textContent).not.toMatch(/PIN-|Forja|Iris|Vera|Max|contrato borrador/i);
        expect(password.value).toBe("");
        expect(hidden(document.getElementById("admin-shell"))).toBe(true);
        expect(document.querySelectorAll("#toast-region .toast")).toHaveLength(0);
    });

    it("entra al panel cuando el ingreso propio crea una sesión válida", async () => {
        let loggedIn = false;
        const fake = createFakeFetch((call) => {
            if (call.url === "/api/admin/auth/login") {
                loggedIn = true;
                return jsonResponse({ status: "ok" });
            }
            if (call.url === "/api/auth/session") {
                return loggedIn ? jsonResponse(testSession) : jsonResponse({}, 401);
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        expect(hidden(document.getElementById("auth-screen"))).toBe(false);

        (document.getElementById("staff-email") as HTMLInputElement).value = "equipo@micelia.cl";
        (document.getElementById("staff-password") as HTMLInputElement).value = "clave-super-segura-123";
        document.getElementById("staff-login-form")?.dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
        );
        await flush();

        expect(hidden(document.getElementById("admin-shell"))).toBe(false);
        expect(hidden(document.getElementById("auth-screen"))).toBe(true);
        expect(document.getElementById("session-name")?.textContent).toBe(testSession.email);
        expect(document.getElementById("session-meta")?.textContent).toContain("micelia");
        expect(document.querySelectorAll("#view-resumen:not([hidden])")).toHaveLength(1);
    });

    it("permite reintentar la verificación de sesión sin recargar", async () => {
        let attempts = 0;
        const fake = createFakeFetch((call) => {
            if (call.url === "/api/auth/session") {
                attempts += 1;
                return attempts === 1 ? jsonResponse({ message: "Portal no disponible" }, 503) : jsonResponse(testSession);
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        expect(document.getElementById("auth-gate-error")?.textContent).toContain("503");

        (document.getElementById("retry-session-button") as HTMLButtonElement).click();
        await flush();

        expect(hidden(document.getElementById("admin-shell"))).toBe(false);
        expect(attempts).toBe(2);
    });

    it("cierra sesión, limpia datos y vuelve al acceso", async () => {
        const fake = createFakeFetch(defaultHandler());
        await startApp(fake);
        expect(hidden(document.getElementById("admin-shell"))).toBe(false);

        (document.getElementById("logout-button") as HTMLButtonElement).click();
        await flush();

        const logout = fake.calls.find((call) => call.url === "/api/auth/portal/logout");
        expect(logout?.method).toBe("POST");
        expect(hidden(document.getElementById("admin-shell"))).toBe(true);
        expect(hidden(document.getElementById("auth-screen"))).toBe(false);
        expect(document.getElementById("overview-content")?.childElementCount).toBe(0);
        expect(document.querySelectorAll("#toast-region .toast")).toHaveLength(1);
        expect(document.getElementById("logout-failure")?.hidden).toBe(true);
    });

    it("mantiene la sesión, informa el fallo y permite reintentar si el logout no se confirma", async () => {
        let logoutAttempts = 0;
        let failLogout = true;
        const fake = createFakeFetch((call) => {
            if (call.url === "/api/auth/portal/logout") {
                logoutAttempts += 1;
                return failLogout
                    ? jsonResponse({ message: "Portal no disponible" }, 503)
                    : jsonResponse({ revoked: true });
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        expect(hidden(document.getElementById("admin-shell"))).toBe(false);

        (document.getElementById("logout-button") as HTMLButtonElement).click();
        await flush();

        const failure = document.getElementById("logout-failure") as HTMLElement;
        expect(hidden(failure)).toBe(false);
        expect(document.getElementById("logout-failure-detail")?.textContent).toContain("No se pudo cerrar la sesión");
        expect(document.getElementById("logout-failure-detail")?.textContent).toContain("sigue activa");
        expect(hidden(document.getElementById("admin-shell"))).toBe(false);
        expect(hidden(document.getElementById("auth-screen"))).toBe(true);
        expect(document.getElementById("session-name")?.textContent).toBe(testSession.email);
        expect((document.getElementById("logout-button") as HTMLButtonElement).disabled).toBe(false);
        expect(document.querySelectorAll("#toast-region .toast--success")).toHaveLength(0);
        expect(
            fake.calls.filter((call) => call.url === "/api/auth/session").length,
        ).toBeGreaterThanOrEqual(2);
        expect(document.getElementById("overview-content")?.childElementCount).toBeGreaterThan(0);

        failLogout = false;
        (document.getElementById("retry-logout-button") as HTMLButtonElement).click();
        await flush();

        expect(logoutAttempts).toBe(2);
        expect(hidden(document.getElementById("logout-failure"))).toBe(true);
        expect(hidden(document.getElementById("admin-shell"))).toBe(true);
        expect(hidden(document.getElementById("auth-screen"))).toBe(false);
        expect(document.querySelector("#toast-region")?.textContent).toContain("Sesión cerrada.");
    });

    it("pide un nuevo ingreso si el fallo de logout coincide con una sesión ya revocada", async () => {
        let sessionCalls = 0;
        const fake = createFakeFetch((call) => {
            if (call.url === "/api/auth/session") {
                sessionCalls += 1;
                return sessionCalls === 1 ? jsonResponse(testSession) : jsonResponse({ message: "Sesión cerrada" }, 401);
            }
            if (call.url === "/api/auth/portal/logout") {
                return jsonResponse({ message: "Portal caído" }, 503);
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        expect(hidden(document.getElementById("admin-shell"))).toBe(false);

        (document.getElementById("logout-button") as HTMLButtonElement).click();
        await flush();

        expect(sessionCalls).toBeGreaterThanOrEqual(2);
        expect(hidden(document.getElementById("admin-shell"))).toBe(true);
        expect(hidden(document.getElementById("auth-screen"))).toBe(false);
        expect(document.getElementById("auth-gate-error")?.textContent).toContain("ya no está activa");
        expect(document.getElementById("logout-failure")?.hidden).toBe(true);
        expect(document.querySelector("#toast-region")?.textContent ?? "").not.toContain("Sesión cerrada.");
    });
});
