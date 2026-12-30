import { createHash } from "node:crypto";
import { z } from "zod";
import { manifestValidator } from "./manifest-validator.js";
import { assetByteLimit, bundleByteLimit } from "./limits.js";

/** What this client can do. Sent to the server while pairing and with every heartbeat. */
export const clientCapabilities = ["manifest-v2", "conditional-get", "ack", "offline-cache"];

const nullableDate = z.string().datetime({ offset: true }).nullable();
const moduleSchema = z.object({
  id: z.string(), kind: z.string(), title: z.string(), body: z.string(),
  language: z.string(), imageUrl: z.string().nullable(),
  visibleFrom: nullableDate, visibleUntil: nullableDate,
  startsAt: nullableDate, endsAt: nullableDate,
}).passthrough();
export const contentSchema = z.object({
  schemaVersion: z.literal(1),
  property: z.object({ id: z.string(), name: z.string(), languages: z.array(z.string()), logoUrl: z.string().nullable() }).passthrough(),
  // A property can have 1,000 draft modules plus a generated welcome fallback.
  modules: z.array(moduleSchema).max(1001),
  fallback: z.object({ title: z.string(), body: z.string(), rules: z.array(z.string()) }),
}).passthrough();
export const manifestSchema = z.object({
  protocol: z.literal("vyrnex-device-v2"),
  deviceId: z.string(), propertyId: z.string(), deliveryId: z.string(),
  versionId: z.string(), version: z.number().int().positive(),
  revisionChecksum: z.string().regex(/^[a-f0-9]{64}$/),
  configurationRevision: z.number().int().positive(), configuration: z.unknown(),
  content: contentSchema, checksum: z.string().regex(/^[a-f0-9]{64}$/),
  sequence: z.number().int().positive(), publishedAt: z.string().datetime({ offset: true }),
  nextPollSeconds: z.number().positive().max(3600), validUntil: nullableDate,
});
export type DeviceManifest = z.infer<typeof manifestSchema>;
export type Asset = { mimeType: string; data: Uint8Array };
export type ActivePackage = { manifest: DeviceManifest; assets: Record<string, Asset> };
export interface ContentCache {
  load(): Promise<ActivePackage | null>;
  save(value: ActivePackage): Promise<void>;
}
export class DeviceClientError extends Error {
  constructor(public code: string, public deliveryId?: string) { super(code); this.name = "DeviceClientError"; }
}

/** The device credential travels with every request, so plain HTTP is only accepted on this machine. */
export function serverBase(value: string): URL {
  let url: URL;
  try { url = new URL(value); } catch { throw new DeviceClientError("INVALID_SERVER_URL"); }
  if (url.username || url.password) throw new DeviceClientError("INVALID_SERVER_URL");
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) throw new DeviceClientError("HTTPS_REQUIRED");
  return new URL(url.origin);
}

/** Same ordered object used by the V2 server. The checksum covers the resolved payload. */
export function manifestChecksum(value: Pick<DeviceManifest, "versionId" | "version" | "configurationRevision" | "configuration" | "content">): string {
  return createHash("sha256").update(JSON.stringify({
    versionId: value.versionId, version: value.version,
    configurationRevision: value.configurationRevision, configuration: value.configuration, content: value.content,
  })).digest("hex");
}

export function validateManifest(value: unknown, deviceId: string, propertyId: string): DeviceManifest {
  // Validate without transforming/reordering nested objects: JSON key order is part of this protocol's checksum.
  const parsed = manifestSchema.safeParse(value);
  if (!parsed.success) throw new DeviceClientError("INVALID_MANIFEST");
  const manifest = value as DeviceManifest;
  if (manifest.deviceId !== deviceId || manifest.propertyId !== propertyId || manifest.content.property.id !== propertyId)
    throw new DeviceClientError("WRONG_DEVICE_SCOPE");
  if (manifest.checksum !== manifestChecksum(manifest)) throw new DeviceClientError("CHECKSUM_MISMATCH");
  return manifest;
}

export function retryDelay(failures: number, random: () => number = Math.random): number {
  const ceiling = Math.min(60000, 1000 * 2 ** Math.min(Math.max(failures - 1, 0), 6));
  return Math.round(ceiling * (0.5 + Math.min(1, Math.max(0, random())) / 2));
}

export function isStale(candidate: DeviceManifest, active: DeviceManifest): boolean {
  return candidate.sequence < active.sequence || candidate.version < active.version ||
    candidate.configurationRevision < active.configurationRevision ||
    (candidate.sequence === active.sequence && candidate.checksum !== active.checksum);
}

