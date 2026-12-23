import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
    ASSET_HASH_LENGTH,
    contentHash,
    versionAssetReferences,
} from "../scripts/asset-versioning.mjs";

const dashboardRoot = resolve(process.cwd());

interface LocalAssetReference {
    url: string;
}

function listHtmlFiles(dir: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "docs") continue;
        const fullPath = join(dir, entry.name);
        if (entry.isDirectory()) files.push(...listHtmlFiles(fullPath));
        else if (entry.name.endsWith(".html")) files.push(fullPath);
    }
    return files.sort();
}

function extractAttribute(tag: string, attribute: string): string | undefined {
    const pattern = new RegExp(`(?:^|\\s)${attribute}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`, "i");
    const match = tag.match(pattern);
    return match?.[1] ?? match?.[2];
}

function isLocalUrl(url: string): boolean {
    return !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(url) && !url.startsWith("#");
}

function localAssetReferences(html: string): LocalAssetReference[] {
    const references: LocalAssetReference[] = [];
    for (const match of html.matchAll(/<(script|link)\b[^>]*>/gi)) {
        const tag = match[0];
        const tagName = match[1]?.toLowerCase();
        if (tagName === "script") {
            const src = extractAttribute(tag, "src");
            if (src && isLocalUrl(src)) references.push({ url: src });
            continue;
        }
        const rel = extractAttribute(tag, "rel") ?? "";
        if (!/\bstylesheet\b/i.test(rel)) continue;
        const href = extractAttribute(tag, "href");
        if (href && isLocalUrl(href)) references.push({ url: href });
    }
    return references;
}

describe("Versionado de assets por contenido", () => {
    it("genera un hash SHA-256 truncado determinista y cambia si cambia el contenido", () => {
        expect(ASSET_HASH_LENGTH).toBe(12);
        const expected = createHash("sha256").update("admin.js versión 1").digest("hex").slice(0, 12);
        expect(contentHash("admin.js versión 1")).toBe(expected);
        expect(contentHash("admin.js versión 1")).toBe(contentHash("admin.js versión 1"));
        expect(contentHash("admin.js versión 1")).not.toBe(contentHash("admin.js versión 2"));
        expect(contentHash(Buffer.from("admin.css versión 1"))).toHaveLength(12);
        expect(contentHash("admin.css versión 1", 10)).toHaveLength(10);
    });

    it("actualiza las referencias preservando el path exacto y es idempotente", () => {
        const html = [
            '<link rel="stylesheet" href="/public.css?v=2">',
            '<script src="admin.js" defer></script>',
            '<script src="https://cdn.example.com/admin.js"></script>',
        ].join("\n");
        const assets = {
            "/public.css": "aaaaaaaaaaaa",
            "admin.js": "bbbbbbbbbbbb",
        };
        const updated = versionAssetReferences(html, assets);
        expect(updated).toContain('href="/public.css?v=aaaaaaaaaaaa"');
        expect(updated).toContain('src="admin.js?v=bbbbbbbbbbbb"');
        expect(updated).toContain('src="https://cdn.example.com/admin.js"');
        expect(versionAssetReferences(updated, assets)).toBe(updated);

        const changed = versionAssetReferences(html, {
            ...assets,
            "/public.css": "cccccccccccc",
        });
        expect(changed).not.toBe(updated);
        expect(changed).toContain('href="/public.css?v=cccccccccccc"');
    });

    it("admin.html carga admin.js y admin.css con su hash de contenido vigente", () => {
        const adminHtml = readFileSync(join(dashboardRoot, "admin.html"), "utf8");
        const jsHash = contentHash(readFileSync(join(dashboardRoot, "admin.js")));
        const cssHash = contentHash(readFileSync(join(dashboardRoot, "admin.css")));

        expect(adminHtml).toContain(`src="admin.js?v=${jsHash}"`);
        expect(adminHtml).toContain(`href="admin.css?v=${cssHash}"`);
        expect(adminHtml).not.toMatch(/src="admin\.js"/);
        expect(adminHtml).not.toMatch(/href="admin\.css"/);
    });

    it("todas las páginas HTML referencian assets locales con hash vigente", () => {
        const htmlFiles = listHtmlFiles(dashboardRoot);
        expect(htmlFiles.length).toBeGreaterThanOrEqual(42);
        expect(htmlFiles.map((file) => relative(dashboardRoot, file))).toEqual(
            expect.arrayContaining([
                "admin.html",
                "index.html",
                "biblioteca.html",
                "dossier.html",
                "view_doc.html",
                "articulos/telemetria_s60/index.html",
            ]),
        );

        for (const htmlPath of htmlFiles) {
            const html = readFileSync(htmlPath, "utf8");
            const page = relative(dashboardRoot, htmlPath);
            for (const reference of localAssetReferences(html)) {
                const [pathname = "", query = ""] = reference.url.split("?");
                const version = new URLSearchParams(query).get("v");
                expect(version, `${page} debe versionar ${reference.url}`).toMatch(/^[0-9a-f]{12}$/);
                expect(new URLSearchParams(query).toString(), `${page} solo debe usar ?v= en ${reference.url}`).toBe(
                    `v=${version}`,
                );

                const assetPath = pathname.startsWith("/")
                    ? resolve(dashboardRoot, pathname.slice(1))
                    : resolve(dirname(htmlPath), pathname);
                const assetHash = contentHash(readFileSync(assetPath));
                expect(version, `${page} debe usar el hash vigente de ${pathname}`).toBe(assetHash);
            }
        }
    });
});
