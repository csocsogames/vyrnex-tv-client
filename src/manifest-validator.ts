import { createHash } from "node:crypto";

export type ManifestValidatorInput = {
  checksum: string;
  deviceId: string;
  deliveryId: string;
  sequence: number;
  validUntil: string | null;
};

/**
 * A device manifest contains a delivery receipt as well as content. Binding the
 * validator to both prevents a checksum from another device/receipt producing
 * an incorrect 304. The response envelope's request ID may vary, so this is a
 * weak validator for the semantic manifest, rather than a byte-for-byte ETag.
 */
export function manifestValidator(value: ManifestValidatorInput): string {
  const digest = createHash("sha256").update(JSON.stringify({
    checksum: value.checksum,
    deviceId: value.deviceId,
    deliveryId: value.deliveryId,
    sequence: value.sequence,
    validUntil: value.validUntil,
  })).digest("hex");
  return `W/"${digest}"`;
}

/** GET validators use weak comparison; accept a standard validator list. */
export function matchesManifestValidator(header: string | null, expected: string): boolean {
  if (!header) return false;
  const opaque = expected.replace(/^W\//, "");
  return header.split(",").some(value => {
    const candidate = value.trim();
    return candidate === "*" || candidate.replace(/^W\//, "") === opaque;
  });
}
