import { createHash } from "node:crypto";

export const ASSET_HASH_LENGTH = 12;

/**
 * Calcula un hash determinista basado en el contenido real de un asset.
 * @param {string | Uint8Array} content
 * @param {number} [length]
 * @returns {string}
 */
export function contentHash(content, length = ASSET_HASH_LENGTH) {
  if (typeof content !== "string" && !ArrayBuffer.isView(content)) {
    throw new TypeError("contentHash requiere un string o un Uint8Array");
  }
  if (!Number.isInteger(length) || length < 1 || length > 64) {
    throw new RangeError("length debe ser un entero entre 1 y 64");
  }
  return createHash("sha256").update(content).digest("hex").slice(0, length);
}

/**
 * Actualiza las referencias locales `src`/`href` de los assets indicados
 * para que apunten a `<path>?v=<hash>`, preservando el path exacto.
 * @param {string} html
 * @param {Record<string, string>} assets
 * @returns {string}
 */
export function versionAssetReferences(html, assets) {
  let result = html;
  for (const [assetPath, hash] of Object.entries(assets)) {
    if (!/^[0-9a-f]+$/.test(hash)) {
      throw new Error(`Hash inválido para ${assetPath}: ${hash}`);
    }
    const escapedPath = assetPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`((?:src|href)=(["']))${escapedPath}(?:\\?[^"']*)?(\\2)`, "g");
    result = result.replace(
      pattern,
      (_match, prefix, quote) => `${prefix}${assetPath}?v=${hash}${quote}`,
    );
  }
  return result;
}
