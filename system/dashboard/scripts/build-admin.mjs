import { build } from "esbuild";
import { copyFile, readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contentHash, versionAssetReferences } from "./asset-versioning.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

await build({
  entryPoints: [resolve(root, "src/admin/main.ts")],
  outfile: resolve(root, "admin.js"),
  bundle: true,
  format: "iife",
  target: ["es2020"],
  platform: "browser",
  charset: "utf8",
  legalComments: "none",
  banner: {
    js: "/* Generado por scripts/build-admin.mjs desde src/admin y src/services. No editar a mano. */",
  },
  logLevel: "info",
});

await copyFile(resolve(root, "src/admin/styles.css"), resolve(root, "admin.css"));

const assets = {
  "admin.js": contentHash(await readFile(resolve(root, "admin.js"))),
  "admin.css": contentHash(await readFile(resolve(root, "admin.css"))),
};
const adminHtmlPath = resolve(root, "admin.html");
const adminHtml = await readFile(adminHtmlPath, "utf8");
const nextAdminHtml = versionAssetReferences(adminHtml, assets);
if (nextAdminHtml !== adminHtml) await writeFile(adminHtmlPath, nextAdminHtml);

console.log(
  `Dashboard admin construido: admin.js?v=${assets["admin.js"]} + admin.css?v=${assets["admin.css"]}`,
);
