import { describe, expect, it } from "vitest";
import { manifestValidator, matchesManifestValidator } from "../src/index.js";

const receipt = {
  checksum: "a".repeat(64), deviceId: "device-a", deliveryId: "delivery-a",
  sequence: 4, validUntil: "2026-11-02T20:00:00.000Z",
};

describe("device-bound manifest HTTP validators", () => {
  it("is stable for the same validated receipt and uses a weak representation validator", () => {
    const value = manifestValidator(receipt);
    expect(value).toMatch(/^W\/"[a-f0-9]{64}"$/);
    expect(manifestValidator({ ...receipt })).toBe(value);
  });

  it("does not reuse validators across devices, delivery receipts or temporal generations", () => {
    const baseline = manifestValidator(receipt);
    for (const changed of [
      { ...receipt, deviceId: "device-b" },
      { ...receipt, deliveryId: "delivery-b" },
      { ...receipt, sequence: 5 },
      { ...receipt, checksum: "b".repeat(64) },
      { ...receipt, validUntil: null },
    ]) expect(manifestValidator(changed)).not.toBe(baseline);
  });

  it("handles GET weak comparisons and validator lists without accepting unrelated cache state", () => {
    const expected = manifestValidator(receipt);
    expect(matchesManifestValidator(null, expected)).toBe(false);
    expect(matchesManifestValidator('W/"unrelated"', expected)).toBe(false);
    expect(matchesManifestValidator(expected, expected)).toBe(true);
    expect(matchesManifestValidator(expected.slice(2), expected)).toBe(true);
    expect(matchesManifestValidator(`W/"older", ${expected}`, expected)).toBe(true);
    expect(matchesManifestValidator("*", expected)).toBe(true);
  });
});
