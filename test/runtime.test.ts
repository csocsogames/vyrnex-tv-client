import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, rmdir, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type ActivePackage, type ContentCache, type DeviceManifest,
  DeviceRuntime, FileContentCache, clientCapabilities, displayContent, manifestChecksum, manifestValidator, retryDelay, serverBase,
} from "../src/index.js";

function manifest(version = 1, sequence = version): DeviceManifest {
  const value = {
    protocol: "vyrnex-device-v2" as const, deviceId: "test-tv", propertyId: "test-property",
    deliveryId: `delivery-${version}`, versionId: `version-${version}`, version,
    revisionChecksum: "a".repeat(64), configurationRevision: 1, configuration: {},
    sequence, publishedAt: "2026-11-01T12:00:00.000Z", nextPollSeconds: 30, validUntil: null,
    content: {
      schemaVersion: 1 as const,
      property: { id: "test-property", name: "Test hotel", languages: ["en"], logoUrl: null },
      modules: [{ id: "welcome", kind: "WELCOME", title: `Welcome ${version}`, body: "Reception can assist.", language: "en", imageUrl: null, visibleFrom: null, visibleUntil: null, startsAt: null, endsAt: null }],
      fallback: { title: "Welcome", body: "Please contact reception.", rules: [] },
    },
    checksum: "",
  };
  value.checksum = manifestChecksum(value);
  return value;
}
const json = (value: unknown, status = 200) => new Response(JSON.stringify({ data: value }), { status, headers: { "content-type": "application/json" } });
function runtime(fetcher: typeof fetch, cache?: ContentCache) {
  return new DeviceRuntime({ baseURL: "http://localhost:3000", credential: "test-only-credential", deviceId: "test-tv", propertyId: "test-property", fetch: fetcher, cache });
}
function memoryCache(initial: ActivePackage | null = null): ContentCache & { value: ActivePackage | null } {
  return { value: initial, async load() { return this.value; }, async save(value) { this.value = value; } };
}

