# vyrnex-tv-client

A small Node.js client that keeps a hotel TV or signage screen showing the right content, even when the network drops.

It polls a server, checks that the content is complete and meant for this device, saves it to disk, and only then switches the screen. If anything fails, the last good version stays up.

> **Status:** early version, extracted from VYRNEX, a hotel TV platform in development. It is tested with a mock server and simulated devices. It has not been verified on physical hotel TVs yet.

## Try it

```sh
git clone https://github.com/csocsogames/vyrnex-tv-client.git
cd vyrnex-tv-client
npm ci
npm run demo
```

The demo starts a local mock server, pairs a simulated TV, publishes an update, then stops the server:

```text
1. Pairing code on the screen: D81DDBEC
2. Approved, credential received.
3. ACTIVATED  -> Welcome: Breakfast is served from 7:00 to 10:00.
4. UNCHANGED  (the server answered 304, nothing was downloaded)
5. ACTIVATED  -> Tonight: Live music in the bar from 20:00.
   The server has 2 delivery receipts.
6. Server stopped: NETWORK_UNAVAILABLE. Still showing -> Tonight: Live music in the bar from 20:00.
7. Restarted while offline, loaded from disk -> Tonight: Live music in the bar from 20:00.
```

## What it handles

| What goes wrong | What the client does |
| --- | --- |
| The network drops | Keeps the last version and still hides items whose time has passed |
| The TV restarts while offline | Loads the last complete version from disk |
| An update downloads only halfway | Never shows it: text and images switch together or not at all |
| Content is corrupted or belongs to another device | Rejects it by checksum, device and property |
| An old response arrives late | Ignores it and keeps the newer version |
| Every TV reconnects at the same moment | `retryDelay` spreads the retries with backoff and jitter |
| Staff ask whether room 201 got the update | Sends a receipt, but only once the content is active |

## Use it

The package is not on npm yet. Install it from GitHub:

```sh
npm install github:csocsogames/vyrnex-tv-client
```

```ts
import { setTimeout as sleep } from "node:timers/promises";
import { DeviceClientError, DeviceRuntime, FileContentCache, displayContent, pairDevice, retryDelay } from "vyrnex-tv-client";

const baseURL = "https://tv.example.com";

// First start only. Store the result safely: the server hands the credential out once.
const device = await pairDevice({ baseURL, onCode: code => console.log(`Approve this TV with code ${code}`) });

const tv = new DeviceRuntime({
  baseURL, ...device,
  cache: new FileContentCache("./data/content.json"),
  onCredential: credential => { /* replace the stored credential */ },
});
await tv.restore();

for (let failures = 0; ;) {
  let problem: string | null = null;
  try {
    await tv.poll();
    failures = 0;
  } catch (error) {
    failures++;
    problem = error instanceof DeviceClientError ? error.code : "SYNC_FAILED";
  }
  if (tv.active) console.log(displayContent(tv.active.manifest).modules); // draw your screen here
  await tv.heartbeat(problem).catch(() => {});
  await sleep(failures ? retryDelay(failures) : 30_000);
}
```

Your server has to speak the protocol described in [docs/protocol.md](docs/protocol.md). [`examples/mock-server.mjs`](examples/mock-server.mjs) is a complete, minimal implementation.

## Limits

- It runs on Node.js 20 or newer, for example on a mini PC or a test rig. It does not run inside a TV's built-in browser.
- It delivers content and does not draw it. It cannot switch the TV on or off or change the volume.
- The checksum catches damaged content. It is not a signature, so use HTTPS. Plain HTTP is only accepted on the same machine.
- The file cache never contains the credential. Storing that safely is up to your application.

## Development

```sh
npm test
npm run typecheck
```

Bug reports and pull requests are welcome.

## License

[MIT](LICENSE)
