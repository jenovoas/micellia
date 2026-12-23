import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeFetch, defaultHandler, flush, jsonResponse, navigateTo, startApp } from "./helpers";

const adminHtml = readFileSync(resolve(process.cwd(), "admin.html"), "utf8");

const internalCopyPatterns: Array<[RegExp, string]> = [
    [/PIN-/i, "códigos PIN"],
    [/\bForja\b/i, "Forja"],
    [/\bIris\b/i, "Iris"],
    [/\bVera\b/i, "Vera"],
    [/\bMax\b/i, "Max"],
    [/contrato borrador/i, "«contrato borrador»"],
    [/cuando Forja active/i, "«cuando Forja active»"],
    [/pendiente PIN/i, "«pendiente PIN»"],
];

function expectNoInternalCopy(text: string, context: string): void {
    for (const [pattern, label] of internalCopyPatterns) {
        expect(pattern.test(text), `${context} no debe incluir ${label}`).toBe(false);
    }
}

describe("Textos internos fuera de la interfaz del panel", () => {
    it("el HTML estático no contiene códigos de tareas ni menciones internas", () => {
        expectNoInternalCopy(adminHtml, "admin.html");
        expect(adminHtml).not.toContain("cuando PIN-123 despliegue");
    });

    it("las vistas renderizadas no muestran códigos PIN ni menciones internas", async () => {
        const fake = createFakeFetch(defaultHandler());
        await startApp(fake);

        for (const view of ["resumen", "pedidos", "usuarios", "monitoreo", "ledger"]) {
            navigateTo(view);
            await flush();
            expectNoInternalCopy(document.body.textContent ?? "", `vista ${view}`);
        }
    });

    it("el aviso de usuarios no disponibles usa lenguaje de usuario final", async () => {
        const fake = createFakeFetch((call) => {
            if (call.url.split("?")[0] === "/api/admin/users") {
                return jsonResponse({ message: "Not Found" }, 404);
            }
            return defaultHandler()(call);
        });
        await startApp(fake);
        navigateTo("usuarios");
        await flush();

        const text = document.getElementById("users-content")?.textContent ?? "";
        expect(text).toContain("La gestión de usuarios no está disponible en este momento");
        expectNoInternalCopy(text, "aviso de usuarios");
    });

    it("el aviso de ingreso no disponible usa lenguaje de usuario final", async () => {
        const fake = createFakeFetch((call) => {
            if (call.url === "/api/admin/auth/login") {
                return jsonResponse({ message: "Not Found" }, 404);
            }
            return defaultHandler({ session: () => jsonResponse({ message: "Sesión requerida" }, 401) })(call);
        });
        await startApp(fake);

        (document.getElementById("staff-email") as HTMLInputElement).value = "equipo@micelia.cl";
        (document.getElementById("staff-password") as HTMLInputElement).value = "clave-super-segura-123";
        document.getElementById("staff-login-form")?.dispatchEvent(
            new Event("submit", { bubbles: true, cancelable: true }),
        );
        await flush();

        const text = document.getElementById("staff-login-error")?.textContent ?? "";
        expect(text).toContain("El ingreso de administración no está disponible en este momento");
        expectNoInternalCopy(text, "aviso de ingreso");
    });
});