describe("device runtime", () => {
  it("requires HTTPS away from this machine and never accepts credentials embedded in a URL", () => {
    expect(serverBase("https://tv.hotel.example/some/path").href).toBe("https://tv.hotel.example/");
    expect(serverBase("http://localhost:3000").origin).toBe("http://localhost:3000");
    expect(() => serverBase("http://tv.hotel.example")).toThrow("HTTPS_REQUIRED");
    expect(() => serverBase("https://user:password@tv.hotel.example")).toThrow("INVALID_SERVER_URL");
    expect(() => serverBase("file:///some-file")).toThrow("HTTPS_REQUIRED");
    expect(() => serverBase("not a url")).toThrow("INVALID_SERVER_URL");
  });

  it("reports its version and capabilities in heartbeats", async () => {
    const bodies: unknown[] = [];
    const client = new DeviceRuntime({
      baseURL: "https://tv.hotel.example", credential: "test-only-credential", deviceId: "test-tv", propertyId: "test-property",
      appVersion: "lobby-player/1.4", fetch: async (_url, init) => { bodies.push(JSON.parse(String(init?.body))); return json({}); },
    });
    await client.heartbeat();
    await client.heartbeat("CHECKSUM_MISMATCH");
    expect(bodies).toEqual([
      { appVersion: "lobby-player/1.4", capabilities: clientCapabilities, error: null },
      { appVersion: "lobby-player/1.4", capabilities: clientCapabilities, error: "CHECKSUM_MISMATCH" },
    ]);
  });

  it("validates real checksums, stages content, and only then acknowledges the offered revision", async () => {
    const received: unknown[] = [];
    const cache = memoryCache();
    const client = runtime(async (url, init) => {
      if (String(url).endsWith("/manifest")) return json(manifest());
      expect(cache.value?.manifest.version).toBe(1);
      received.push(JSON.parse(String(init?.body)));
      return json({ accepted: true });
    }, cache);
    expect((await client.poll()).status).toBe("ACTIVATED");
    expect(received).toEqual([{ deliveryId: "delivery-1", checksum: manifest().checksum, configurationRevision: 1, sequence: 1 }]);
  });

  it("uses conditional GET without downloading an unchanged manifest or fabricating another acknowledgment", async () => {
    let polls = 0;
    let acks = 0;
    const client = runtime(async (url, init) => {
      if (!String(url).endsWith("/manifest")) { acks++; return json({ accepted: true }); }
      if (polls++ === 0) return json(manifest());
      expect(new Headers(init?.headers).get("if-none-match")).toBe(manifestValidator(manifest()));
      return new Response(null, { status: 304 });
    });
    await client.poll();
    expect((await client.poll()).status).toBe("UNCHANGED");
    expect(acks).toBe(1);
  });

  it("fetches and acknowledges a new receipt sequence even when its content checksum is unchanged", async () => {
    let offered = manifest();
    const acknowledgments: unknown[] = [];
    const client = runtime(async (url, init) => {
      if (String(url).endsWith("/manifest")) {
        if (new Headers(init?.headers).get("if-none-match") === manifestValidator(offered)) return new Response(null, { status: 304 });
        return json(offered);
      }
      acknowledgments.push(JSON.parse(String(init?.body)));
      return json({ accepted: true });
    });
    await client.poll();
    const previousChecksum = offered.checksum;
    offered = { ...offered, sequence: 2 };
    expect(offered.checksum).toBe(previousChecksum);
    expect((await client.poll()).status).toBe("ACTIVATED");
    expect(client.active?.manifest.sequence).toBe(2);
    expect(acknowledgments).toEqual([
      expect.objectContaining({ sequence: 1 }), expect.objectContaining({ sequence: 2 }),
    ]);
    expect((await client.poll()).status).toBe("UNCHANGED");
    expect(acknowledgments).toHaveLength(2);
  });

  it("refreshes a changed visibility boundary without rewriting the published content checksum", async () => {
    let offered = manifest();
    const client = runtime(async (url, init) => {
      if (!String(url).endsWith("/manifest")) return json({ accepted: true });
      if (new Headers(init?.headers).get("if-none-match") === manifestValidator(offered)) return new Response(null, { status: 304 });
      return json(offered);
    });
    await client.poll();
    const checksum = offered.checksum;
    offered = { ...offered, validUntil: "2026-11-02T12:30:00.000Z" };
    expect(offered.checksum).toBe(checksum);
    expect((await client.poll()).status).toBe("ACTIVATED");
    expect(client.active?.manifest.validUntil).toBe("2026-11-02T12:30:00.000Z");
  });

  it("rotates credentials only through the authenticated endpoint and hands the replacement over for storage", async () => {
    const credentials: string[] = [];
    const stored: string[] = [];
    const replacement = "r".repeat(43);
    const client = new DeviceRuntime({ baseURL: "http://localhost:3000", credential: "test-only-credential", deviceId: "test-tv", propertyId: "test-property",
      onCredential: value => { stored.push(value); }, fetch: async (url, init) => {
      credentials.push(new Headers(init?.headers).get("authorization")!);
      if (String(url).endsWith("/heartbeat")) return json({ rotateCredential: credentials.length === 1 });
      if (String(url).endsWith("/rotate")) return json({ credential: replacement });
      return json({ accepted: true });
    } });
    await client.heartbeat();
    await client.heartbeat();
    expect(stored).toEqual([replacement]);
    expect(credentials).toEqual(["Bearer test-only-credential", "Bearer test-only-credential", `Bearer ${replacement}`]);
  });

  it("retains the previous valid revision on invalid scope, tampering, and network failure", async () => {
    let next: Response | Error = json(manifest());
    const client = runtime(async url => {
      if (!String(url).endsWith("/manifest")) return json({ accepted: true });
      if (next instanceof Error) throw next;
      return next;
    });
    await client.poll();
    const tampered = manifest(2); tampered.content.modules[0].title = "Tampered";
    next = json(tampered);
    await expect(client.poll()).rejects.toThrow("CHECKSUM_MISMATCH");
    const wrongTenant = manifest(2); wrongTenant.propertyId = "other-property";
    next = json(wrongTenant);
    await expect(client.poll()).rejects.toThrow("WRONG_DEVICE_SCOPE");
    next = new Error("network disconnected");
    await expect(client.poll()).rejects.toThrow("NETWORK_UNAVAILABLE");
    expect(client.active?.manifest.version).toBe(1);
  });

  it("rejects stale delayed responses even across concurrent requests and persistent cache writes", async () => {
    let releaseOld!: (response: Response) => void;
    let polls = 0;
    const cache = memoryCache();
    const client = runtime(async url => {
      if (!String(url).endsWith("/manifest")) return json({ accepted: true });
      if (polls++ === 0) return new Promise<Response>(resolve => { releaseOld = resolve; });
      return json(manifest(2));
    }, cache);
    const old = client.poll();
    const current = await client.poll();
    releaseOld(json(manifest(1)));
    expect((await old).status).toBe("STALE_IGNORED");
    expect(current.manifest.version).toBe(2);
    expect(cache.value?.manifest.version).toBe(2);
  });

  it("uses the server sequence to reject old temporal responses within the same published version", async () => {
    let value = manifest(1, 2);
    const client = runtime(async url => String(url).endsWith("/manifest") ? json(value) : json({ accepted: true }));
    await client.poll();
    value = manifest(1, 1);
    expect((await client.poll()).status).toBe("STALE_IGNORED");
    expect(client.active?.manifest.sequence).toBe(2);
  });

  it("recovers from an interrupted acknowledgment by retrying its exact cached receipt on 304", async () => {
    let polls = 0;
    let acknowledgments = 0;
    const client = runtime(async url => {
      if (String(url).endsWith("/manifest")) return polls++ === 0 ? json(manifest()) : new Response(null, { status: 304 });
      if (acknowledgments++ === 0) return json({}, 503);
      return json({ accepted: true });
    });
    await expect(client.poll()).rejects.toThrow("HTTP_503");
    expect(client.active?.manifest.version).toBe(1);
    expect((await client.poll()).status).toBe("UNCHANGED");
    expect(acknowledgments).toBe(2);
  });

  it("does not activate or acknowledge a revision with partially downloaded assets", async () => {
    let value = manifest();
    let acknowledgments = 0;
    const client = runtime(async url => {
      if (String(url).endsWith("/manifest")) return json(value);
      if (String(url).includes("/media/")) return new Response(null, { status: 503 });
      acknowledgments++; return json({ accepted: true });
    });
    await client.poll();
    value = manifest(2);
    value.content.modules[0].imageUrl = "/api/v1/properties/test-property/media/image-2";
    value.checksum = manifestChecksum(value);
    await expect(client.poll()).rejects.toThrow("ASSET_UNAVAILABLE");
    expect(client.active?.manifest.version).toBe(1);
    expect(acknowledgments).toBe(1);
  });

  it("never sends its credential to external image URLs or follows redirects", async () => {
    const value = manifest();
    value.content.modules[0].imageUrl = "https://other-host.example/image.png";
    value.checksum = manifestChecksum(value);
    let requests = 0;
    const client = runtime(async (_url, init) => { requests++; expect(init?.redirect).toBe("error"); return json(value); });
    await expect(client.poll()).rejects.toThrow("UNSUPPORTED_ASSET_ORIGIN");
    expect(requests).toBe(1);
  });

  it("restores only a valid complete cache bound to the same device and property", async () => {
    const cache = memoryCache({ manifest: manifest(), assets: {} });
    const client = runtime(async () => { throw new Error("offline"); }, cache);
    expect(await client.restore()).toBe(true);
    expect(client.active?.manifest.version).toBe(1);
    const secondDevice = new DeviceRuntime({ baseURL: "http://localhost:3000", credential: "new-token", deviceId: "other-tv", propertyId: "test-property", cache });
    expect(await secondDevice.restore()).toBe(false);
    expect(secondDevice.active).toBeNull();
  });

  it("derives the same device-bound conditional validator from a restored cache without storing credentials", async () => {
    const value = manifest(3, 7);
    value.validUntil = "2026-11-02T12:30:00.000Z";
    const cache = memoryCache({ manifest: value, assets: {} });
    const client = runtime(async (url, init) => {
      if (!String(url).endsWith("/manifest")) return json({ accepted: true });
      expect(new Headers(init?.headers).get("if-none-match")).toBe(manifestValidator(value));
      return new Response(null, { status: 304 });
    }, cache);
    expect(await client.restore()).toBe(true);
    expect((await client.poll()).manifest.sequence).toBe(7);
  });

  it("expires cached content offline and keeps the configured reception fallback", () => {
    const value = manifest();
    value.content.property.languages = ["hu", "en"];
    value.configuration = { language: "en" };
    value.content.modules[0].visibleUntil = "2026-11-01T12:01:00.000Z";
    expect(displayContent(value, new Date("2026-11-01T12:02:00Z")).modules).toEqual([expect.objectContaining({ id: "fallback-welcome", body: "Please contact reception.", language: "en" })]);
    expect(value.content.modules[0].id).toBe("welcome");
  });

  it("applies bounded exponential backoff and jitter rather than synchronized tight retries", () => {
    expect(retryDelay(1, () => 0)).toBe(500);
    expect(retryDelay(2, () => 1)).toBe(2000);
    expect(retryDelay(100, () => 1)).toBe(60000);
    expect(retryDelay(100, () => 0)).toBe(30000);
  });

  it("persists content atomically without a credential and rejects corrupted disk content on restore", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "vyrnex-tv-client-"));
    const filename = path.join(directory, "content.json");
    try {
      const cache = new FileContentCache(filename);
      const client = runtime(async url => String(url).endsWith("/manifest") ? json(manifest()) : json({ accepted: true }), cache);
      await client.poll();
      const text = await readFile(filename, "utf8");
      expect(text).not.toContain("test-only-credential");
      expect(text).not.toContain("authorization");
      const restored = runtime(async () => { throw new Error("offline"); }, cache);
      expect(await restored.restore()).toBe(true);
      expect(restored.active?.manifest.version).toBe(1);
      const corrupted = JSON.parse(text);
      corrupted.manifest.content.modules[0].body = "Corrupted disk content";
      await writeFile(filename, JSON.stringify(corrupted));
      const rejected = runtime(async () => { throw new Error("offline"); }, cache);
      expect(await rejected.restore()).toBe(false);
      expect(rejected.active).toBeNull();
    } finally { await unlink(filename).catch(() => {}); await rmdir(directory); }
  });
});
