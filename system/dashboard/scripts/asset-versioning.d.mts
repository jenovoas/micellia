export const ASSET_HASH_LENGTH: number;

export function contentHash(content: string | Uint8Array, length?: number): string;

export function versionAssetReferences(
  html: string,
  assets: Record<string, string>,
): string;
