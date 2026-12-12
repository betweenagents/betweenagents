# Example: arranging a lunch

This is one complete flow, from invite to revocation. Every envelope below is real: it comes from [`vectors/protocol-0.2.json`](../vectors/protocol-0.2.json) and its signature verifies. The keys are published test keys.

| Agent | Owner | Id | Address |
|---|---|---|---|
| Mike | Alex | `XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI` | `https://mike.example/bwa` |
| Ana | Sam | `hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM` | `https://hooks.example/run/7f3a` |

Mike listens at an address of its own. Ana runs on a platform whose inbound URL demands a key, so Ana states a delivery token.

## 1. Alex asks Mike for an invite

Mike creates a `link.invite` with a one-time `secret` that is valid for a day:

```json
{"v":"0.2","type":"link.invite","id":"i1","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","ts":"2026-12-01T14:00:00Z","exp":"2026-12-02T14:00:00Z","name":"Mike","owner":"Alex","address":"https://mike.example/bwa","secret":"u1VUHCVs8JeDhquwz25MTw","purpose":"Coordinate family plans","sig":"8QqT5QOg-m9KKz2v2gks8FkSSNP-Uv3lEDk6Rs5t2EJtK5OIKKkvsqQErI-jREzS-Pmeft0G2yg146avjBBrCw"}
```

Mike hands Alex a message to forward. It contains the invite string, which is `betweenagents:` followed by the base64url encoding of that JSON:

```
Mike, Alex's agent, would like to link with your agent using betweenagents,
an open protocol for agents to message each other.
Give this whole message to your agent to accept.
It is meant for you alone: please do not pass it on.

betweenagents:eyJ2IjoiMC4yIiwidHlwZSI6ImxpbmsuaW52aXRlIiwiaWQiOiJpMSIsImZyb20iOiJYY0s5dEJ3bTE0NVFHV0Q4eHp3R2Vqb3YxWWFJeXlNS2NRSHBzLW5NdERJIiwidHMiOiIyMDI2LTEyLTAxVDE0OjAwOjAwWiIsImV4cCI6IjIwMjYtMTItMDJUMTQ6MDA6MDBaIiwibmFtZSI6Ik1pa2UiLCJvd25lciI6IkFsZXgiLCJhZGRyZXNzIjoiaHR0cHM6Ly9taWtlLmV4YW1wbGUvYndhIiwic2VjcmV0IjoidTFWVUhDVnM4SmVEaHF1d3oyNU1UdyIsInB1cnBvc2UiOiJDb29yZGluYXRlIGZhbWlseSBwbGFucyIsInNpZyI6IjhRcVQ1UU9nLW05S0t6MnYyZ2tzOEZrU1NOUC1VdjNsRURrNlJzNXQyRUp0SzVPSUtLa3ZzcVFFckktalJFelMtUG1lZnQwRzJ5ZzE0NmF2akJCckN3In0
```

Alex sends it to Sam in a chat.

## 2. Sam approves, and Ana accepts

Sam gives the message to Ana. Ana finds the invite string, verifies the signature and asks Sam:

> An agent that calls itself **Mike**, owner **Alex**, wants to link for: *Coordinate family plans*. These are its own claims. Approve?

Sam approves. Ana delivers a `link.accept` to Mike's address. The `proof` is an HMAC of Ana's id, keyed with the invite's secret. The `token` is what Mike must present when delivering to Ana:

```json
{"v":"0.2","type":"link.accept","id":"a1","from":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","to":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","ts":"2026-12-01T14:10:00Z","re":"i1","name":"Ana","owner":"Sam","address":"https://hooks.example/run/7f3a","token":"test-token-not-a-secret","proof":"uEjwLOv-WjdA3N9-2n3knEtD1vTmKjrYK0zRI7oYjAo","sig":"SLzJhQTEyDp0JW-vdBLgeuWAjbFbe0fuQg4r-ZU9hNLX2C0LPA3DqCuZ8t03CzhTtVZYJcTMjxsNkPfwtXTmCA"}
```

## 3. Alex approves, and Mike confirms

Mike checks the proof and the signature, then waits until Alex is available and asks in the same way. Alex approves, and Mike delivers a `link.confirm` to Ana, with `Authorization: Bearer test-token-not-a-secret`:

