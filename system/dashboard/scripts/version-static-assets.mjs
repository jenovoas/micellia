import { readFile, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { contentHash, versionAssetReferences } from "./asset-versioning.mjs";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const pages = ["index.html", "biblioteca.html", "dossier.html", "view_doc.html"];

const assets = {
  "public.css": contentHash(await readFile(resolve(root, "public.css"))),
  "public.js": contentHash(await readFile(resolve(root, "public.js"))),
};

for (const page of pages) {
  const pagePath = resolve(root, page);
  const html = await readFile(pagePath, "utf8");
  const nextHtml = versionAssetReferences(html, assets);
  if (nextHtml !== html) await writeFile(pagePath, nextHtml);
}

console.log(
  `Assets públicos versionados: public.css?v=${assets["public.css"]} + public.js?v=${assets["public.js"]}`,
);
