import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createFakeFetch, defaultHandler, flush, mountAdminDom, startApp, testUser } from "./helpers";

const adminHtml = readFileSync(resolve(process.cwd(), "admin.html"), "utf8");
const adminCss = readFileSync(resolve(process.cwd(), "src/admin/styles.css"), "utf8");

function relativeLuminance(hex: string): number {
    const clean = hex.replace("#", "");
    const channels = [0, 2, 4].map((offset) => parseInt(clean.slice(offset, offset + 2), 16) / 255);
    const linear = channels.map((channel) =>
        channel <= 0.03928 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
    );
    const [r = 0, g = 0, b = 0] = linear;
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(foreground: string, background: string): number {
    const a = relativeLuminance(foreground);
    const b = relativeLuminance(background);
    const lighter = Math.max(a, b);
    const darker = Math.min(a, b);
    return (lighter + 0.05) / (darker + 0.05);
}

function parseHtml(): Document {
    return new DOMParser().parseFromString(adminHtml, "text/html");
}

describe("Accesibilidad estática del panel", () => {
    it("declara idioma, viewport con zoom y estructura de landmarks", () => {
        const doc = parseHtml();
        expect(doc.documentElement.getAttribute("lang")).toBe("es");
        const viewport = doc.querySelector('meta[name="viewport"]')?.getAttribute("content") ?? "";
        expect(viewport).toContain("width=device-width");
        expect(viewport).not.toContain("user-scalable=no");
        expect(viewport).not.toContain("maximum-scale=1");

        const skip = doc.querySelector("a.skip-link");
        expect(skip?.getAttribute("href")).toBe("#contenido");
        expect(doc.querySelector("main#contenido")?.getAttribute("tabindex")).toBe("-1");
        const sidebarNav = doc.querySelector("#admin-sidebar nav");
        expect(sidebarNav?.getAttribute("aria-labelledby")).toBe("nav-section-label");
        expect(doc.getElementById("nav-section-label")?.textContent).toBeTruthy();
        expect(doc.querySelector("aside#admin-sidebar")?.getAttribute("aria-label")).toBeTruthy();
        expect(doc.querySelectorAll("[data-view-link]")).toHaveLength(5);
    });

    it("etiqueta todos los campos y botones, sin handlers inline ni credenciales embebidas", () => {
        const doc = parseHtml();
        doc.querySelectorAll("input, select, textarea").forEach((field) => {
            if (field.getAttribute("type") === "hidden") return;
            const element = field as HTMLInputElement;
            const hasLabel = (element.labels?.length ?? 0) > 0 || field.hasAttribute("aria-label");
            expect(hasLabel, `Campo sin etiqueta: #${field.id || field.getAttribute("name") || field.tagName}`).toBe(true);
        });
        doc.querySelectorAll("button").forEach((button) => {
            const hasName = button.textContent?.trim() || button.getAttribute("aria-label");
            expect(Boolean(hasName), `Botón sin nombre accesible: ${button.outerHTML}`).toBe(true);
        });
        doc.querySelectorAll("dialog").forEach((dialog) => {
            const labelledBy = dialog.getAttribute("aria-labelledby");
            expect(labelledBy).toBeTruthy();
            expect(doc.getElementById(labelledBy ?? "")).not.toBeNull();
            expect(dialog.querySelector('[data-close-dialog][aria-label]')).not.toBeNull();
        });

        expect(adminHtml).not.toMatch(/\son[a-z]+\s*=/i);
        expect(adminHtml).not.toMatch(/\sstyle\s*=/i);
        expect(adminHtml).not.toMatch(/javascript:/i);
        doc.querySelectorAll('input[type="password"]').forEach((input) => {
            expect(input.getAttribute("value")).toBeNull();
        });
        expect(adminHtml).not.toMatch(/maria\.angelica|cristian\.novoa|jaime\.novoa/i);
        expect(adminHtml).not.toMatch(/@micelia\.cl/i);
    });

    it("define foco visible, objetivos táctiles de 44px, movimiento reducido y transiciones de vista", () => {
        expect(adminCss).toContain(":focus-visible");
        expect(adminCss).toMatch(/outline:\s*3px solid/);
        expect(adminCss).toContain("prefers-reduced-motion: reduce");
        expect(adminCss).toContain("prefers-reduced-motion: no-preference");
        expect(adminCss).toMatch(/min-height:\s*(44|46|48)px/);
        expect(adminCss).toMatch(/width:\s*44px/);
        expect(adminCss).toMatch(/height:\s*44px/);
        expect(adminCss).toContain("view-transition-name");
        expect(adminCss).toContain("::view-transition-new(admin-view)");
        expect(adminCss).toContain("::backdrop");
        expect(adminCss).toContain("overflow-wrap: anywhere");
    });

    it("mantiene contraste WCAG AA en pares de texto principales", () => {
        expect(contrast("#142019", "#f5f1ea")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#142019", "#fffdf8")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#56655a", "#f5f1ea")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#56655a", "#fffdf8")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#faf7f1", "#1b2e21")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#c3b59f", "#102118")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#f1e2c8", "#102118")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#1c5131", "#e7f1e8")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#7c261f", "#fbeae7")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#67460f", "#fbf2df")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#5d1f19", "#faf7f1")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#6d5836", "#fffdf8")).toBeGreaterThanOrEqual(4.5);
        expect(contrast("#2f6746", "#fbf9f4")).toBeGreaterThanOrEqual(4.5);
    });
});

describe("Interacción accesible del shell", () => {
    it("abre el drawer móvil con foco atrapado, lo cierra con Escape y devuelve el foco", async () => {
        Object.defineProperty(window, "innerWidth", { value: 390, configurable: true, writable: true });
        const fake = createFakeFetch(defaultHandler());
        await startApp(fake);

        const toggle = document.getElementById("mobile-menu-toggle") as HTMLButtonElement;
        const sidebar = document.getElementById("admin-sidebar") as HTMLElement;
        const scrim = document.getElementById("nav-scrim") as HTMLElement;
        toggle.click();

        expect(sidebar.classList.contains("is-open")).toBe(true);
        expect(toggle.getAttribute("aria-expanded")).toBe("true");
        expect(scrim.hidden).toBe(false);
        const firstNavLink = sidebar.querySelector(".nav__link");
        expect(document.activeElement).toBe(firstNavLink);

        const logout = document.getElementById("logout-button") as HTMLButtonElement;
        logout.focus();
        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true }));
        const firstFocusable = sidebar.querySelector<HTMLElement>('a[href], button:not([disabled])');
        expect(document.activeElement).toBe(firstFocusable);

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true }));
        expect(document.activeElement).toBe(logout);

        document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
        expect(sidebar.classList.contains("is-open")).toBe(false);
        expect(toggle.getAttribute("aria-expanded")).toBe("false");
        expect(scrim.hidden).toBe(true);
        expect(document.activeElement).toBe(toggle);
    });

    it("cierra el menú al elegir una sección y mantiene aria-current", async () => {
        Object.defineProperty(window, "innerWidth", { value: 390, configurable: true, writable: true });
        const fake = createFakeFetch(defaultHandler());
        await startApp(fake);

        (document.getElementById("mobile-menu-toggle") as HTMLButtonElement).click();
        const pedidosLink = document.querySelector<HTMLAnchorElement>('[data-view-link="pedidos"]')!;
        pedidosLink.click();
        history.replaceState(null, "", "/admin.html#pedidos");
        window.dispatchEvent(new HashChangeEvent("hashchange"));
        await flush();

        expect(document.getElementById("admin-sidebar")?.classList.contains("is-open")).toBe(false);
        expect(pedidosLink.getAttribute("aria-current")).toBe("page");
        expect(document.getElementById("view-pedidos")?.hidden).toBe(false);
        expect(document.getElementById("view-resumen")?.hidden).toBe(true);
        expect(document.title).toContain("Pedidos");
    });

    it("enfoca el formulario al abrir un diálogo y devuelve el foco al cerrarlo", async () => {
        const fake = createFakeFetch(defaultHandler({ users: () => new Response(JSON.stringify({ users: [testUser] }), { status: 200, headers: { "Content-Type": "application/json" } }) }));
        await startApp(fake);
        history.replaceState(null, "", "/admin.html#usuarios");
        window.dispatchEvent(new HashChangeEvent("hashchange"));
        await flush();

        const editButton = document.querySelector<HTMLButtonElement>('[data-action="edit-user"]')!;
        editButton.focus();
        editButton.click();
        const dialog = document.getElementById("edit-user-modal") as HTMLDialogElement;
        expect(dialog.hasAttribute("open")).toBe(true);
        expect(document.activeElement).toBe(document.getElementById("edit-user-role"));

        (dialog.querySelector("[data-close-dialog]") as HTMLButtonElement).click();
        expect(dialog.hasAttribute("open")).toBe(false);
        expect(document.activeElement).toBe(editButton);
    });

    it("mantiene el HTML estático del panel sin restos de la maqueta anterior", () => {
        expect(adminHtml).not.toContain("Asignaciones y Tareas");
        expect(adminHtml).not.toContain("Predicciones (ML)");
        expect(adminHtml).not.toContain("micelia_tasks_v2");
        mountAdminDom();
        expect(document.querySelectorAll("tbody tr")).toHaveLength(0);
    });
});
