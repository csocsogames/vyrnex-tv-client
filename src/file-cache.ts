import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { type ActivePackage, type ContentCache, DeviceClientError } from "./runtime.js";

/** Content only. Credentials never enter the cache. One atomic bundle commits all staged assets. */
export class FileContentCache implements ContentCache {
  constructor(private filename: string) {}
  async load(): Promise<ActivePackage | null> {
    try {
      if ((await stat(this.filename)).size > 64 * 1024 * 1024) throw new DeviceClientError("CACHE_TOO_LARGE");
      const stored = JSON.parse(await readFile(this.filename, "utf8"));
      if (stored.format !== 1 || !stored.assets || typeof stored.assets !== "object") throw new DeviceClientError("CACHE_INVALID");
      const assets: ActivePackage["assets"] = {};
      for (const [url, item] of Object.entries(stored.assets) as [string, { mimeType: string; base64: string }][]) {
        if (typeof item.mimeType !== "string" || typeof item.base64 !== "string") throw new DeviceClientError("CACHE_INVALID");
        assets[url] = { mimeType: item.mimeType, data: Buffer.from(item.base64, "base64") };
      }
      return { manifest: stored.manifest, assets };
    } catch (error) {
      if (error && typeof error === "object" && "code" in error && error.code === "ENOENT") return null;
      throw error;
    }
  }
  async save(value: ActivePackage): Promise<void> {
    await mkdir(path.dirname(this.filename), { recursive: true, mode: 0o700 });
    const temporary = `${this.filename}.${randomUUID()}.tmp`;
    const stored = JSON.stringify({ format: 1, manifest: value.manifest, assets: Object.fromEntries(Object.entries(value.assets).map(([url, asset]) => [url, { mimeType: asset.mimeType, base64: Buffer.from(asset.data).toString("base64") }])) });
    if (Buffer.byteLength(stored) > 64 * 1024 * 1024) throw new DeviceClientError("CACHE_TOO_LARGE");
    try {
      await writeFile(temporary, stored, { mode: 0o600, flag: "wx" });
      await rename(temporary, this.filename);
    } finally { await unlink(temporary).catch(() => {}); }
  }
}
