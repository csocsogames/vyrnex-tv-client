import { describe, expect, it } from "vitest";
import { pairDevice } from "../src/index.js";

const json = (value: unknown, status = 200) => new Response(JSON.stringify({ data: value }), { status, headers: { "content-type": "application/json" } });
const assignment = { status: "PAIRED", credential: "c".repeat(43), deviceId: "tv-1", propertyId: "hotel-1", expiresAt: "2027-03-01T00:00:00.000Z" };

describe("pairing", () => {
  it("shows the code, waits for approval and returns the one-time credential", async () => {
    const codes: string[] = [];
    let claims = 0;
    const result = await pairDevice({
      baseURL: "https://tv.hotel.example", pollIntervalMs: 1, onCode: code => { codes.push(code); },
      fetch: async (url, init) => {
        const body = JSON.parse(String(init?.body));
        if (String(url).endsWith("/pairing")) { expect(body.kind).toBe("PHYSICAL"); return json({ code: "ABCD-1234", pollSecret: "secret" }); }
        expect(body).toEqual({ pollSecret: "secret" });
        return json(++claims < 3 ? { status: "PENDING" } : assignment);
      },
    });
    expect(codes).toEqual(["ABCD-1234"]);
    expect(result).toEqual({ credential: assignment.credential, deviceId: "tv-1", propertyId: "hotel-1", expiresAt: assignment.expiresAt });
  });

  it("survives a short network drop but stops when the server rejects the exchange", async () => {
    let claims = 0;
    const attempt = pairDevice({
      baseURL: "https://tv.hotel.example", pollIntervalMs: 1, onCode: () => {},
      fetch: async url => {
        if (String(url).endsWith("/pairing")) return json({ code: "ABCD-1234", pollSecret: "secret" });
        if (++claims === 1) throw new Error("network down");
        return json({}, 410);
      },
    });
    await expect(attempt).rejects.toThrow("HTTP_410");
    expect(claims).toBe(2);
  });

  it("gives up after the time limit", async () => {
    await expect(pairDevice({
      baseURL: "https://tv.hotel.example", pollIntervalMs: 1, timeoutMs: 20, onCode: () => {},
      fetch: async url => json(String(url).endsWith("/pairing") ? { code: "ABCD-1234", pollSecret: "secret" } : { status: "PENDING" }),
    })).rejects.toThrow("PAIRING_EXPIRED");
  });

  it("refuses to pair over plain HTTP with another machine", async () => {
    let requests = 0;
    await expect(pairDevice({ baseURL: "http://tv.hotel.example", onCode: () => {}, fetch: async () => { requests++; return json({}); } })).rejects.toThrow("HTTPS_REQUIRED");
    expect(requests).toBe(0);
  });
});
