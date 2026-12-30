import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DeviceRuntime, FileContentCache, displayContent, pairDevice } from "../dist/index.js";
import { startMockServer } from "./mock-server.mjs";

const screen = client => displayContent(client.active.manifest).modules.map(item => `${item.title}: ${item.body}`).join(" | ");
const directory = await mkdtemp(path.join(tmpdir(), "vyrnex-tv-client-demo-"));
const server = await startMockServer();
try {
  const device = await pairDevice({ baseURL: server.url, kind: "SIMULATOR", pollIntervalMs: 300, onCode: code => console.log(`1. Pairing code on the screen: ${code}`) });
  console.log("2. Approved, credential received.");

  const options = { baseURL: server.url, ...device, cache: new FileContentCache(path.join(directory, "content.json")) };
  const tv = new DeviceRuntime(options);
  console.log(`3. ${(await tv.poll()).status}  -> ${screen(tv)}`);
  console.log(`4. ${(await tv.poll()).status}  (the server answered 304, nothing was downloaded)`);

  server.publish("Tonight", "Live music in the bar from 20:00.");
  console.log(`5. ${(await tv.poll()).status}  -> ${screen(tv)}`);
  console.log(`   The server has ${server.acknowledgments.length} delivery receipts.`);

  await server.stop();
  const code = await tv.poll().then(() => "unexpected", error => error.code);
  console.log(`6. Server stopped: ${code}. Still showing -> ${screen(tv)}`);

  const restarted = new DeviceRuntime(options);
  await restarted.restore();
  console.log(`7. Restarted while offline, loaded from disk -> ${screen(restarted)}`);
} finally { await rm(directory, { recursive: true, force: true }); }