/** Keep a useful last-known-good screen while applying expiry even without connectivity. */
export function displayContent(manifest: DeviceManifest, now = new Date()): DeviceManifest["content"] {
  const configuration = manifest.configuration;
  const preferred = configuration && typeof configuration === "object" && !Array.isArray(configuration) && "language" in configuration
    ? configuration.language : null;
  const fallbackLanguage = typeof preferred === "string" && manifest.content.property.languages.includes(preferred)
    ? preferred : manifest.content.property.languages[0] ?? "en";
  const modules = manifest.content.modules.filter(item =>
    !(item.visibleFrom && new Date(item.visibleFrom) > now) &&
    !(item.visibleUntil && new Date(item.visibleUntil) <= now) &&
    !(item.kind === "EVENT" && item.endsAt && new Date(item.endsAt) <= now));
  if (!modules.some(item => item.kind === "WELCOME")) modules.unshift({
    id: "fallback-welcome", kind: "WELCOME", title: manifest.content.fallback.title,
    body: manifest.content.fallback.body, language: fallbackLanguage,
    imageUrl: null, visibleFrom: null, visibleUntil: null, startsAt: null, endsAt: null,
  });
  return { ...manifest.content, modules };
}

async function readBounded(response: Response, limit: number): Promise<Uint8Array> {
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > limit) { await reader.cancel(); throw new DeviceClientError("RESPONSE_TOO_LARGE"); }
    parts.push(value);
  }
  const data = new Uint8Array(size);
  let position = 0;
  for (const part of parts) { data.set(part, position); position += part.byteLength; }
  return data;
}

export function validateAsset(asset: Asset): void {
  const bytes = asset.data;
  const png = bytes.length >= 24 && Buffer.from(bytes.subarray(0, 8)).equals(Buffer.from([137,80,78,71,13,10,26,10]));
  const jpeg = bytes.length >= 4 && bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  const webp = bytes.length >= 16 && Buffer.from(bytes.subarray(0,4)).toString() === "RIFF" && Buffer.from(bytes.subarray(8,12)).toString() === "WEBP";
  if (bytes.length > assetByteLimit || !(asset.mimeType === "image/png" && png || asset.mimeType === "image/jpeg" && jpeg || asset.mimeType === "image/webp" && webp))
    throw new DeviceClientError("INVALID_ASSET");
}

export function assetUrls(manifest: DeviceManifest): string[] {
  return [...new Set([manifest.content.property.logoUrl, ...manifest.content.modules.map(item => item.imageUrl)].filter((v): v is string => Boolean(v)))];
}

export type DeviceRuntimeOptions = {
  baseURL: string; credential: string; deviceId: string; propertyId: string;
  fetch?: typeof fetch; cache?: ContentCache; timeoutMs?: number;
  /** Reported in heartbeats, for example "lobby-player/1.4". */
  appVersion?: string;
  /** Called after a rotation. Store the new credential: the old one stops working at once. */
  onCredential?: (credential: string) => void | Promise<void>;
};
export type PollResult = { status: "ACTIVATED" | "UNCHANGED" | "STALE_IGNORED"; manifest: DeviceManifest };
export class DeviceRuntime {
  readonly base: URL;
  private activeValue: ActivePackage | null = null;
  private activation: Promise<unknown> = Promise.resolve();
  private acknowledgedChecksum: string | null = null;
  constructor(private options: DeviceRuntimeOptions) { this.base = serverBase(options.baseURL); }

  get active(): ActivePackage | null { return this.activeValue; }
  async restore(): Promise<boolean> {
    if (!this.options.cache) return false;
    try {
      const value = await this.options.cache.load();
      if (!value) return false;
      validateManifest(value.manifest, this.options.deviceId, this.options.propertyId);
      for (const url of assetUrls(value.manifest)) {
        this.assetURL(url);
        if (!value.assets[url]) throw new DeviceClientError("CACHE_INCOMPLETE");
        validateAsset(value.assets[url]);
      }
      this.activeValue = value;
      return true;
    } catch { return false; }
  }

  private assetURL(value: string): URL {
    const url = new URL(value, this.base);
    // A manifest can never make the device send its credential to another host.
    if (url.origin !== this.base.origin || url.username || url.password || url.search || url.hash ||
      !url.pathname.startsWith(`/api/v1/properties/${this.options.propertyId}/media/`))
      throw new DeviceClientError("UNSUPPORTED_ASSET_ORIGIN");
    return url;
  }

