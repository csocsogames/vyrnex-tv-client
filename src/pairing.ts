import { setTimeout as sleep } from "node:timers/promises";
import { DeviceClientError, clientCapabilities, serverBase } from "./runtime.js";

export type PairingOptions = {
  baseURL: string;
  /** Show this short code on the screen, so staff can approve the device. */
  onCode: (code: string) => void | Promise<void>;
  kind?: "PHYSICAL" | "SIMULATOR";
  capabilities?: string[];
  /** How often to ask whether the device was approved. Default: 3 seconds. */
  pollIntervalMs?: number;
  /** How long to wait for approval in total. Default: 10 minutes. */
  timeoutMs?: number;
  fetch?: typeof fetch;
  signal?: AbortSignal;
};
export type DeviceAssignment = { credential: string; deviceId: string; propertyId: string; expiresAt: string | null };

async function call(base: URL, route: string, body: unknown, fetcher: typeof fetch): Promise<Record<string, unknown>> {
  let response: Response;
  try {
    response = await fetcher(new URL(`/api/v2/devices/${route}`, base), {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
      redirect: "error", signal: AbortSignal.timeout(10000),
    });
  } catch { throw new DeviceClientError("NETWORK_UNAVAILABLE"); }
  if (!response.ok) throw new DeviceClientError(`HTTP_${response.status}`);
  const result = await response.json().catch(() => null) as { data?: unknown } | null;
  if (!result?.data || typeof result.data !== "object") throw new DeviceClientError("INVALID_RESPONSE");
  return result.data as Record<string, unknown>;
}

/**
 * Gets a credential for a new device: ask for a code, show it, wait until staff approve it.
 * The server hands the credential out once, so store it before doing anything else.
 */
export async function pairDevice(options: PairingOptions): Promise<DeviceAssignment> {
  const base = serverBase(options.baseURL);
  const fetcher = options.fetch ?? fetch;
  const challenge = await call(base, "pairing", { kind: options.kind ?? "PHYSICAL", capabilities: options.capabilities ?? clientCapabilities }, fetcher);
  if (typeof challenge.code !== "string" || typeof challenge.pollSecret !== "string") throw new DeviceClientError("INVALID_RESPONSE");
  await options.onCode(challenge.code);
  const deadline = Date.now() + (options.timeoutMs ?? 600000);
  while (Date.now() < deadline) {
    await sleep(options.pollIntervalMs ?? 3000, undefined, { signal: options.signal });
    let exchange: Record<string, unknown>;
    try { exchange = await call(base, "claim", { pollSecret: challenge.pollSecret }, fetcher); }
    catch (error) {
      // A short network drop should not force staff to start over.
      if (error instanceof DeviceClientError && error.code === "NETWORK_UNAVAILABLE") continue;
      throw error;
    }
    if (exchange.status !== "PAIRED") continue;
    const { credential, deviceId, propertyId, expiresAt } = exchange;
    if (typeof credential !== "string" || typeof deviceId !== "string" || typeof propertyId !== "string") throw new DeviceClientError("INVALID_RESPONSE");
    return { credential, deviceId, propertyId, expiresAt: typeof expiresAt === "string" ? expiresAt : null };
  }
  throw new DeviceClientError("PAIRING_EXPIRED");
}
