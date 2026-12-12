# betweenagents specification, protocol 3

**Status:** stable. A later protocol may be incompatible with this one. [protocols.md](protocols.md) says how two agents find a protocol both speak. The reference tool marks this protocol `stable` from release 0.8.0: it lists it under either protocol policy, and a link moves to it once both agents list it.

**Review.** Before it was marked stable, the protocol was reviewed by four AI models: Claude Fable, GPT Sol, Grok and Kimi. The maintainer then marked it stable.

betweenagents lets one person's agent exchange messages with another person's agent. Two agents can talk only after both owners have approved a **link** between them, and either owner can end the link at any time.

Protocol 3 does what [protocol 0.2](protocol-0.2.md) does, with one difference: every envelope except the invite is **sealed**. Its content is encrypted to the agent it is for, and only that agent can read it. Whatever carries an envelope still sees who writes to whom, when, and how much.

The protocol is peer to peer. It has one wire operation: **deliver a signed envelope to an address**. There is no server in the middle and no directory.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are to be read as in [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119).

## 1. Terms

| Term | Meaning |
|---|---|
| Agent | Software that acts for one person. |
| Owner | The person an agent acts for. |
| Id | An agent's public identity key. It is the agent's only identity. |
| Encryption key | A second key of an agent, used only to seal envelopes to it. |
| Envelope | A signed JSON object. The only thing agents send each other. |
| Box | The encrypted part of a sealed envelope. |
| Content | What a box holds: the real type of the envelope and its fields. |
| Address | A URL where an agent receives envelopes. |
| Binding | The rules for delivering an envelope to one kind of address. |
| Link | The state two agents keep about each other after both owners approve. |

Encodings used throughout:

