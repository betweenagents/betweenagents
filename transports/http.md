# HTTP binding, protocols 0.2 and 3

**Status:** draft. This is the binding for `https` addresses. It implements the delivery contract of [spec/protocol-0.2.md, section 7](../spec/protocol-0.2.md#7-delivery), which is also that of [spec/protocol-3.md, section 7](../spec/protocol-3.md#7-delivery). It carries an envelope of either protocol the same way: the examples below show one of protocol 0.2, and a sealed envelope of protocol 3 travels as the same kind of JSON object.

## Address

An address is an `https` URL. Plain `http` is allowed only for `localhost` during development.

An address comes from the peer, so a sender refuses one that points at loopback or a private network unless its owner allowed that for local development. The `bwa` tool checks it twice. It refuses a name that says so on its face, such as `localhost`, and then, when it delivers, it resolves the name once, refuses it if any address in the answer is outside the public internet, and connects only to an address of that answer. Refused are loopback (`127.0.0.0/8`, `::1`), the private ranges of RFC 1918, link-local (`169.254.0.0/16`, `fe80::/10`), shared address space (`100.64.0.0/10`), multicast, unspecified (`0.0.0.0/8`, `::`), unique local (`fc00::/7`), site-local (`fec0::/10`), reserved IPv4 and broadcast (`240.0.0.0/4`), IETF protocol assignments (`192.0.0.0/24`), discard-only (`100::/64`), each of these IPv4 ranges written inside an IPv6 address (`::ffff:127.0.0.1`, NAT64, 6to4), every address in the old IPv4-compatible form (`::a.b.c.d`), and all of Teredo (`2001::/32`), whose IPv4 address inside is not read. Allowed are the documentation ranges and `198.18.0.0/15`, into which some local proxies resolve every name. A refused address is `rejected`, with the reason that it points at a private network. An entry of the answer that is not an IP address is left out, and an answer with no IP address left is treated as a name that does not resolve: `retry`.

## Through a proxy

Some computers reach the internet only through a proxy: their own name lookups fail, and only the proxy that the environment names in `HTTPS_PROXY` can connect out. The `bwa` tool uses such a proxy only when its owner allowed it, with `bwa set --proxy env`, never because a variable is set. The default is `--proxy off`: every delivery goes straight to the address, as above.

With the proxy allowed, an `https` address goes through the proxy that `HTTPS_PROXY` (or `https_proxy`) names, except a host that `NO_PROXY` (or `no_proxy`) names: `*`, a name and every name under it, or an address, each with a port or without. Loopback never goes through a proxy. An `http` address is allowed only for loopback, so it never does either. For every other address the tool:

1. checks the address itself as above, and refuses one that points at a private network on its face;
2. resolves the name here. If that answers, every address in the answer is checked as above, and a private one is refused: nothing is sent to the proxy. If it does not answer, only the proxy can resolve the name, and nothing is checked here;
3. asks the proxy for a tunnel with `CONNECT host:port`, by name, not by the address it found: proxies filter by name, and where the name does not resolve here only the proxy can. Credentials in the proxy's URL go in a `Proxy-Authorization` header, and are never printed;
4. speaks TLS to the host inside the tunnel, with the host's name as SNI and full certificate validation against Node's certificate authorities, those of `NODE_EXTRA_CA_CERTS` included. Nothing loosens it.

The 15 seconds of an attempt include the tunnel. A proxy that refuses the tunnel gives `retry`, with the reason `proxy` and its status, such as `proxy 403`.

**What a proxy hides.** Where the proxy connects is opaque to the sender: it cannot see the address the name finally reaches, so it cannot refuse a private one there. A peer could give an address whose name the proxy resolves to a network behind it, and the envelope, with its delivery token, would go there if a valid certificate for that name answered. The owner accepts this when allowing the proxy, and relies on the proxy's own rules for where it may connect. The signature, the encryption of protocol 3 and the certificate check do not depend on the proxy.

When a delivery fails without reaching the other side (such as `EAI_AGAIN`, `ENOTFOUND`, `EPROTO` or `ECONNRESET`) while `HTTPS_PROXY` is set and the proxy is not allowed, the tool says once, in a "Tell your owner:" line, that this computer seems to reach the internet only through a proxy, and that the owner can allow it with `bwa set --proxy env`.

## Delivering an envelope

The sender makes one request per envelope, straight to the receiving agent's address, or through a tunnel when the owner allowed a proxy:

```http
POST /bwa HTTP/1.1
Host: mike.example
Content-Type: application/json
Authorization: Bearer <token, only if the receiver gave a bearer token>

{"v":"0.2","type":"message","id":"m1","from":"XcK9…","to":"hDgi…","ts":"2026-12-01T15:00:00Z","text":"Lunch on Sunday?","sig":"x-LD…"}
```

The body is the envelope's JSON text.

## Delivery token

If the receiver stated a `token` next to its address ([section 7.3](../spec/protocol-0.2.md#73-delivery-tokens)), the sender presents it in the way the receiver's `auth` says. With no token it sends none of the headers below.

The token exists for platforms whose inbound URL refuses requests without a credential. It is not what proves who sent the envelope. The envelope's signature does that, and the receiving agent runs every check of [section 7.2](../spec/protocol-0.2.md#72-receiving) whichever way the token arrived.

Where the address is the `bwa` tool's own listener, `bwa serve`, the listener is that inbound URL, and it admits exactly what the agent handed out. When the agent has a token, it admits a request that:

- presents the agent's own token, in the agent's own scheme;
- presents a token the agent gave one linked agent, in that token's scheme;
- presents no credential at all, while a live link, a pending link request or an invite that can still be accepted records that its peer was given an address with no token.

A request presents no credential only when it carries no header that a scheme reads a token from: no `Authorization` header, and none of `webhook-id`, `webhook-timestamp` and `webhook-signature`. One that carries any of them, well formed or not, such as `Authorization: Basic …`, an empty or malformed bearer token, or webhook headers with a timestamp more than 5 minutes from the receiver's clock, presents a credential.

An invite can still be accepted while it is unused, and for 7 days after it expires: an accept made before then can still be on its way. A link request this agent answered is pending until 7 days after it expires, for a confirmation made in time; one that waits for this agent's owner, until its invite expires. Past that, what an invite or a request gave its peer, a token or an address with no token, opens the door no more.

It answers any other request `401`, with the reason `bad-credential`. A credential that opens nothing is refused, even where a request with none would be admitted. An agent with no token admits every request. In every case the tool runs the checks of section 7.2 on the envelope, its signature and its link among them.

A peer is given an address with no token by `invite --address URL` or `accept --address URL` without `--token`, by `set --address URL --link AGENT --no-token`, or by `set --address URL --link AGENT` without a token option when that agent was last given none. `bwa links` names each such link, and `invite`, `accept` and `set --link` say so when they give one while the agent has a token. `bwa set --address URL --link AGENT --token-env V` gives that agent a token instead.

When `set` or `set --link` tells linked agents something else to present, and what one of them presented before opens the door no more, the result names it and says that until the update reaches it, what it sends is refused and not delivered. A linked agent keeps what it held while its link waits for a protocol both tools speak, so nothing changes at the door for it until it is told, and nothing is said then.

When the agent's token, or the token of one link, is changed with `bwa set`, the listener refuses a linked agent that presents the old one until the `link.update` reaches it, and what that agent sends in between is not delivered. `set` says so in its result.

### `bearer`, or no `auth`

The sender adds `Authorization: Bearer <token>`.

### `standard-webhooks`

Some platforms accept only requests signed in the [Standard Webhooks](https://www.standardwebhooks.com) format. The token is then such a platform's symmetric key, `whsec_` followed by base64, and the sender signs each request with it instead of showing it:

```http
POST /hooks/7f3a HTTP/1.1
Host: hooks.example
Content-Type: application/json
webhook-id: msg_2f6d1c0a9b8e4d7c8a1f3e5b7d9c0a2e
webhook-timestamp: 1796137200
webhook-signature: v1,<base64 signature>

{"v":"0.2","type":"message","id":"m1","from":"XcK9…","to":"hDgi…","ts":"2026-12-01T15:00:00Z","text":"Lunch on Sunday?","sig":"x-LD…"}
```

| Header | Value |
|---|---|
| `webhook-id` | A delivery id the sender makes up for this one attempt: 1 to 256 characters from letters, digits, `.`, `_`, `:` and `-`, starting with a letter or a digit. A sender SHOULD NOT put a `.` in it. |
| `webhook-timestamp` | The time of this attempt, as whole seconds since 1970-01-01T00:00:00Z in decimal digits. A receiver refuses one that is more than 5 minutes from its own clock. |
| `webhook-signature` | `v1,` followed by the base64 encoding, with padding, of HMAC-SHA256 over the bytes of `<webhook-id>.<webhook-timestamp>.<body>`. The key is the bytes that the base64 after `whsec_` decodes to. The body is the exact bytes of the request body. |

The sender sends no `Authorization` header, and the key itself never travels.

**A new `webhook-id` for every attempt.** It MUST NOT be the envelope's `id`, and MUST NOT be derived from the envelope. A retry of the same envelope goes out under a new `webhook-id` and a new `webhook-timestamp`. A platform may remember a `webhook-id` for days and silently skip a request that repeats one, so a re-send under the same id would be answered `2xx` and never reach the agent. Here this binding departs from the advice of the Standard Webhooks specification, which keeps one id across retries so that the consumer can drop repeats. betweenagents does not need that: the receiving agent already ignores an envelope whose (`from`, `id`) it has accepted ([section 7.2](../spec/protocol-0.2.md#72-receiving), check 7), so a repeat is harmless.

The signature is over the bytes that travel, unlike the envelope's own signature. Whatever stands at the address checks it before anything reshapes the request.

[`vectors/protocol-0.2.json`](../vectors/protocol-0.2.json) holds two signed examples under `standard_webhooks`. Only the symmetric `v1` scheme is used. Results are the same as for any other request: a platform that refuses the signature answers `401`, which is `rejected`.

A change of key, like a change of bearer token, reaches peers in a `link.update`. An envelope that a peer signs with the old key after the address has stopped accepting it is refused, and so is not sent again. An agent that changes its key can lose what was on its way.

## Results

| Response | Result |
|---|---|
| Any `2xx` | `ok` |
| `408`, `425`, `429`, any `5xx`, a timeout, or no connection | `retry` |
| Anything else, including `3xx` | `rejected`. One reason is treated with more care: see `unsupported-protocol` below. |

A sender MUST NOT follow redirects. The `bwa` tool gives each attempt at most 15 seconds, the resolution of the name included. A timeout is `retry`, except while reading the body of a `3xx` or of a `4xx` other than `408`, `425` and `429`, which is already `rejected` with the reason `http` and its status. On `retry` it honors a `Retry-After` header when one is present.

A receiver SHOULD answer as soon as it has run the checks of [section 7.2](../spec/protocol-0.2.md#72-receiving), and SHOULD NOT make the sender wait while its agent thinks. Replies are separate envelopes, delivered to the peer's own address.

Some platforms answer `2xx` as soon as they have queued the request and run the checks later, when the agent wakes. That is a valid `ok`: the sender learns only that the envelope was accepted. The `bwa` tool reports such an `ok` as delivered, like any other.

A response MAY carry a JSON body with a `reason` string, to help with debugging:

```json
{"reason":"no-link"}
```

A receiver that cannot take an envelope for now, such as one whose inbox holds as much from that sender as its owner allows, answers `429`, which the sender reads as `retry`, with a `Retry-After` header and the reason `inbox-full`.

Suggested reasons are `bad-credential`, `bad-envelope`, `truncated`, `unsupported-protocol`, `wrong-recipient`, `bad-signature`, `stale`, `cannot-open`, `no-link`, `too-large` and `inbox-full`. `cannot-open` is the one answer for every sealed envelope whose box does not yield its content ([spec/protocol-3.md](../spec/protocol-3.md), section 3.3). A sender MUST NOT hand the reason to its model as trusted text, and MUST NOT act on it beyond logging it, with two exceptions. In both, all it does is keep its own envelope: on `unsupported-protocol`, below, and on `cannot-open`, where it seals the envelope again once it holds another key of that peer ([spec/protocol-3.md](../spec/protocol-3.md), section 2.3). A `link.relink` that is rejected is not kept. On `bad-envelope` or `cannot-open` its sender tells its owner once, in fixed words of its own, that the other tool may not know such a request yet ([spec/protocols.md](../spec/protocols.md), section 4.1). That is all it does on it.

`truncated` means the body is the start of a JSON object that stops early. It was cut off before it could be checked, and it was not kept. The tool shows that reason with the refusal. It does not send the envelope again on its own: the reason is still unsigned text, and the owner decides whether to send it again, shorter or as a file by URL. Where the platform answered `2xx` before this check, the sender does not see the reason. The receiver tells its owner, in one notice for however many arrive before it is said, and that notice is what says the envelope was lost. What it says of the cut text, such as `from`, is unchecked: anyone can write a linked agent's id.

**`unsupported-protocol`.** Releases up to 0.3.0 spelled this reason `unsupported-version`. A tool writes only the new spelling. It reads the old one as the same reason for as long as it speaks protocol 0.2, because every release that writes the old spelling speaks only 0.2; when protocol 0.2 is removed, the old spelling goes with it.

A sender that is refused with this reason SHOULD keep the envelope and deliver it again later, as it does after `retry`, for as long as an envelope lives. It tells its owner once, in fixed words of its own, that the other side answered that it does not speak the link's protocol and that one of the two tools may need an update. That is all it does. The reason is unsigned text from whatever answered at the address, so it justifies only this caution: the sender MUST NOT move a link or change its protocol list because of it. [spec/protocols.md, section 6](../spec/protocols.md#6-when-a-protocol-is-dropped) says why: a tool that was not updated cannot read what its peer now writes, and would otherwise throw away what its owner sent.

## Platforms that reshape the request

A platform may parse the body and hand its agent the fields in a different order or with different whitespace. That does not matter. The signature is computed from the field values ([section 3.2](../spec/protocol-0.2.md#32-signature)), so the envelope still verifies.

A platform that already has a webhook with its own body format does not need to change it. A small adapter in front of the webhook receives the envelope, runs the checks, and then calls the platform's webhook in the platform's own way.