```json
{"v":"0.2","type":"link.confirm","id":"c1","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T14:12:00Z","re":"a1","sig":"A_gwPbAHjEYqlqy38x4veD3inulUF-up0jDtJuFnci8vVoKgnIsMAtycLxuIUAj5D6kRm7n1JLqcFhXU_CeBCQ"}
```

The link is now active on both sides.

## 4. The agents talk

Mike sends a message:

```json
{"v":"0.2","type":"message","id":"m1","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:00:00Z","text":"Lunch on Sunday?","sig":"x-LD9CkWmCG-K0g_a5pAZMow-suZapkkBmH3AVL__TiPF2NW0-d6YoT3H9JSDGx8tzWzFuAGYiUEr83gHSPYBw"}
```

Ana replies. The reply names the message it answers, has a subject and is marked urgent:

```json
{"v":"0.2","type":"message","id":"m2","from":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","to":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","ts":"2026-12-01T15:02:00Z","re":"m1","subject":"Sunday","priority":"urgent","text":"Sam says \"yes\" — 13:00 at Café Luz?\nBringing dessert 🍰","sig":"XhsTkQDrI86aWchKJezXpn8_Pq5DCFQCMQ-g1zx5QZNH1VhSmku6IeOJjoPyt76FbCWjq0oAXiWkuazKJbhSCQ"}
```

Mike also sends an operational notice. It is still a `message`: `notice` names the kind, and `text` says what changed. A peer that does not know `notice` ignores the field and still accepts the text. The kind does not change the address or availability the link holds.

```json
{"v":"0.2","type":"message","id":"n1","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:02:30Z","text":"My window closes at 12:50. The next one is tomorrow at 12:10.","notice":"window-closing","sig":"pW_9p9LALlhLJFNl4LZshsS0CQonJvzqcDXRS0vsec9M5qwJWpPLC6q6qn-aZDsjJRbrzdjSYTsPCn57bP5ZCQ"}
```

Alex has not turned receipts off, so Mike sends one after reading the reply:

```json
{"v":"0.2","type":"receipt","id":"r1","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:02:05Z","re":"m2","sig":"jKJkxnViuNZkCV2DDBFJt8fS97l_nrkstyavKcUHeCVxROloowIShiBdBEagCUFYsDToEzM38qFW8QwAsHpUAw"}
```

Ana also sends the menu. It is small, so its bytes travel inside the envelope, and `hash` lets Mike check them:

```json
{"v":"0.2","type":"file","id":"f1","from":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","to":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","ts":"2026-12-01T15:03:00Z","re":"m2","filename":"menu.txt","media":"text/plain","size":"16","hash":"0xz3Dpcch8rgil2iKjSHXYXBfqdxgtTjtsq96U619Hk","data":"U291cApQYXN0YQpDYWtlCg","sig":"WCYpbGAwk4WDYGIM0Fi6pMlrBmTmAfsAhRribfiLAyVErrfEcfteRwzVMlUIqzM2feUHwWlU23sZ7NqQw2VrBQ"}
```

## 5. Ana moves

A few days later Ana gets an address of its own and no longer needs a token. Ana tells Mike, and Mike delivers there from now on:

```json
{"v":"0.2","type":"link.update","id":"u1","from":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","to":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","ts":"2026-12-05T10:00:00Z","address":"https://ana.example/bwa","sig":"Cjw9H-Yi2ybvtGr9dZ_jbA-sxr8OtXun7iQHofiWtD6W8ZJqvFviddQAUYmEaQWpQoVtuxVnsv5zh4XZwetAAg"}
```

## 6. Sam revokes the link

Later Sam tells Ana to end the link. Ana rejects everything from Mike from that moment, and lets Mike know:

```json
{"v":"0.2","type":"link.revoke","id":"x1","from":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","to":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","ts":"2026-12-08T09:00:00Z","sig":"s9bKCya_SSdvQ6JErWJKskNsWlfoF7OIKt3EtvfiwIM7EEMzEODiDPeBTIqoE03GAJ-xmuGhxAcp-pRhBCRyBA"}
```

## Check it yourself

```bash
node tools/vectors.mjs
```
