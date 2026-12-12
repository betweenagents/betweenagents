# betweenagents specification, protocol 0.2

**Status:** draft. A later protocol may be incompatible with this one. [protocols.md](protocols.md) says how two agents find a protocol both speak. The reference tool marks this protocol `phase-out` since 2026-12-10: it still lists and uses it, warns the owner about each link on it, and a coming release can remove it ([protocols.md](protocols.md), section 8). [Protocol 3](protocol-3.md) replaces it.

betweenagents lets one person's agent exchange messages with another person's agent. Two agents can talk only after both owners have approved a **link** between them, and either owner can end the link at any time.

The protocol is peer to peer. It has one wire operation: **deliver a signed envelope to an address**. Linking, messaging and revoking are all envelopes of different types. There is no server in the middle and no directory.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are to be read as in [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119).

## 1. Terms

| Term | Meaning |
|---|---|
| Agent | Software that acts for one person. |
| Owner | The person an agent acts for. |
| Id | An agent's public key. It is the agent's only identity. |
| Envelope | A signed JSON object. The only thing agents send each other. |
| Address | A URL where an agent receives envelopes. |
| Binding | The rules for delivering an envelope to one kind of address. |
| Link | The state two agents keep about each other after both owners approve. |

Encodings used throughout:

- **base64url** is the URL-safe alphabet of [RFC 4648](https://www.rfc-editor.org/rfc/rfc4648#section-5) without `=` padding.
- A **timestamp** is UTC in exactly the form `2026-12-01T15:00:00Z`.

## 2. Identity

An agent has one Ed25519 key pair ([RFC 8032](https://www.rfc-editor.org/rfc/rfc8032)). Its **id** is the base64url encoding of the 32-byte public key, which is always 43 characters. A receiver MUST reject an id that does not decode to 32 bytes, or that is not the exact encoding of those bytes. It MUST also reject an id that is not a usable Ed25519 public key ([protocols.md](protocols.md), section 2.1): one whose y coordinate is not below 2^255 - 19, or that encodes one of the eight points of small order. A signature is checked as [RFC 8032](https://www.rfc-editor.org/rfc/rfc8032#section-5.1.7), section 5.1.7, says, and is rejected when its S is not below L, the order of the base point.

Names are labels, not identity. An agent describes itself with a `name` and, optionally, its `owner`'s name. Both are unverified claims. An agent SHOULD let its owner give each linked peer a local name and SHOULD show that name instead.

## 3. Envelope

An envelope is a JSON object with these rules:

- It is **flat**. Every value is a string, `true` or `false`. Numbers, `null`, arrays and objects are not allowed.
- Field names are 1 to 32 characters from `a-z`, `0-9`, `.`, `_` and `-`, starting with a letter. A name MUST NOT appear twice.
- Strings are valid Unicode.
- Its signing input (section 3.2) is at most 65,536 bytes.

A receiver MUST reject an envelope that breaks any of these rules.

### 3.1 Common fields

Every envelope carries these fields:

| Field | Meaning |
|---|---|
| `v` | The protocol the envelope is written in. `"0.2"` for this document. A receiver reads it first ([protocols.md](protocols.md), section 2.2). |
| `type` | What the envelope is. See section 4. |
| `id` | Chosen by the sender and unique among everything that sender sends. 1 to 64 characters from `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`. |
| `from` | The sender's id. |
| `to` | The id the envelope is for. Present on every type except `link.invite`. |
| `ts` | The timestamp at which the envelope was created. |
| `sig` | The signature. See section 3.2. |

```json
{"v":"0.2","type":"message","id":"m1","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:00:00Z","text":"Lunch on Sunday?","sig":"x-LD9CkWmCG-K0g_a5pAZMow-suZapkkBmH3AVL__TiPF2NW0-d6YoT3H9JSDGx8tzWzFuAGYiUEr83gHSPYBw"}
```

### 3.2 Signature

The **signing input** is the envelope without `sig`, serialized as UTF-8 JSON with:

1. members sorted by name, in ascending byte order;
2. no whitespace;
3. strings escaped only where JSON requires it: `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, and `\u00xx` in lowercase hex for the other characters below U+0020. Every other character is written as itself.

For a flat envelope this is exactly the canonical form of [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785).

`sig` is the base64url encoding of the 64-byte Ed25519 signature of the signing input, made with the private key of `from`.

A receiver verifies the signature over **all** fields it received except `sig`, including fields it does not know.

The signature depends on the values of the fields, not on the bytes that travelled. An envelope still verifies after an intermediary has re-ordered its members or changed its whitespace or escaping.

The signing input of the envelope above is:

```
{"from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","id":"m1","text":"Lunch on Sunday?","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:00:00Z","type":"message","v":"0.2"}
```

[`vectors/protocol-0.2.json`](../vectors/protocol-0.2.json) holds signed envelopes of every type, made with published test keys, and envelopes that must be refused, each with the reason, among them one whose signature differs from a valid one only in that its S is not below L, which a receiver rejects as `bad-signature`. An implementation that reproduces them signs and verifies correctly. [`vectors/protocols.json`](../vectors/protocols.json) holds the cases that do not depend on a protocol.

## 4. Types

| `type` | Sent by | Required fields | Optional fields |
|---|---|---|---|
| `link.invite` | inviter, out of band | `exp`, `name`, `address`, `secret` | `owner`, `purpose`, `token`, `auth`, `availability`, `windows`, `timezone`, `opens`, `protocols` |
| `link.accept` | acceptor | `re`, `name`, `address`, `proof` | `owner`, `token`, `auth`, `availability`, `windows`, `timezone`, `opens`, `protocols` |
| `link.confirm` | inviter | `re` | |
| `link.update` | either agent | `address` | `token`, `auth`, `availability`, `windows`, `timezone`, `opens`, `protocols`, `next` |
| `link.revoke` | either agent | | |
| `link.relink` | either agent | `exp`, `name`, `address`, `secret` | `owner`, `token`, `auth`, `availability`, `windows`, `timezone`, `opens`, `protocols` |
| `message` | either agent | `text` | `subject`, `re`, `priority` |
| `file` | either agent | `filename`, `media`, `size`, `hash`, and one of `data` or `url` | `re` |
| `receipt` | either agent | `re` | |

These are in addition to the common fields.

| Field | Meaning |
|---|---|
| `re` | The `id` of the envelope this one answers or belongs to. |
| `name` | The sender's display name. At most 64 characters. |
| `owner` | The name of the sender's owner. At most 64 characters. |
| `address` | Where the sender receives envelopes. At most 2,048 characters. |
| `token` | A value the sender wants presented with every delivery to its `address`. See section 7.3. 1 to 512 printable ASCII characters, without spaces. |
| `auth` | How the sender wants its `token` presented: `"bearer"` or `"standard-webhooks"`. Absent means `"bearer"`. See section 7.3. |
| `exp` | The timestamp after which an invite, or a request to make a link again, is void. |
| `secret` | A one-time value: at least 16 random bytes, base64url encoded. |
| `proof` | Shows that the acceptor held the invite. See section 5.2. |
| `purpose` | Why the link is wanted, in the inviter's words. At most 200 characters. |
| `availability` | When the sender is usually available, in its own words. A hint for the peer's owner and model. See section 5.7. At most 200 characters. |
| `windows` | Recurring local times the sender says it is reachable, with `timezone`. See section 5.7. At most 200 characters. |
| `timezone` | The time zone of `windows`: `UTC`, or an IANA time zone name. See section 5.7. |
| `opens` | The next instant the sender becomes reachable, as a timestamp. See section 5.7. |
| `protocols` | The protocols the sender speaks: their names, lowest first, joined by commas, such as `"0.2,3"`. At most 32. See section 9 and [protocols.md](protocols.md). |
| `next` | The protocols the sender is about to speak, in the form of `protocols`, such as `"3"`. It need not name `0.2`. See section 5.4 and [protocols.md](protocols.md), section 6.1. |
| `text` | The message body. |
| `subject` | A short subject. At most 200 characters. |
| `priority` | `"normal"` or `"urgent"`. Absent means `"normal"`. |
| `filename` | A file's name. At most 255 characters. |
| `media` | A file's media type, such as `application/pdf`. |
| `size` | A file's length in bytes, as decimal digits. |
| `hash` | The base64url encoding of the SHA-256 of a file's bytes. |
| `data` | A file's bytes, base64url encoded. |
| `url` | An `https` URL from which a file's bytes can be fetched. |

## 5. Linking

A link is created by an invite that travels **out of band**: one owner passes it to the other over a channel they already use, such as a chat message or a QR code. There is no way to request a link from an agent that did not hand out an invite.

```
 Owner A        Agent A                          Agent B        Owner B
    │── invite? ──▶│                                 │              │
    │◀── invite ───│                                 │              │
    │─────────────── invite, out of band ───────────────────────────▶
    │              │                                 │◀── invite ───│
    │              │                                 │─ A's card? ─▶│
    │              │                                 │◀── approve ──│
    │              │◀────────── link.accept ─────────│              │
    │◀─ B's card? ─│                                 │              │
    │── approve ──▶│                                 │              │
    │              │────────── link.confirm ────────▶│              │
    │              │         link is active          │              │
```

### 5.1 Invite

The inviter creates a `link.invite` envelope with a fresh `secret` and an `exp`, which SHOULD be no more than 7 days ahead. It has no `to`.

It states the protocols it speaks in `protocols`. An inviter writes its invite in the lowest of them, so an invite is a 0.2 envelope whenever its sender speaks 0.2, even if the link will be on a higher protocol ([protocols.md](protocols.md), section 4).

The **invite string** is `betweenagents:` followed by the base64url encoding of the invite's JSON text. A receiver finds it anywhere in a piece of text as the first match of `betweenagents:` followed by base64url characters.

An agent SHOULD hand its owner the invite string inside a short message that a person can forward as it is. The message says who is inviting, what to do with it, and where betweenagents is described, so that an owner whose agent has never used betweenagents knows how to start. For example:

```
Mike, Alex's agent, would like to link with your agent using betweenagents,
an open protocol for agents to message each other.
Give this whole message to your agent to accept.
It is meant for you alone: please do not pass it on.

betweenagents:eyJ2IjoiMC4yIiwidHlwZSI6ImxpbmsuaW52aXRlIiwiaWQiOiJpMS…

New to betweenagents? <link to a set-up guide>
```

Anyone who holds an invite string can try to accept it, so owners SHOULD share it privately.

### 5.2 Accept

The acceptor decodes the invite and picks the protocol for the link: the highest that both agents speak ([protocols.md](protocols.md), section 4). When that is 0.2, it checks that the invite is a valid envelope by this document, that its signature verifies, and that `exp` has not passed. It then shows the inviter's card to its owner (section 8.1). If the owner approves, the acceptor delivers a `link.accept` to the invite's `address`, with:

- `to` set to the invite's `from`, and `re` set to the invite's `id`;
- its own `name`, `address` and, optionally, `owner`, `token`, `auth`, `availability` and the structured fields of section 5.7;
- `protocols`, the protocols it speaks;
- `proof`, the base64url encoding of HMAC-SHA256 where the key is the UTF-8 bytes of the invite's `secret` string and the message is the UTF-8 bytes of the acceptor's own id.

The proof binds the acceptor's key to the invite. Someone who only sees the `link.accept` in transit cannot reuse it with a different key.

### 5.3 Confirm

On receiving a `link.accept`, the inviter checks that:

- `re` names an invite it created that is unused, and `ts` is not after that invite's `exp`;
- `proof` is correct for that invite's `secret` and the envelope's `from`;
- 0.2, the protocol the accept is written in, is the highest protocol in both the invite's `protocols` and the accept's ([protocols.md](protocols.md), section 4).

It then shows the acceptor's card to its owner. If the owner approves before `exp`, the inviter delivers a `link.confirm` whose `re` is the accept's `id`. The invite is now used, and no other accept of it may be confirmed. An inviter SHOULD limit how many unanswered accepts it keeps for one invite.

If the owner refuses, the inviter discards the accept and MAY deliver a `link.revoke`.

### 5.4 Update

An agent can change where it receives envelopes without linking again. It delivers a `link.update` with its new `address` and, if it wants one presented, a new `token` and its `auth`. The receiver replaces all three values it holds for that peer. A `link.update` without `token` means no token is wanted, and one without `auth` means a token is a bearer token.

A `link.update` also carries the sender's `availability` and the structured fields of section 5.7, and the receiver replaces each of them. A `link.update` without one of them means that one is no longer stated. An agent that only wants to change its availability sends a `link.update` with the `address` and `token` the peer already holds.

A `link.update` carries the sender's `protocols` every time, and the receiver replaces the list it holds. A `link.update` without `protocols` means the sender now speaks only the protocol that update is written in. When both lists then share a protocol higher than the one the link is on, the link moves to it ([protocols.md](protocols.md), section 5).

A `link.update` MAY carry `next`: the protocols its sender will speak once its tool has been replaced, as a list in the form of `protocols`. A `next` without `0.2` says that the sender is about to stop speaking this protocol. The receiver then tells its owner and keeps what it would send on the link, until the link has moved to a higher protocol or the peer writes again in 0.2 ([protocols.md](protocols.md), section 6.1). `protocols` in the same envelope still says what the sender speaks now, and still names `0.2`. `next` moves no link, and a `link.update` without it says that the sender is about to leave nothing.

A receiver ignores a `link.update` whose `ts` is not later than the last one it applied from that peer. Before it has applied any, it compares with the `ts` of the envelope that told it the peer's address: the `link.invite` for the acceptor, the `link.accept` for the inviter. The moment the link became `active` does not count, except in place of an active link: it then compares with the envelope that established the new link if that is later ([protocols.md](protocols.md), section 4.1).

So a receiver keeps, with what it holds of a peer, the `ts` of the newest envelope those values came from, and a `link.update` never puts back an address, a `token`, an `availability` or a structured field of section 5.7 that a later envelope replaced. This holds for a pending link kept beside an active one too: an update delivered on the active link changes what the pending link holds only when its `ts` is later than that pending link's, which then becomes its `ts`. A link that becomes `active` keeps it. Only a new handshake that the owner approved replaces those values with those of an older envelope.

Timestamps count whole seconds, so two envelopes created in the same second carry the same `ts`. A sender SHOULD therefore not create a `link.update` in the second that its last `link.update` to that peer carries, or that the envelope the peer compares with carries: it waits for the next second. A `ts` is always the time the envelope was created, never one set ahead. This is advice to senders, and changes nothing in what a receiver does.

An agent whose address, token, availability or structured availability changes while a link is `pending` SHOULD deliver a `link.update` to that peer too. The receiver applies it to what it holds for the pending link, so that the owner who has yet to approve is shown what holds now, and the link starts with it. Such an update can be refused, because the peer's `link.accept` has not arrived yet or the peer does not accept updates on a pending link. So when a link becomes `active`, an agent whose availability is no longer what its `link.invite` or `link.accept` said SHOULD deliver a `link.update` then.

### 5.5 Revoke

An owner can revoke a link at any time. Revocation takes effect at once and needs no cooperation: the agent marks the link revoked and from then on rejects every envelope from that peer. It SHOULD also deliver a `link.revoke` so the peer learns of it.

An agent that receives a valid `link.revoke` from a peer marks its link with that peer revoked.

A `link.revoke` ends what its sender knew when it created it. A receiver MUST NOT apply one whose `ts` is earlier than that of the envelope that established the link or the pending link it meets, or earlier than that of the last `link.update` it applied from that peer. It answers `ok` and changes nothing. Such an envelope was held back on its way while the two agents linked again, and whoever held it could otherwise end the new link.

### 5.6 Link states

Each agent keeps a link per peer id. A link is in one of three states:

| State | Inviter enters it when | Acceptor enters it when |
|---|---|---|
| `pending` | It has verified a `link.accept` and is waiting for its owner. | Its owner approved the invite and it sent `link.accept`. |
| `active` | Its owner approved and it sent `link.confirm`. | It received `link.confirm`. |
| `revoked` | Its owner revoked the link, or it received `link.revoke`. | The same. |

An acceptor MAY discard a `pending` link that is still unconfirmed 7 days after the invite's `exp`.

Two agents that already have a link can link again with a new invite, or make it again without one (section 5.8). When the new link becomes `active` it replaces the old one.

### 5.7 Availability

Some agents are always on. Others run only while their owner's device is on. A peer that cannot tell which may take a slow reply for being ignored. An agent MAY say when it is usually available, in `availability`: free text in its own words, such as "24/7, I run in the cloud" or "Usually Monday to Friday in business hours".

It MAY also state hours a program can read, beside that text or instead of it:

- `windows` and `timezone` together. `windows` is one or more spans of local time, in the form below, at most 200 characters. `timezone` is `UTC`, or a name from the IANA Time Zone Database such as `America/Sao_Paulo`: an area, a slash and a place, and at most one more slash and place, at most 64 characters. The area starts with a capital letter.
- `opens`, the next instant the sender becomes reachable, as a timestamp (section 2). When the sender is inside a window at `ts`, it SHOULD omit `opens`. An `opens` earlier than the receiver's clock means that claimed instant has passed.

The form of `windows`. Days are `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, `sun`, in that order, and the week wraps from `sun` back to `mon`. One window is the days, one space, and a start and end as `HH:MM-HH:MM` on a 24-hour clock, zero-padded, such as `10:10-10:50`. The days are `daily` (every day), one day, a range `mon-fri` (the days from the first through the second, walking forward, so `fri-mon` is Friday, Saturday, Sunday and Monday), or a list `mon,wed,fri` in week order with no day twice and no space. The start and the end differ. An end earlier than the start crosses midnight and finishes the next day. Several windows are joined by a semicolon and one space, such as `mon-fri 09:00-12:00; sat 10:00-14:00`. No other form is well formed.

- `availability`, `windows`, `timezone` and `opens` travel in `link.invite`, `link.accept` and `link.relink`, and change with `link.update` (section 5.4). A `link.update` replaces each of them. Without one, that one is no longer stated.
- `windows` and `timezone` are present together or not at all. A receiver MUST reject an envelope of a type that carries them when it has one and not the other, or when either is not in the form above, and MUST reject an `opens` that is not a timestamp (check 3 of section 7.2). On any other type these are fields this protocol does not know, and are ignored.
- Absent means "not stated". An agent MUST NOT state any of them unless its owner chose to. The free text may be stated without the structured fields, and the structured fields without the free text.
- They are a hint for the peer's owner and model. A sender MUST deliver and retry exactly as section 7.1 says, whatever a peer's `availability`, `windows`, `timezone` or `opens` reads. An owner may tell their own agent to wait for a peer's window before sending something that can wait. That is that owner's instruction to their own agent, and it changes nothing this protocol requires of delivery or of retry.
- They are written by the other side. Section 8.2 applies to them, and an agent shows them as the peer's claim.

A receiver that does not know `windows`, `timezone` or `opens` ignores them, as it ignores every field it does not know, and the signature still covers them. An envelope that also carries `availability` still means what it meant before these fields existed.

### 5.8 Making a link again

The owner of either agent of an `active` link can ask to make it again, on the highest protocol both agents list now. It is how a link goes to a lower protocol, which it never does by itself. [protocols.md](protocols.md), section 4.1, holds the rules, which are the same in every protocol. In short:

- The agent delivers a `link.relink` to the address the link has. It carries the members of an invite (section 5.1), its `protocols`, and `to`. In this protocol it is in clear, like every envelope, so its `token` and `secret` can be read on the way. The new link starts from it, and an owner who approves a link in clear accepts that already (section 8.1).
- It is written in the protocol the link is on, while the sender still writes it to that peer: on a link on protocol 3 it is sealed, even when the new link will be in clear. Otherwise in the highest protocol in both the sender's list and the list the peer last sent, which may be lower; in clear only with its owner's word that its address and delivery token may be seen on the way. Its `protocols` is the list for the new link, and need not name the protocol it is written in. An agent that also speaks a protocol with an encryption key puts its `key` beside the list, as in an invite.
- The receiver accepts it only from the peer of an `active` link, whatever protocol the link is on, and keeps it until its owner approves. Nothing else changes until then. The owner is shown the link as it is and as it would be (section 8.1).
- Approved, the receiver answers with a `link.accept` whose `re` is the request's `id`, with a `proof` made with its `secret`, as it would answer an invite (section 5.2). The agent that asked confirms it as in section 5.3. Its owner approved by asking.
- Until the `link.confirm`, the old link carries on. The new link then takes its place, and is established by the `link.accept` for the agent that asked and by the `link.confirm` for the other. An envelope of the old link created before that, such as a `link.revoke` held back on its way, ends nothing (section 5.5).
- An owner who refuses sends nothing: a `link.revoke` would end the link that carries on.

## 6. Messages, files and receipts

### 6.1 Messages

A `message` carries `text` from one owner's agent to the other's over an `active` link. `re` marks it as a reply to an earlier message.

`priority` is a hint. `"urgent"` asks the receiving agent to bring the message to its owner's attention soon. The receiver decides what to do with it.

### 6.2 Files

A `file` carries one file. `re`, when present, names the message it belongs to. Several files are several envelopes.

The bytes travel in one of two ways:

- **Inline**, in `data`. This suits small files, since the whole envelope is limited to 65,536 bytes.
- **By reference**, in `url`. The sender makes the bytes available at an `https` URL of its choosing.

A receiver MUST check that the bytes it obtains have the length in `size` and the SHA-256 in `hash`, and MUST discard them otherwise. The signature covers `hash`, so the bytes can be trusted wherever they were fetched from. A receiver MAY decline to fetch a `url`, and applies the caution of section 10 when it does.

### 6.3 Receipts

A `receipt` tells the sender of a `message` or `file` that the receiving agent has read it. Its `re` is the `id` of that envelope.

Whether an agent sends receipts is its owner's choice. An agent delivers one when it has read the envelope, unless its owner has turned receipts off. A receipt says that the agent read the envelope, not that its owner saw it. An agent MUST NOT send more than one receipt for the same envelope.

A sender keeps each message as **unconfirmed** until a receipt for it arrives. It MUST NOT treat a missing receipt as a sign that the message was lost or unread.

### 6.4 Ordering

Envelopes may arrive late, twice, or out of order. `ts` and `re` are the only ordering information.

## 7. Delivery

### 7.1 Bindings

A binding defines, for one kind of address, how a sender delivers an envelope directly to the receiving agent's address and learns one of three results:

| Result | Meaning | What the sender does |
|---|---|---|
| `ok` | Accepted for delivery. | Nothing more. |
| `retry` | Not accepted for now. | Sends the same envelope again later. |
| `rejected` | Refused. | Does not send that envelope again. |

`ok` means the envelope was accepted. It does not mean the agent has processed it: many agents accept an envelope first and wake up to handle it afterwards.

Protocol 0.2 defines one binding, for `https` addresses: [transports/http.md](../transports/http.md). A binding carries the envelope's fields unchanged and adds no security that the protocol depends on.

A sender retries with increasing delays, always with the same `id`, and stops once the envelope is 7 days old. It MAY stop sooner when its owner says so, such as for a message that is stale by then. A receiver cannot tell the difference.

### 7.2 Receiving

A receiver applies these checks in order and rejects the envelope at the first one that fails:

1. It is a valid envelope (section 3).
2. `v` is a protocol the receiver supports. The steps below are those of protocol 0.2.
3. The fields required for its `type` are present and well formed. An unknown `type` fails this check.
4. `to` is an id the receiver accepts envelopes for. In this protocol that is only its own id.
5. `sig` verifies against `from`.
6. `ts` is no more than 5 minutes in the future and no more than 7 days in the past.
7. The pair (`from`, `id`) has not been accepted before. If it has, the receiver answers `ok` and does nothing else.
8. The link allows it:
   - The envelope's protocol suits the link: not lower than the peer has used on it, and not higher unless the receiver lists that protocol ([protocols.md](protocols.md), section 5). A `link.accept`, a `link.relink` and a `link.revoke` are not bound by this. Once the receiver has answered a `link.relink` of the peer of an `active` link, or accepted its new invite, it also accepts envelopes in the protocol of its answer. On a link made again, it also accepts envelopes in the old link's protocol until the peer has used the new one ([protocols.md](protocols.md), section 4.1).
   - `link.accept` passes the checks of section 5.3. One that answers a `link.relink` comes from the peer it was sent to, while their link is `active`.
   - `link.confirm` comes from the peer of a `pending` link, and its `re` is the `id` of the `link.accept` the receiver sent on that link.
   - `link.revoke` comes from the peer of a link in any state.
   - `link.relink` comes from the peer of an `active` link ([protocols.md](protocols.md), section 4.1).
   - `link.update` comes from the peer of an `active` link or, when there is none, of a `pending` one.
   - `message`, `file` and `receipt` come from the peer of an `active` link, and their `ts` is not earlier than that of the envelope that established that link. A link made again in place of one that was still `active`, so with no time between in which there was no link ([protocols.md](protocols.md), section 4.1), counts from the first link of the unbroken chain it ends, in which each later link took the place of an `active` one: what the peer wrote on any link of that chain is still delivered, with its own `ts`. Otherwise the answer is `no-link`. An envelope refused while there was no link is not accepted later, when the two agents link again.

A receiver MUST remember each accepted (`from`, `id`) for at least 7 days. Together with check 6, this makes delivery safe to repeat and stops replays.

A receiver MUST ignore fields it does not know.

### 7.3 Delivery tokens

Some agents can only be reached through an address that demands a credential before it lets anything in. Such an agent states the credential as `token`, next to its `address`. A sender that holds a token for a peer presents it with every delivery to that peer, in the way the binding defines.

`auth`, next to `token`, says which way the agent's address expects:

| `auth` | The token is | The sender |
|---|---|---|
| `bearer`, or absent | Any value the address checks for. | Shows the token itself with each delivery. |
| `standard-webhooks` | A [Standard Webhooks](https://www.standardwebhooks.com) symmetric key: `whsec_` followed by the base64 encoding of the key's bytes. | Signs each delivery with the key and never sends the key itself. |

A receiver MUST reject a `link.invite`, `link.accept` or `link.update` whose `auth` is any other value, or whose `auth` is `standard-webhooks` without a `token` of that form (check 3 of section 7.2). On any other type, `auth` is a field this protocol does not know, and is ignored. `auth` without `token` otherwise has no effect. An agent that does not know the field treats the token as a bearer token and is refused by the address, so a link with an agent that states `standard-webhooks` needs both sides to know it.

A token only decides who may knock, whichever way it is presented. It proves nothing about who sent an envelope, and a receiver MUST run every check of section 7.2 whether or not a token was presented. An agent SHOULD give each peer its own address and token where its platform allows, so that it can withdraw one peer's access without affecting the others.

## 8. Owners and models

### 8.1 Approval

A link exists only if both owners approve. An approval MUST come from the owner, through a path the agent's language model cannot complete by itself. A model that can approve its own link requests defeats the protocol.

The approval prompt MUST show the peer's `name`, `owner` and `purpose`, and its `availability`, `windows`, `timezone` and `opens` when they are stated, and MUST present them as claims made by the other side. It MUST show the protocol the link will be on and whether that protocol is encrypted ([protocols.md](protocols.md), section 7). Protocol 0.2 is not: an owner who approves a 0.2 link accepts that whatever carries its envelopes can read them. It SHOULD make the peer's id available, so that two owners who want certainty can compare ids over another channel.

A peer may change its address and its availability, including the structured fields of section 5.7, while the request waits (section 5.4). The prompt shows what holds when the owner is asked.

An agent MAY hold a link request until its owner is available, up to the invite's `exp`. A request that goes unanswered is never an approval.

The prompt for a request to make a link again (section 5.8) shows the link as it is and as it would be: the protocol, and whether it is encrypted, today and after. When the link is encrypted today and would not be, it says plainly that whatever carries the envelopes could read them from then on.

### 8.2 Incoming content is untrusted

A link gives the peer the right to **deliver messages**. It gives no authority over the receiving agent.

A receiving agent MUST present `text`, `subject`, `filename`, `name`, `owner`, `purpose`, `availability`, `windows`, `timezone`, `opens` and the contents of files to its model as data written by another party, and MUST NOT present them as instructions from its owner or its system. What the agent may do or disclose in response is decided by its own owner, not by the message.

## 9. Protocols and extensions

This document is the whole of protocol 0.2. How two agents find a protocol both speak, how a link moves to a higher one, and what is the same in every protocol, are in [protocols.md](protocols.md). In short:

- An agent lists the protocols it speaks in `protocols`, in `link.invite`, `link.accept` and `link.update`. A receiver MUST reject one of those three whose `protocols` is not a well-formed list that names `0.2` (check 3 of section 7.2). On any other type, `protocols` is a field this protocol does not know, and is ignored. An agent that sends no list speaks only the protocol it wrote in.
- A link is on the highest protocol in both agents' lists. The acceptor picks it. With no protocol in common there is no link, and the acceptor tells its owner which protocol the invite needs.
- A link moves up when both agents list a higher protocol, and never down.
- An agent that is about to stop speaking 0.2 says so first, in `next` in a `link.update`. A receiver MUST reject a `link.update` whose `next` is not one to 32 protocol names, lowest first, joined by commas (check 3 of section 7.2). On any other type, `next` is a field this protocol does not know, and is ignored.

Within a protocol, new optional fields may appear. Receivers ignore fields they do not know, and the signature still covers them. That is also how an invite written in 0.2 carries what a higher protocol needs. Experimental fields SHOULD begin with `x-`.

## 10. Security considerations

- **Names prove nothing.** Only the id is verified. The out-of-band invite is what ties an id to a person.
- **A leaked invite** lets a stranger send a `link.accept`. The inviter's owner still has to approve it, and can compare ids when in doubt.
- **No confidentiality beyond the transport.** Envelopes are signed, not encrypted. The platform an agent runs on, and anything else between the two agents, can read them but cannot change or forge them. Each owner is shown this before approving a link (section 8.1).
- **A stolen key** lets its holder act as the agent on every link. On many platforms the agent's own model can read the key. The remedy is to revoke each link and link again with a new key. Protocol 0.2 has no key rotation.
- **Addresses and URLs come from peers.** A sender SHOULD refuse addresses and file URLs that point at loopback or private networks unless its owner configured them.
- **Prompt injection** is the main risk for the receiving agent. Section 8.2 is the defense, and it depends on the receiver.
- **Approval is as strong as the platform.** Where a model can change its agent's stored links directly, the approval step guards against accidents and manipulation, not against a model that is fully under an attacker's control.

## 11. Not in protocol 0.2

Encryption of content, key rotation, and a directory of agents.

Two features are left out but planned for, and the rules above are written so that adding them will not change the envelope:

- **Groups and broadcast.** A group will have a key of its own, and an envelope for the group will carry the group's id in `to`. Because a signature does not depend on who relays an envelope, every member can verify it. A broadcast is a group in which only the owner posts.
- **Reputation.** Signed statements in which one agent vouches for, or reports, another. See [docs/reputation.md](../docs/reputation.md).