  private async fetch(path: string | URL, init: RequestInit = {}): Promise<Response> {
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${this.options.credential}`);
    const url = new URL(path, this.base);
    if (url.origin !== this.base.origin) throw new DeviceClientError("WRONG_DEVICE_SCOPE");
    try {
      return await (this.options.fetch ?? fetch)(url, { ...init, headers, redirect: "error", signal: AbortSignal.timeout(this.options.timeoutMs ?? 10000) });
    } catch { throw new DeviceClientError("NETWORK_UNAVAILABLE"); }
  }

  private async post(path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await this.fetch(`/api/v2/devices/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (!response.ok) throw new DeviceClientError(`HTTP_${response.status}`);
    try {
      const result = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBounded(response, 65536)));
      if (!result.data || typeof result.data !== "object") throw new Error("invalid envelope");
      return result.data;
    } catch { throw new DeviceClientError("INVALID_RESPONSE"); }
  }

  async heartbeat(error: string | null = null): Promise<void> {
    const result = await this.post("heartbeat", { appVersion: this.options.appVersion ?? "vyrnex-tv-client/0.1.0", capabilities: clientCapabilities, error });
    if (result.rotateCredential === true) await this.rotateCredential();
  }
  async rotateCredential(): Promise<void> {
    const result = await this.post("rotate", {});
    if (typeof result.credential !== "string" || result.credential.length < 32 || result.credential.length > 300)
      throw new DeviceClientError("INVALID_ROTATION_RESPONSE");
    this.options.credential = result.credential;
    await this.options.onCredential?.(result.credential);
  }
  async failure(deliveryId: string, code: string): Promise<void> { await this.post("failure", { deliveryId, code }); }
  private async acknowledge(manifest: DeviceManifest): Promise<void> {
    await this.post("acknowledge", { deliveryId: manifest.deliveryId, checksum: manifest.checksum, configurationRevision: manifest.configurationRevision, sequence: manifest.sequence });
    this.acknowledgedChecksum = `${manifest.sequence}:${manifest.checksum}`;
  }

  async poll(): Promise<PollResult> {
    const headers: Record<string, string> = {};
    if (this.activeValue) headers["if-none-match"] = manifestValidator(this.activeValue.manifest);
    const response = await this.fetch("/api/v2/devices/manifest", { headers });
    if (response.status === 304) {
      if (!this.activeValue) throw new DeviceClientError("CACHE_MISS");
      const current = this.activeValue.manifest;
      if (this.acknowledgedChecksum !== `${current.sequence}:${current.checksum}`) await this.acknowledge(current);
      return { status: "UNCHANGED", manifest: current };
    }
    if (!response.ok) throw new DeviceClientError(`HTTP_${response.status}`);
    let envelope: { data?: unknown };
    try { envelope = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(await readBounded(response, 16 * 1024 * 1024))); }
    catch (error) { throw error instanceof DeviceClientError ? error : new DeviceClientError("INVALID_MANIFEST"); }
    let candidate: DeviceManifest;
    try { candidate = validateManifest(envelope.data, this.options.deviceId, this.options.propertyId); }
    catch (error) {
      const offered = envelope.data && typeof envelope.data === "object" && "deliveryId" in envelope.data ? envelope.data.deliveryId : undefined;
      if (error instanceof DeviceClientError && typeof offered === "string" && offered.length <= 100) error.deliveryId = offered;
      throw error;
    }
    // Activation is serialized even if callers issue concurrent requests; delayed packets cannot rewrite disk state.
    const operation = this.activation.then(async (): Promise<PollResult> => {
      if (this.activeValue && isStale(candidate, this.activeValue.manifest)) return { status: "STALE_IGNORED", manifest: this.activeValue.manifest };
      const assets: Record<string, Asset> = {};
      let total = 0;
      for (const url of assetUrls(candidate)) {
        const target = this.assetURL(url);
        const previous = this.activeValue?.assets[url];
        if (previous) assets[url] = previous;
        else {
          const assetResponse = await this.fetch(target);
          if (!assetResponse.ok) throw new DeviceClientError("ASSET_UNAVAILABLE");
          const asset = { mimeType: assetResponse.headers.get("content-type")?.split(";", 1)[0] ?? "", data: await readBounded(assetResponse, assetByteLimit) };
          validateAsset(asset);
          assets[url] = asset;
        }
        total += assets[url].data.byteLength;
        if (total > bundleByteLimit) throw new DeviceClientError("ASSET_CACHE_LIMIT");
      }
      const packageValue = { manifest: candidate, assets };
      // Never expose a new revision with only some assets downloaded or an incomplete persistent cache.
      await this.options.cache?.save(packageValue);
      this.activeValue = packageValue;
      await this.acknowledge(candidate);
      return { status: "ACTIVATED", manifest: candidate };
    });
    this.activation = operation.catch(() => {});
    return operation.catch(error => {
      if (error instanceof DeviceClientError) { error.deliveryId ??= candidate.deliveryId; throw error; }
      throw new DeviceClientError("ACTIVATION_FAILED", candidate.deliveryId);
    });
  }
}
