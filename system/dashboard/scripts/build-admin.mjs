import { build } from "esbuild";
import { copyFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
console.log("Dashboard admin construido: admin.js + admin.css");
