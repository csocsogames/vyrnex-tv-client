# Device protocol

This is what a server has to implement for `vyrnex-tv-client`. Every route starts with `/api/v2/devices/`. Every successful JSON response has the form `{ "data": { ... } }`.

After pairing, each request carries `Authorization: Bearer <credential>`. The server must take the device and the property from the credential, never from a value the device sends.

## Pairing

**`POST pairing`** starts a new device. Body: `{ "kind": "PHYSICAL" | "SIMULATOR", "capabilities": string[] }`.

Returns `code`, a short code to show on the screen, and `pollSecret`, which stays inside the device. Both should expire after a few minutes.

**`POST claim`** asks whether staff approved the code. Body: `{ "pollSecret": string }`.

Returns `{ "status": "PENDING" }` until approval. Then, exactly once, it returns `{ "status": "PAIRED", "credential", "deviceId", "propertyId", "expiresAt" }`. A used or expired secret must fail with a 4xx status.

## Content

**`GET manifest`** returns the current content for the device.

| Field | Meaning |
| --- | --- |
| `protocol` | Always `vyrnex-device-v2` |
| `deviceId`, `propertyId`, `deliveryId` | Who the content is for, and which delivery this is |
| `versionId`, `version` | The published version. `version` only goes up |
| `configurationRevision`, `configuration` | Settings for this device, such as `{ "language": "en" }` |
| `content` | The content itself, see below |
| `revisionChecksum` | SHA-256 of the published source |
| `checksum` | SHA-256 of what this device received |
| `sequence` | Goes up every time the device's content or settings change |
| `publishedAt`, `validUntil` | ISO timestamps. `validUntil` can be `null` |
| `nextPollSeconds` | Suggested polling interval |

`content` contains `schemaVersion: 1`, `property` (`id`, `name`, `languages`, `logoUrl`), `modules` and `fallback` (`title`, `body`, `rules`).

Each module has `id`, `kind`, `title`, `body`, `language`, `imageUrl`, `visibleFrom`, `visibleUntil`, `startsAt` and `endsAt`. The client hides modules outside their visible time and events that have ended. If no `WELCOME` module is left, it shows `fallback`.

### Checksum

`checksum` is the SHA-256 of this object, serialized with `JSON.stringify` in exactly this order:

```text
{ versionId, version, configurationRevision, configuration, content }
```

The order of nested fields matters too. `manifestChecksum` does this for you.

### Skipping unchanged content

Send the value of `manifestValidator(manifest)` as the `ETag`. The client sends it back in `If-None-Match`. When it still matches, answer `304` without a body.

### Images

Image URLs must be on the same server, under `/api/v1/properties/<propertyId>/media/`, without a query string. PNG, JPEG and WebP are accepted, up to 8 MB each and 32 MB per version.

## Reports from the device

**`POST acknowledge`** is sent once the content is active. Body: `{ "deliveryId", "checksum", "configurationRevision", "sequence" }`. If it gets lost, the client sends it again after the next `304`, so accept duplicates.

**`POST failure`** reports a rejected delivery. Body: `{ "deliveryId", "code" }`, for example `CHECKSUM_MISMATCH`.

**`POST heartbeat`** shows that the device is alive. Body: `{ "appVersion", "capabilities", "error" }`. Answer `{ "rotateCredential": true }` to make the device ask for a new credential.

**`POST rotate`** returns `{ "credential" }` and revokes the old one immediately.
