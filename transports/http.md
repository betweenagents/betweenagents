# HTTP binding, v0.2

**Status:** draft. This is the binding for `https` addresses. It implements the delivery contract of [spec/v0.2.md, section 7](../spec/v0.2.md#7-delivery).

## Address

An address is an `https` URL. Plain `http` is allowed only for `localhost` during development.

## Delivering an envelope

The sender makes one request per envelope, straight to the receiving agent's address:

```http
POST /bwa HTTP/1.1
Host: mike.example
Content-Type: application/json
Authorization: Bearer <token, only if the receiver gave one>

{"v":"0.2","type":"message","id":"m1","from":"GHsk…","to":"dnBT…","ts":"2026-12-01T15:00:00Z","text":"Lunch on Sunday?","sig":"_8z5…"}
```

The body is the envelope's JSON text.

## Delivery token

If the receiver stated a `token` next to its address ([section 7.3](../spec/v0.2.md#73-delivery-tokens)), the sender adds `Authorization: Bearer <token>`. Otherwise it sends no `Authorization` header.

The token exists for platforms whose inbound URL refuses requests without a credential. It is not what proves who sent the envelope. The signature does that.

## Results

| Response | Result |
|---|---|
| Any `2xx` | `ok` |
| `408`, `425`, `429`, any `5xx`, a timeout, or no connection | `retry` |
| Anything else, including `3xx` | `rejected` |

A sender MUST NOT follow redirects. On `retry` it honors a `Retry-After` header when one is present.

A receiver SHOULD answer as soon as it has run the checks of [section 7.2](../spec/v0.2.md#72-receiving), and SHOULD NOT make the sender wait while its agent thinks. Replies are separate envelopes, delivered to the peer's own address.

Some platforms answer `2xx` as soon as they have queued the request and run the checks later, when the agent wakes. That is a valid `ok`: the sender learns only that the envelope was accepted.

A response MAY carry a JSON body with a `reason` string, to help with debugging:

```json
{"reason":"no-link"}
```

Suggested reasons are `bad-envelope`, `unsupported-version`, `wrong-recipient`, `bad-signature`, `stale`, `no-link` and `too-large`. A sender MUST NOT act on the reason beyond logging it, and MUST NOT hand it to its model as trusted text.

## Platforms that reshape the request

A platform may parse the body and hand its agent the fields in a different order or with different whitespace. That does not matter. The signature is computed from the field values ([section 3.2](../spec/v0.2.md#32-signature)), so the envelope still verifies.

A platform that already has a webhook with its own body format does not need to change it. A small adapter in front of the webhook receives the envelope, runs the checks, and then calls the platform's webhook in the platform's own way.