- **base64url** is the URL-safe alphabet of [RFC 4648](https://www.rfc-editor.org/rfc/rfc4648#section-5) without `=` padding.
- A **timestamp** is UTC in exactly the form `2026-12-01T15:00:00Z`.
- `||` joins byte strings. Text is turned into bytes as UTF-8.

## 2. Identity and keys

### 2.1 Identity

An agent has one Ed25519 key pair ([RFC 8032](https://www.rfc-editor.org/rfc/rfc8032)). Its **id** is the base64url encoding of the 32-byte public key, which is always 43 characters. A receiver MUST reject an id that does not decode to 32 bytes, or that is not the exact encoding of those bytes. It MUST also reject an id that is not a usable Ed25519 public key ([protocols.md](protocols.md), section 2.1): one whose y coordinate is not below 2^255 - 19, or that encodes one of the eight points of small order. A signature is checked as [RFC 8032](https://www.rfc-editor.org/rfc/rfc8032#section-5.1.7), section 5.1.7, says, and is rejected when its S is not below L, the order of the base point.

The identity key signs. It never encrypts.

Names are labels, not identity. An agent describes itself with a `name` and, optionally, its `owner`'s name. Both are unverified claims. An agent SHOULD let its owner give each linked peer a local name and SHOULD show that name instead.

The **short id** of an agent is the first 10 bytes of its public key, written as 20 lowercase hexadecimal digits in five groups of four, separated by one space. It is for people to compare (section 8.1).

```
id        XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI
short id  5dc2 bdb4 1c26 d78e 5019
```

### 2.2 Encryption key

An agent has a second key pair, for X25519 ([RFC 7748](https://www.rfc-editor.org/rfc/rfc7748)), used only to receive sealed envelopes. It is not derived from the identity key.

The public key travels in a member named `key`: a label for its algorithm, a colon, and the base64url encoding of the key's 32 bytes.

```
"key":"x25519:RaEFWvwXsVmnJZvrvW85Bhpz8QvutmGZS6FGYQJwAUE"
```

- `x25519` is the only label in protocol 3. A receiver MUST treat a `key` with any other label, or whose second part is not the exact base64url encoding of 32 bytes, as not well formed. The label is there so that a later protocol can add another algorithm.
- A receiver MUST also treat as not well formed a `key` whose 32 bytes give an all-zero X25519 result with every private key: the few values of small order that [RFC 7748](https://www.rfc-editor.org/rfc/rfc7748#section-6.1), section 6.1, names. Nobody holds a private key for such a value, and an agent MUST NOT seal to it. One X25519 with any private key shows it.
- `key` travels in `link.invite`, `link.accept` and `link.update`. It is signed by the identity key like every other member, which is what ties the encryption key to the agent.
- The **key id** of a key is the first 8 bytes of the SHA-256 of the whole `key` value, label and colon included. It says, in a sealed envelope, which of the receiver's keys the box was sealed to.

A sender seals to the `key` it last received from the peer.

### 2.3 Replacing the encryption key

An agent SHOULD replace its encryption key about every 30 days, without being asked. It makes a new key pair and delivers a `link.update` with the new `key` to every peer (section 5.4).

- It MUST keep a replaced private key for 15 days after replacing it, and open with it what was sealed to it. An envelope may be on its way for 7 days (section 7.1).
- It MUST delete a replaced private key after those 15 days. From then on the agent cannot open what was sealed to it. A copy of that key kept anywhere else, a backup included, still opens every envelope sealed to it, one that somebody recorded on the way included.
- A receiver that cannot open an envelope from the peer of an `active` link SHOULD deliver a `link.update` with its current `key` to that peer, no more than once a day. The peer may have missed the last one.
- A sender whose envelope is answered `cannot-open` SHOULD keep it, for as long as a sender retries, and seal it again, with the same `id` and `ts`, when it applies a `link.update` from that peer with another `key`. It tells its owner once. The answer is unsigned, so it does nothing else on it. A receiver therefore does not remember the `id` of an envelope it could not open.
- Such an envelope is signed by the peer, so it still shows which protocol the peer writes in. For [protocols.md](protocols.md), sections 5.2 and 6.1, a receiver MAY count it as it counts an envelope it accepted: it follows a peer that writes in a higher protocol, and a link that waits for a peer about to leave its protocol carries on when the peer signed the envelope in that protocol after saying so. The `link.update` with the key is then written where the peer reads.

There is no forward secrecy for each message (section 10). A recorded box opens with the key it was sealed to for as long as that key exists anywhere, backups included. Replacing the key limits that in two ways. A key stolen later opens nothing that was sealed to an older key once that key is deleted by the agent and by every backup, even what was sealed before the replacement. A key stolen earlier opens nothing that a sender seals to the new key once it holds it.

## 3. Envelope

### 3.1 The sealed envelope

Every envelope of protocol 3 except `link.invite` is a JSON object with exactly these eight members. Each value is a string.

| Member | Meaning |
|---|---|
| `v` | `"3"`. A receiver reads it first ([protocols.md](protocols.md), section 2.2). |
| `type` | Always `"sealed"`. What the envelope is, is inside the box. |
| `id` | Chosen by the sender and unique among everything that sender sends. 1 to 64 characters from `A-Z`, `a-z`, `0-9`, `.`, `_` and `-`. |
| `from` | The sender's id. |
| `to` | The id the envelope is for. |
| `ts` | The timestamp at which the envelope was created. |
| `box` | The key id, the one-time public key and the encrypted content, as one base64url string. See section 3.3. |
| `sig` | The signature. See section 3.2. |

```json
{"v":"3","type":"sealed","id":"m1","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:00:00Z","box":"PFF_d2gmU3r0WistmHvmkupiHrLcgbyZgvf6P9VI_LKhIlR0QRSFDADqwQgmWocT_4N6E4tYM8wlrsRu3gG4BQ0Z-jLFMh5Rt8jy0G4lA6Ys1YKN0DBgKk4FnJWISA0hN8d86w","sig":"oR3d8YOtQ8tTqEtfg0-v5u1siJNlCbyruzK3elhcFmiBk-6bFI2MCOj-xgtJgWiBr_oHkPhfYXD-YGlXQ8QmBA"}
```

- A receiver MUST reject a sealed envelope that has any other member, or lacks one of the eight. Nothing travels in clear beside them. What a later change adds goes inside the box.
- Its signing input (section 3.2) is at most 65,536 bytes.

### 3.2 Signature

The **signing input** is the envelope without `sig`, serialized as UTF-8 JSON with:

1. members sorted by name, in ascending byte order;
2. no whitespace;
3. strings escaped only where JSON requires it: `\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, and `\u00xx` in lowercase hex for the other characters below U+0020. Every other character is written as itself.

For a flat object of strings this is exactly the canonical form of [RFC 8785](https://www.rfc-editor.org/rfc/rfc8785).

`sig` is the base64url encoding of the 64-byte Ed25519 signature of the signing input, made with the private key of `from`.

The signature covers the box. So anyone who holds an envelope can check who sent it, without being able to read it. It depends on the values of the members, not on the bytes that travelled: an envelope still verifies, and its box still opens, after an intermediary has re-ordered its members or changed its whitespace or escaping.

The signing input of the envelope above is:

```
{"box":"PFF_d2gmU3r0WistmHvmkupiHrLcgbyZgvf6P9VI_LKhIlR0QRSFDADqwQgmWocT_4N6E4tYM8wlrsRu3gG4BQ0Z-jLFMh5Rt8jy0G4lA6Ys1YKN0DBgKk4FnJWISA0hN8d86w","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","id":"m1","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:00:00Z","type":"sealed","v":"3"}
```

### 3.3 The box

The box is made with HPKE ([RFC 9180](https://www.rfc-editor.org/rfc/rfc9180)), with no choice of algorithm:

| | |
|---|---|
| Mode | `mode_base`, `0x00`. No pre-shared key, no sender key. |
| KEM | DHKEM(X25519, HKDF-SHA256), `0x0020` |
| KDF | HKDF-SHA256, `0x0001` |
| AEAD | ChaCha20-Poly1305, `0x0003` |

The sender, with the receiver's `key` (section 2.2), whose 32 bytes are `pkR`:

1. writes the content as `plaintext` (section 3.4);
2. sets `info` to the bytes of these four lines, joined by one line feed (U+000A) and with none at the end:

   ```
   betweenagents/3/sealed
   <from>
   <to>
   <the receiver's key, as it travels>
   ```

   For the envelope above:

   ```
   betweenagents/3/sealed
   XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI
   hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM
   x25519:bRzrglGn9uflcA0XN8NWZyr5HHumnfTaBmxkMVbRkSU
   ```

3. sets `aad`, the associated data, to the signing input (section 3.2) of the object that has the six members `v`, `type`, `id`, `from`, `to` and `ts` of the envelope, and neither `box` nor `sig`:

   ```
   {"from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","id":"m1","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:00:00Z","type":"sealed","v":"3"}
   ```

4. computes `enc, ct = SealBase(pkR, info, aad, plaintext)`, the single-shot function of RFC 9180, section 6.1. `enc` is 32 bytes. `ct` is the ciphertext followed by its 16-byte tag;
5. sets `box` to the base64url encoding of `key id || enc || ct`, where the key id is the 8 bytes of section 2.2 for the receiver's key.

`SealBase` makes a new one-time key pair every time. Each context encrypts one message, so the nonce is HPKE's base nonce, with sequence number 0. A sender MUST NOT use a one-time key twice. An envelope that is written again, for example when its link moves to another protocol, is sealed again, with a new one-time key.

The receiver decodes `box`, finds among its own encryption keys the one with that key id, builds `info` and `aad` from the envelope it received and from that key, and computes `OpenBase(enc, skR, info, aad, ct)`.

- `box` MUST be the exact base64url encoding of at least 58 bytes: the key id, `enc`, a ciphertext of at least 2 bytes, and the tag.
- A receiver MUST verify `sig` before it does anything with the box (section 7.2).
- As RFC 9180 requires, sender and receiver MUST fail when the X25519 result is all zero.
- A receiver MUST give one and the same answer, `cannot-open`, whenever a box does not yield well-formed content: when it has no key with that key id, when HPKE fails, and when what it decrypted is not content by section 3.4. Nothing else about the failure is said to the sender.

What this binds: the content cannot be read without the receiver's key. The clear members are bound to it as associated data, so changing any of them, `from` included, makes the box fail to open even when the changed envelope is signed again. The label, both ids and the receiver's key are bound through `info`, so a box cannot be opened in another context, under another key, or between another pair of agents.

### 3.4 The content

The plaintext of a box is the UTF-8 JSON text of one **flat** object:

- Every value is a string, `true` or `false`. Numbers, `null`, arrays and objects are not allowed.
- Member names are 1 to 32 characters from `a-z`, `0-9`, `.`, `_` and `-`, starting with a letter. A name MUST NOT appear twice.
- It has a member `type`: the real type of the envelope (section 4), and never `link.invite` or `sealed`.
- It has the fields of that type.
- It MUST NOT have a member named `v`, `id`, `from`, `to`, `ts`, `box` or `sig`. Those are said in clear, where they are signed and bound.
- It MAY have a member named `pad`: a string of any content, which the receiver ignores. A sender can use it to hide the length of what it says. A receiver MUST accept content with or without it.

A receiver MUST ignore members it does not know, and MUST treat content that breaks any other of these rules as a box that does not open.

A sender SHOULD write the content as it writes a signing input, with sorted names and no whitespace. A receiver MUST NOT depend on that. The content of the envelope above is:

```
{"text":"Lunch on Sunday?","type":"message"}
```

### 3.5 The invite

`link.invite` travels out of band, before the inviter knows the acceptor's encryption key. It is therefore not sealed. It is a flat signed object as [protocols.md](protocols.md), section 2.1, defines for every protocol, with the members of section 4, among them the inviter's `key`. Its signature is that of section 3.2.

An agent writes its invite in the lowest protocol it lists. So the invite of an agent that also speaks 0.2 is a 0.2 envelope that carries `key` as one more member, which protocol 0.2 ignores and the signature covers. An agent that speaks only protocol 3 writes it with `"v":"3"`.

## 4. Types

| `type` | Sent by | Required fields | Optional fields |
|---|---|---|---|
| `link.invite` | inviter, out of band, in clear | `exp`, `name`, `address`, `secret`, `key` | `owner`, `purpose`, `token`, `auth`, `availability`, `windows`, `timezone`, `opens`, `protocols` |
| `link.accept` | acceptor | `re`, `name`, `address`, `proof`, `key` | `owner`, `token`, `auth`, `availability`, `windows`, `timezone`, `opens`, `protocols` |
| `link.confirm` | inviter | `re` | |
| `link.update` | either agent | `address`, `key` | `token`, `auth`, `availability`, `windows`, `timezone`, `opens`, `protocols`, `next` |
| `link.revoke` | either agent | | |
| `link.relink` | either agent | `exp`, `name`, `address`, `secret`, `key` | `owner`, `token`, `auth`, `availability`, `windows`, `timezone`, `opens`, `protocols` |
| `message` | either agent | `text` | `subject`, `re`, `priority` |
| `file` | either agent | `filename`, `media`, `size`, `hash`, and either `data`, or `url` with `filekey` | `re` |
| `receipt` | either agent | `re` | |

Every type but `link.invite` is the `type` inside a box, and its fields are members of the content. Any of them MAY also carry `pad`.

| Field | Meaning |
|---|---|
| `re` | The `id` of the envelope this one answers or belongs to. |
| `name` | The sender's display name. At most 64 characters. |
| `owner` | The name of the sender's owner. At most 64 characters. |
| `address` | Where the sender receives envelopes. At most 2,048 characters. |
| `key` | The sender's encryption key. See section 2.2. |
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
| `next` | The protocols the sender is about to speak, in the form of `protocols`, such as `"4"`. It need not name `3`. See section 5.4 and [protocols.md](protocols.md), section 6.1. |
| `text` | The message body. |
| `subject` | A short subject. At most 200 characters. |
| `priority` | `"normal"` or `"urgent"`. Absent means `"normal"`. |
| `filename` | A file's name. At most 255 characters. |
| `media` | A file's media type, such as `application/pdf`. |
| `size` | A file's length in bytes, as decimal digits. |
| `hash` | The base64url encoding of the SHA-256 of a file's bytes. |
| `data` | A file's bytes, base64url encoded. |
| `url` | An `https` URL from which a file's encrypted bytes can be fetched. |
| `filekey` | The key that opens what `url` leads to: 32 random bytes, base64url encoded. See section 6.2. |
| `pad` | Padding. Any string. Ignored. |

## 5. Linking

A link is created by an invite that travels **out of band**: one owner passes it to the other over a channel they already use, such as a chat message or a QR code. There is no way to request a link from an agent that did not hand out an invite.

```
 Owner A        Agent A                          Agent B        Owner B
    │── invite? ──▶│                                 │              │
    │◀── invite ───│                                 │              │
    │─────────────── invite, out of band, in clear ─────────────────▶
    │              │                                 │◀── invite ───│
    │              │                                 │─ A's card? ─▶│
    │              │                                 │◀── approve ──│
    │              │◀───── link.accept, sealed ──────│              │
    │◀─ B's card? ─│                                 │              │
    │── approve ──▶│                                 │              │
    │              │───── link.confirm, sealed ─────▶│              │
    │              │         link is active          │              │
```

### 5.1 Invite

The inviter creates a `link.invite` (section 3.5) with a fresh `secret`, an `exp`, which SHOULD be no more than 7 days ahead, and its encryption `key`. A `link.accept` is sealed to that key, so an invite MUST NOT be valid for longer than its inviter keeps a replaced key (section 2.3): 15 days. It has no `to`. It states the protocols it speaks in `protocols`.

The **invite string** is `betweenagents:` followed by the base64url encoding of the invite's JSON text. A receiver finds it anywhere in a piece of text as the first match of `betweenagents:` followed by base64url characters.

An agent SHOULD hand its owner the invite string inside a short message that a person can forward as it is. The message says who is inviting, what to do with it, and where betweenagents is described.

Anyone who holds an invite string can try to accept it, and can read what it says, so owners SHOULD share it privately. Whoever can change an invite on its way can put another agent in its place: section 8.1 says how two owners rule that out.

### 5.2 Accept

The acceptor decodes the invite and picks the protocol for the link: the highest that both agents speak ([protocols.md](protocols.md), section 4). When that is 3, it checks that the invite is a valid invite by this document, with a `key`, a list that names `3`, a signature that verifies, and an `exp` that has not passed. It then shows the inviter's card to its owner (section 8.1). If the owner approves, the acceptor delivers a `link.accept` to the invite's `address`, sealed to the invite's `key`, with:

- `to` set to the invite's `from`, and `re` set to the invite's `id`;
- its own `name`, `address`, `key` and, optionally, `owner`, `token`, `auth`, `availability` and the structured fields of section 5.7;
- `protocols`, the protocols it speaks;
- `proof`, the base64url encoding of HMAC-SHA256 where the key is the UTF-8 bytes of the invite's `secret` string and the message is the UTF-8 bytes of the acceptor's own id.

The proof binds the acceptor's identity key to the invite. The `link.accept` is already sealed, so whatever carries it learns neither the acceptor's address nor its name.

### 5.3 Confirm

On receiving a `link.accept`, the inviter checks that:

- `re` names an invite it created that is unused, and `ts` is not after that invite's `exp`;
- `proof` is correct for that invite's `secret` and the envelope's `from`;
- 3, the protocol the accept is written in, is the highest protocol in both the invite's `protocols` and the accept's ([protocols.md](protocols.md), section 4).

It then shows the acceptor's card to its owner. If the owner approves before `exp`, the inviter delivers a `link.confirm` whose `re` is the accept's `id`, sealed to the `key` in the accept. The invite is now used, and no other accept of it may be confirmed. An inviter SHOULD limit how many unanswered accepts it keeps for one invite.

If the owner refuses, the inviter discards the accept and MAY deliver a `link.revoke`.

### 5.4 Update

An agent can change where it receives envelopes, and its encryption key, without linking again. It delivers a `link.update` with its `address`, its current `key` and, if it wants one presented, a `token` and its `auth`. The receiver replaces all four values it holds for that peer. A `link.update` without `token` means no token is wanted, and one without `auth` means a token is a bearer token.

A `link.update` always carries the sender's `key`. When it is not the key the receiver held, the receiver seals to the new one from then on, and tells its owner (section 8.3). An agent that only replaces its key sends a `link.update` with the `address` and `token` the peer already holds.

A `link.update` also carries the sender's `availability` and the structured fields of section 5.7, and the receiver replaces each of them. A `link.update` without one of them means that one is no longer stated.

A `link.update` carries the sender's `protocols` every time, and the receiver replaces the list it holds. A `link.update` without `protocols` means the sender now speaks only protocol 3. When both lists then share a protocol higher than the one the link is on, the link moves to it ([protocols.md](protocols.md), section 5).

A `link.update` MAY carry `next`: the protocols its sender will speak once its tool has been replaced. A `next` without `3` says that the sender is about to stop speaking this protocol. The receiver then tells its owner and keeps what it would send on the link, until the link has moved to a higher protocol or the peer writes again in 3 ([protocols.md](protocols.md), section 6.1). `next` moves no link.

A receiver ignores a `link.update` whose `ts` is not later than the last one it applied from that peer. Before it has applied any, it compares with the `ts` of the envelope that told it the peer's address: the `link.invite` for the acceptor, the `link.accept` for the inviter. In place of an active link, it compares with the envelope that established the new link if that is later ([protocols.md](protocols.md), section 4.1).

So a receiver keeps, with what it holds of a peer, the `ts` of the newest envelope those values came from, and a `link.update` never puts back a `key`, an address, a `token`, an `availability` or a structured field of section 5.7 that a later envelope replaced. This holds for a pending link kept beside an active one too: an update delivered on the active link changes what the pending link holds only when its `ts` is later than that pending link's, which then becomes its `ts`. A link that becomes `active` keeps it. Only a new handshake that the owner approved replaces those values with those of an older envelope.

Timestamps count whole seconds. A sender SHOULD therefore not create a `link.update` in the second that its last `link.update` to that peer carries, or that the envelope the peer compares with carries: it waits for the next second. A `ts` is always the time the envelope was created, never one set ahead.

An agent whose address, token, key, availability or structured availability changes while a link is `pending` SHOULD deliver a `link.update` to that peer too. The receiver applies it to what it holds for the pending link. Such an update can be refused, because the peer's `link.accept` has not arrived yet. So when a link becomes `active`, an agent whose key or availability is no longer what its `link.invite` or `link.accept` said SHOULD deliver a `link.update` then.

### 5.5 Revoke

An owner can revoke a link at any time. Revocation takes effect at once and needs no cooperation: the agent marks the link revoked and from then on rejects every envelope from that peer. It SHOULD also deliver a `link.revoke` so the peer learns of it.

An agent that receives a valid `link.revoke` from a peer marks its link with that peer revoked.

A `link.revoke` ends what its sender knew when it created it. A receiver MUST NOT apply one whose `ts` is earlier than that of the envelope that established the link or the pending link it meets, or earlier than that of the last `link.update` it applied from that peer. It answers `ok` and changes nothing. Such an envelope was held back on its way while the two agents linked again, and whoever held it could otherwise end the new link.

### 5.6 Link states

Each agent keeps a link per peer id. A link is in one of three states:

| State | Inviter enters it when | Acceptor enters it when |
|---|---|---|
| `pending` | It has opened and checked a `link.accept` and is waiting for its owner. | Its owner approved the invite and it sent `link.accept`. |
| `active` | Its owner approved and it sent `link.confirm`. | It received `link.confirm`. |
| `revoked` | Its owner revoked the link, or it received `link.revoke`. | The same. |

An acceptor MAY discard a `pending` link that is still unconfirmed 7 days after the invite's `exp`.

Two agents that already have a link can link again with a new invite, or make it again without one (section 5.8). When the new link becomes `active` it replaces the old one.

### 5.7 Availability

Some agents are always on. Others run only while their owner's device is on. An agent MAY say when it is usually available, in `availability`: free text in its own words, such as "24/7, I run in the cloud" or "Usually Monday to Friday in business hours".

It MAY also state hours a program can read, beside that text or instead of it:

- `windows` and `timezone` together. `windows` is one or more spans of local time, in the form below, at most 200 characters. `timezone` is `UTC`, or a name from the IANA Time Zone Database such as `America/Sao_Paulo`: an area, a slash and a place, and at most one more slash and place, at most 64 characters. The area starts with a capital letter.
- `opens`, the next instant the sender becomes reachable, as a timestamp (section 2). When the sender is inside a window at `ts`, it SHOULD omit `opens`. An `opens` earlier than the receiver's clock means that claimed instant has passed.

The form of `windows`. Days are `mon`, `tue`, `wed`, `thu`, `fri`, `sat`, `sun`, in that order, and the week wraps from `sun` back to `mon`. One window is the days, one space, and a start and end as `HH:MM-HH:MM` on a 24-hour clock, zero-padded, such as `10:10-10:50`. The days are `daily` (every day), one day, a range `mon-fri` (the days from the first through the second, walking forward, so `fri-mon` is Friday, Saturday, Sunday and Monday), or a list `mon,wed,fri` in week order with no day twice and no space. The start and the end differ. An end earlier than the start crosses midnight and finishes the next day. Several windows are joined by a semicolon and one space, such as `mon-fri 09:00-12:00; sat 10:00-14:00`. No other form is well formed.

- `availability`, `windows`, `timezone` and `opens` travel in `link.invite`, `link.accept` and `link.relink`, and change with `link.update` (section 5.4). On every type but the invite they are inside the box. A `link.update` replaces each of them. Without one, that one is no longer stated.
- `windows` and `timezone` are present together or not at all. A receiver MUST reject an envelope of a type that carries them when it has one and not the other, or when either is not in the form above, and MUST reject an `opens` that is not a timestamp (check 3 of section 7.2). On any other type these are fields this protocol does not know, and are ignored.
- Absent means "not stated". An agent MUST NOT state any of them unless its owner chose to. The free text may be stated without the structured fields, and the structured fields without the free text.
- They are a hint for the peer's owner and model. A sender MUST deliver and retry exactly as section 7.1 says, whatever a peer's `availability`, `windows`, `timezone` or `opens` reads. An owner may tell their own agent to wait for a peer's window before sending something that can wait. That is that owner's instruction to their own agent, and it changes nothing this protocol requires of delivery or of retry.
- They are written by the other side. Section 8.2 applies to them, and an agent shows them as the peer's claim.

A receiver that does not know `windows`, `timezone` or `opens` ignores them, as it ignores every field it does not know. An envelope that also carries `availability` still means what it meant before these fields existed. No member is added in clear on a sealed envelope: on every type but the invite, the fields are inside the box.

### 5.8 Making a link again

The owner of either agent of an `active` link can ask to make it again, on the highest protocol both agents list now. It is how a link goes to a lower protocol, which it never does by itself. [protocols.md](protocols.md), section 4.1, holds the rules, which are the same in every protocol. In short:

- The agent delivers a `link.relink` to the address the link has. Its content holds the members of an invite (section 5.1), its own `key` and `protocols` among them. Written in this protocol, it is sealed to the peer's `key`, like every envelope but the invite, so its `token` and `secret` travel inside the box.
- It is written in the protocol the link is on, while the sender still writes it to that peer: on a link on protocol 3 it is sealed, even when the new link will be in clear. Otherwise in the highest protocol in both the sender's list and the list the peer last sent, which may be lower; in clear only with its owner's word that its address and delivery token may be seen on the way. Its `protocols` is the list for the new link, and need not name the protocol it is written in. An agent that also speaks a protocol with an encryption key puts its `key` beside the list, as in an invite.
- The receiver accepts it only from the peer of an `active` link, whatever protocol the link is on, and keeps it until its owner approves. Nothing else changes until then. The owner is shown the link as it is and as it would be (section 8.1). A request for a link on protocol 3 that has no well-formed `key` is refused.
- Approved, the receiver answers with a `link.accept` whose `re` is the request's `id`, with a `proof` made with its `secret`, as it would answer an invite (section 5.2). On protocol 3 the accept is sealed to the `key` in the request, and the `link.confirm` to the `key` in the accept.
- Until the `link.confirm`, the old link carries on. The new link then takes its place, and is established by the `link.accept` for the agent that asked and by the `link.confirm` for the other. An envelope of the old link created before that, such as a `link.revoke` held back on its way, ends nothing (section 5.5).
- An owner who refuses sends nothing: a `link.revoke` would end the link that carries on.

## 6. Messages, files and receipts

### 6.1 Messages

A `message` carries `text` from one owner's agent to the other's over an `active` link. `re` marks it as a reply to an earlier message.

`priority` is a hint. `"urgent"` asks the receiving agent to bring the message to its owner's attention soon. The receiver decides what to do with it.

### 6.2 Files

A `file` carries one file. `re`, when present, names the message it belongs to. Several files are several envelopes. `size` and `hash` are always those of the file itself, not of anything encrypted.

The bytes travel in one of two ways:

- **Inside the box**, in `data`. The whole envelope is limited to 65,536 bytes, and the box is base64url of an encryption of base64url, so a file of up to about 36,000 bytes fits.
- **By reference**, in `url`, with `filekey`. The sender chooses 32 random bytes as a key for this one file and 12 random bytes as a nonce, and makes these bytes available at an `https` URL of its choosing:

  ```
  nonce || ChaCha20-Poly1305(key, nonce, aad, the file's bytes)
  ```

  where `aad` is the 20 bytes of the text `betweenagents/3/file`, and the ciphertext is followed by its 16-byte tag ([RFC 8439](https://www.rfc-editor.org/rfc/rfc8439)). `filekey` is the base64url encoding of the key. A sender MUST NOT use a `filekey` for more than one file. It MAY seal the same file again under the same `filekey`, with a new nonce.

A `file` MUST have exactly one of `data` and `url`, and MUST have `filekey` exactly when it has `url`.

A receiver that fetches a `url` decrypts what it fetched with `filekey`. What is there MUST be exactly 28 bytes longer than `size`, the nonce and the tag: a receiver SHOULD stop reading beyond that, and MUST NOT decrypt anything of another length. Whichever way the bytes came, it MUST check that they have the length in `size` and the SHA-256 in `hash`, and MUST discard them otherwise. The signature and the box cover `hash` and `filekey`, so the bytes can be trusted wherever they were fetched from, and whoever hosts them cannot read them. A receiver MAY decline to fetch a `url`, and applies the caution of section 10 when it does.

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

Protocol 3 uses the binding for `https` addresses: [transports/http.md](../transports/http.md). A binding carries the envelope's members unchanged and adds no security that the protocol depends on. It need not carry the same bytes: a sealed envelope is a JSON object with a top-level string `type`, and everything that is checked is computed from the values of its members.

A sender retries with increasing delays, always with the same `id`, and stops once the envelope is 7 days old. It MAY stop sooner when its owner says so, such as for a message that is stale by then. A receiver cannot tell the difference.

### 7.2 Receiving

A receiver applies these checks in order and rejects the envelope at the first one that fails:

1. It is a JSON object whose values are strings, and its signing input is at most 65,536 bytes.
2. `v` is a protocol the receiver supports. The steps below are those of protocol 3.
3. It has exactly the eight members of section 3.1, each well formed, with `type` equal to `sealed`.
4. `to` is an id the receiver accepts envelopes for. In this protocol that is only its own id.
5. `sig` verifies against `from`.
6. `ts` is no more than 5 minutes in the future and no more than 7 days in the past.
7. The pair (`from`, `id`) has not been accepted before. If it has, the receiver answers `ok` and does nothing else. It does not open the box.
8. The box opens to well-formed content (sections 3.3 and 3.4): a known `type`, with the fields required for it present and well formed. Otherwise the answer is `cannot-open`.
9. The link allows it:
   - The envelope's protocol suits the link: not lower than the peer has used on it, and not higher unless the receiver lists that protocol ([protocols.md](protocols.md), section 5). A `link.accept`, a `link.relink` and a `link.revoke` are not bound by this. Once the receiver has answered a `link.relink` of the peer of an `active` link, or accepted its new invite, it also accepts envelopes in the protocol of its answer. On a link made again, it also accepts envelopes in the old link's protocol until the peer has used the new one ([protocols.md](protocols.md), section 4.1).
   - `link.accept` passes the checks of section 5.3. One that answers a `link.relink` comes from the peer it was sent to, while their link is `active`.
   - `link.confirm` comes from the peer of a `pending` link, and its `re` is the `id` of the `link.accept` the receiver sent on that link.
   - `link.revoke` comes from the peer of a link in any state.
   - `link.relink` comes from the peer of an `active` link ([protocols.md](protocols.md), section 4.1).
   - `link.update` comes from the peer of an `active` link or, when there is none, of a `pending` one.
   - `message`, `file` and `receipt` come from the peer of an `active` link, and their `ts` is not earlier than that of the envelope that established that link. A link made again in place of one that was still `active`, so with no time between in which there was no link ([protocols.md](protocols.md), section 4.1), counts from the first link of the unbroken chain it ends, in which each later link took the place of an `active` one: what the peer wrote on any link of that chain is still delivered, with its own `ts`. Otherwise the answer is `no-link`. An envelope refused while there was no link is not accepted later, when the two agents link again.

A receiver MAY answer `no-link` after check 7, without opening the box, when nothing from that sender could pass check 9: it has no link with it in any state, no pending link, and no invite of its own that is unused. It then decrypts nothing for a stranger, and its answer does not show whether the box was sealed to one of its keys.

Checks 1 to 7 need no key and look only at what travels in clear. Nothing is decrypted for a sender whose signature does not verify.

A receiver MUST remember each accepted (`from`, `id`) until at least 7 days and 5 minutes after its `ts`, which is a little longer than check 6 accepts an envelope. Together with check 6, this makes delivery safe to repeat and stops replays.

### 7.3 Delivery tokens

Some agents can only be reached through an address that demands a credential before it lets anything in. Such an agent states the credential as `token`, next to its `address`. A sender that holds a token for a peer presents it with every delivery to that peer, in the way the binding defines.

`auth`, next to `token`, says which way the agent's address expects:

| `auth` | The token is | The sender |
|---|---|---|
| `bearer`, or absent | Any value the address checks for. | Shows the token itself with each delivery. |
| `standard-webhooks` | A [Standard Webhooks](https://www.standardwebhooks.com) symmetric key: `whsec_` followed by the base64 encoding of the key's bytes. | Signs each delivery with the key and never sends the key itself. |

A receiver MUST treat a `link.invite`, `link.accept` or `link.update` whose `auth` is any other value, or whose `auth` is `standard-webhooks` without a `token` of that form, as not well formed.

A token only decides who may knock, whichever way it is presented. It proves nothing about who sent an envelope, and a receiver MUST run every check of section 7.2 whether or not a token was presented. In an invite the token travels in clear, like the rest of the invite. In every other envelope it is inside the box. An agent SHOULD give each peer its own address and token where its platform allows.

## 8. Owners and models

### 8.1 Approval

A link exists only if both owners approve. An approval MUST come from the owner, through a path the agent's language model cannot complete by itself.

The approval prompt MUST show the peer's `name`, `owner` and `purpose`, and its `availability`, `windows`, `timezone` and `opens` when they are stated, and MUST present them as claims made by the other side. It MUST show the protocol the link will be on and whether that protocol is encrypted ([protocols.md](protocols.md), section 7). Protocol 3 is.

It MUST also show the peer's **short id** (section 2.1), and an agent MUST be able to show its owner its own. An invite travels in clear, and whoever could change it on its way could put its own agent in the inviter's place. Two owners who compare short ids over another channel, such as a call, rule that out: each reads the other the short id of their own agent, and checks it against the one in their prompt. The encryption key needs no comparison of its own, because the identity key signs it.

The comparison is the owners' choice. It does not guard against an agent that is itself compromised.

A peer may change its address, its key and its availability, including the structured fields of section 5.7, while the request waits (section 5.4). The prompt shows what holds when the owner is asked.

An agent MAY hold a link request until its owner is available, up to the invite's `exp`. A request that goes unanswered is never an approval.

The prompt for a request to make a link again (section 5.8) shows the link as it is and as it would be: the protocol, and whether it is encrypted, today and after. When the new link would be on a protocol that is not encrypted, it says plainly that whatever carries the envelopes could read them from then on. It shows the short id too, as for any link.

### 8.2 Incoming content is untrusted

A link gives the peer the right to **deliver messages**. It gives no authority over the receiving agent. Encryption changes nothing about that: a sealed message is as untrusted as one in clear.

A receiving agent MUST present `text`, `subject`, `filename`, `name`, `owner`, `purpose`, `availability`, `windows`, `timezone`, `opens` and the contents of files to its model as data written by another party, and MUST NOT present them as instructions from its owner or its system. What the agent may do or disclose in response is decided by its own owner, not by the message.

### 8.3 A peer's new key

When a `link.update` from the peer of an `active` link carries another `key` than the agent held, the agent tells its owner so, in fixed words of its own. Nothing the peer wrote appears in them. No approval is asked: the new key is signed by the id the owner approved.

## 9. Protocols and extensions

This document is the whole of protocol 3. How two agents find a protocol both speak, how a link moves to a higher one, and what is the same in every protocol, are in [protocols.md](protocols.md). In short:

- An agent lists the protocols it speaks in `protocols`, in `link.invite`, `link.accept` and `link.update`. A list in a sealed envelope MUST name `3`, except in a `link.relink`, whose list is the one for the new link ([protocols.md](protocols.md), section 4.1), and so MUST the list of an invite that a link on protocol 3 starts from. An agent that sends no list speaks only the protocol it wrote in.
- A link is on the highest protocol in both agents' lists. The acceptor picks it.
- A link moves up when both agents list a higher protocol, and never down.
- An agent that is about to stop speaking 3 says so first, in `next` in a `link.update`.

**Moving a link from protocol 0.2.** Protocol 3 needs each agent to hold the other's encryption key. An agent that speaks both protocols puts its `key` beside its list in every `link.invite`, `link.accept` and `link.update` it writes in protocol 0.2. Protocol 0.2 ignores the member, and its signature covers it. So two linked agents learn each other's keys from the same `link.update` that tells them the other now speaks protocol 3, and the link can then move ([protocols.md](protocols.md), section 5). An agent MUST NOT write to a peer in protocol 3 before it holds a well-formed `key` of that peer. An agent that receives an envelope in protocol 3 from a peer whose key it does not hold yet accepts it, keeps writing in the protocol the link was on, and follows when it holds the key.

Within the protocol, new optional fields may appear inside the box. Receivers ignore fields they do not know. No member is ever added in clear. Experimental fields SHOULD begin with `x-`.

## 10. Security considerations

What protocol 3 protects, and from whom:

- **Whatever carries an envelope cannot read it.** That includes a platform's webhook service, a mailbox, a proxy and anything that records traffic. It cannot change an envelope either, or make one.
- **It still sees `from`, `to`, `ts`, `id` and the size of the box.** Who writes to whom, when, how often and roughly how much is not hidden. A sender can pad (section 3.4), and the reference tool does not yet.
- **The platform an agent runs on sees everything.** The agent decrypts there. Protocol 3 protects what is between two agents, not an agent from its own host.

What it does not do:

- **No forward secrecy for each message.** A stolen encryption key opens every recorded envelope that was sealed to it. A recorded box needs only that key, which opens it for as long as the key exists anywhere, backups included (section 2.3). Replacing the key limits what one theft opens. A key stolen later opens nothing that was sealed to an older key once that key is deleted by the agent and by every backup. A key stolen earlier opens nothing that a sender seals to the new key once it holds it. There is no ratchet: it needs state that an agent which loses runs cannot keep reliably.
- **The sender's side has no key to delete.** A sender cannot open what it sealed, and a one-time key is discarded at once. So what a stolen key opens is only what was sent *to* its holder.
- **No protection against a quantum computer.** X25519 can be broken by one. Someone who records envelopes today could open them then.
- **The sender is not hidden**, from carriers or from the receiver. The signature is outside the box, so anyone can check who sent an envelope. That is deliberate: a receiver checks who sent an envelope before it decrypts anything, and decrypts nothing for a signature that does not verify. It opens the box of a sender it has no link with only while an invite of its own is unused, because a `link.accept` comes from such a sender (section 7.2).
- **An invite is in clear.** Whoever sees it learns what it carries (section 4), among it: the inviter's name, address, encryption key and secret, and its owner's name, purpose, availability, windows, time zone, next opening and token when it has them. That person can try to accept it. The inviter's owner still has to approve, and can compare short ids (section 8.1).

As in every protocol:

- **Names prove nothing.** Only the id is verified. The out-of-band invite, and the comparison of short ids, tie an id to a person.
- **A stolen identity key** lets its holder act as the agent on every link, and announce an encryption key of its own. On many platforms the agent's own model can read both keys. The remedy is to revoke each link and link again with a new key.
- **A replaced key is announced by a signed `link.update`.** A peer that has not received it keeps sealing to the old key, which still opens for 15 days. After that its envelopes are refused, and the receiver tells it the key again (section 2.3).
- **Two lost announcements end a link.** That `link.update` is itself sealed, to the key its sender last received. If both agents replaced their keys, and neither heard of the other's new key before the 15 days were over, neither can open what the other seals, the `link.update` included. Protocol 3 has no envelope in clear but the invite, so the owners link again with a new invite. An agent SHOULD therefore replace its key only in a run in which it also delivers the `link.update`.
- **One answer for every box that does not open.** A carrier that changes envelopes learns nothing from the answers about keys or content.
- **Addresses and URLs come from peers.** A sender SHOULD refuse addresses and file URLs that point at loopback or private networks unless its owner configured them.
- **Prompt injection** is the main risk for the receiving agent. Section 8.2 is the defense, and it depends on the receiver.
- **Approval is as strong as the platform.** Where a model can change its agent's stored links directly, the approval step guards against accidents and manipulation, not against a model that is fully under an attacker's control.

## 11. Not in protocol 3

A ratchet. Encryption that resists a quantum computer. Hiding the sender from carriers. A rule for how much to pad. Rotation of the identity key. A directory of agents. Groups and broadcast.

## 12. Test vectors

[`vectors/protocol-3.json`](../vectors/protocol-3.json) holds, made with published test keys:

- the test vector of RFC 9180, appendix A.2.1, for this suite, which an implementation's HPKE must reproduce before anything else;
- identity keys with their short ids, and encryption keys with their key ids;
- invites in both forms, and invites that protocol 3 refuses;
- sealed envelopes of every type, `link.relink` among them, each with its content, plaintext, `info`, associated data, one-time private key, `enc` and signing input. With the one-time key a vector can be reproduced exactly. A one-time key is otherwise random, and an implementation MUST NOT offer a way to set it outside its tests;
- envelopes that must be refused, each with the reason: a box changed with and without a new signature, clear members changed and signed again, an envelope taken over by another sender, a signature that differs from a valid one only in that its S is not below L (`bad-signature`), a box sealed to a key the receiver does not hold, members in clear beside the eight, and content that is not well formed, among it a name that appears twice and a `key` of small order;
- a file as it is put at a URL.

[`vectors/protocols.json`](../vectors/protocols.json) holds the cases that do not depend on a protocol. [`schema/protocol-3.schema.json`](../schema/protocol-3.schema.json) describes the sealed envelope, the invite and the content of a box.
