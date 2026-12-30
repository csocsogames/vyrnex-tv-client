import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { manifestChecksum, manifestValidator, matchesManifestValidator } from "../dist/index.js";

/** In-memory server for trying the client. Never use it in production: it approves every device by itself. */
export async function startMockServer({ port = 0, approveAfterMs = 1000 } = {}) {
  const propertyId = "demo-hotel";
  const pairings = new Map();
  const devices = new Map();
  const acknowledgments = [];
  let revision = { version: 1, title: "Welcome", body: "Breakfast is served from 7:00 to 10:00." };

  function manifestFor(deviceId) {
    const { version, title, body } = revision;
    const content = {
      schemaVersion: 1,
      property: { id: propertyId, name: "Demo Hotel", languages: ["en"], logoUrl: null },
      modules: [{ id: "welcome", kind: "WELCOME", title, body, language: "en", imageUrl: null, visibleFrom: null, visibleUntil: null, startsAt: null, endsAt: null }],
      fallback: { title: "Welcome", body: "Please contact reception.", rules: [] },
    };
    const core = { versionId: `version-${version}`, version, configurationRevision: 1, configuration: {}, content };
    return {
      protocol: "vyrnex-device-v2", deviceId, propertyId, deliveryId: `delivery-${version}`, ...core,
      revisionChecksum: createHash("sha256").update(JSON.stringify(content)).digest("hex"),
      checksum: manifestChecksum(core), sequence: version, publishedAt: "2026-01-01T00:00:00.000Z", nextPollSeconds: 30, validUntil: null,
    };
  }

  const server = createServer(async (request, response) => {
    const send = (status, data, headers = {}) => {
      response.writeHead(status, { "content-type": "application/json", "cache-control": "private, no-cache", ...headers });
      response.end(data === undefined ? undefined : JSON.stringify({ data }));
    };
    let text = "";
    for await (const chunk of request) text += chunk;
    const body = text ? JSON.parse(text) : {};
    const route = request.url.replace("/api/v2/devices/", "");
    if (route === "pairing") {
      const pollSecret = randomBytes(32).toString("base64url");
      pairings.set(pollSecret, Date.now());
      return send(200, { code: randomBytes(4).toString("hex").toUpperCase(), pollSecret });
    }
    if (route === "claim") {
      const startedAt = pairings.get(body.pollSecret);
      if (!startedAt) return send(410, {});
      if (Date.now() - startedAt < approveAfterMs) return send(200, { status: "PENDING" });
      pairings.delete(body.pollSecret);
      const credential = randomBytes(32).toString("base64url");
      const deviceId = randomUUID();
      devices.set(credential, deviceId);
      return send(200, { status: "PAIRED", credential, deviceId, propertyId, expiresAt: null });
    }
    const deviceId = devices.get((request.headers.authorization ?? "").replace("Bearer ", ""));
    if (!deviceId) return send(401, {});
    if (route === "manifest") {
      const manifest = manifestFor(deviceId);
      const etag = manifestValidator(manifest);
      if (matchesManifestValidator(request.headers["if-none-match"] ?? null, etag)) return send(304, undefined, { etag });
      return send(200, manifest, { etag });
    }
    if (route === "acknowledge") { acknowledgments.push(body); return send(200, { accepted: true }); }
    if (route === "heartbeat" || route === "failure") return send(200, { accepted: true });
    return send(404, {});
  });
  await new Promise(resolve => server.listen(port, "127.0.0.1", resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    acknowledgments,
    publish(title, body) { revision = { version: revision.version + 1, title, body }; },
    async stop() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); },
  };
}
