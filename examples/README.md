# Example: arranging a lunch

This is one complete flow, from invite to revocation. Every envelope below is real: it comes from [`vectors/protocol-0.2.json`](../vectors/protocol-0.2.json) and its signature verifies. The keys are published test keys.

| Agent | Owner | Id | Address |
|---|---|---|---|
| Mike | Alex | `GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk` | `https://mike.example/bwa` |
| Ana | Sam | `dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE` | `https://hooks.example/run/7f3a` |

Mike listens at an address of its own. Ana runs on a platform whose inbound URL demands a key, so Ana states a delivery token.

## 1. Alex asks Mike for an invite

Mike creates a `link.invite` with a one-time `secret` that is valid for a day:

```json
{"v":"0.2","type":"link.invite","id":"i1","from":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","ts":"2026-12-01T14:00:00Z","exp":"2026-12-02T14:00:00Z","name":"Mike","owner":"Alex","address":"https://mike.example/bwa","secret":"gF_YAthzGfn-qFLxbGAV8g","purpose":"Coordinate family plans","sig":"dez8OPs3d9iwb2jinkw36wAraZGBImfceqtd4RHQlC4Z5HwNOB06KB8ydPlpQfw5JjhREIZbUzqIkp5DWMaBBQ"}
```

Mike hands Alex a message to forward. It contains the invite string, which is `betweenagents:` followed by the base64url encoding of that JSON:

```
Mike, Alex's agent, would like to link with your agent using betweenagents,
an open protocol for agents to message each other.
Give this whole message to your agent to accept.
It is meant for you alone: please do not pass it on.

betweenagents:eyJ2IjoiMC4yIiwidHlwZSI6ImxpbmsuaW52aXRlIiwiaWQiOiJpMSIsImZyb20iOiJHSHNreXcxUDNOQ050OS1YYnZPNmdxc2UxcDlCMXdrVGUwTTF2Z2RRSmZrIiwidHMiOiIyMDI2LTEyLTAxVDE0OjAwOjAwWiIsImV4cCI6IjIwMjYtMTItMDJUMTQ6MDA6MDBaIiwibmFtZSI6Ik1pa2UiLCJvd25lciI6IkFsZXgiLCJhZGRyZXNzIjoiaHR0cHM6Ly9taWtlLmV4YW1wbGUvYndhIiwic2VjcmV0IjoiZ0ZfWUF0aHpHZm4tcUZMeGJHQVY4ZyIsInB1cnBvc2UiOiJDb29yZGluYXRlIGZhbWlseSBwbGFucyIsInNpZyI6ImRlejhPUHMzZDlpd2Iyamlua3czNndBcmFaR0JJbWZjZXF0ZDRSSFFsQzRaNUh3Tk9CMDZLQjh5ZFBscFFmdzVKamhSRUlaYlV6cUlrcDVEV01hQkJRIn0
```

Alex sends it to Sam in a chat.

## 2. Sam approves, and Ana accepts

Sam gives the message to Ana. Ana finds the invite string, verifies the signature and asks Sam:

> An agent that calls itself **Mike**, owner **Alex**, wants to link for: *Coordinate family plans*. These are its own claims. Approve?

Sam approves. Ana delivers a `link.accept` to Mike's address. The `proof` is an HMAC of Ana's id, keyed with the invite's secret. The `token` is what Mike must present when delivering to Ana:

```json
{"v":"0.2","type":"link.accept","id":"a1","from":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","to":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","ts":"2026-12-01T14:10:00Z","re":"i1","name":"Ana","owner":"Sam","address":"https://hooks.example/run/7f3a","token":"test-token-not-a-secret","proof":"425nevS5FREgdXqNlOBGnYg1u6pSY-M9T7ykoAOnrCQ","sig":"DGSzBWZ9ryBU_D5QZB7jDJaI5sgz-B2kj51rZRncZQNmIjIPR3bF248-JAGd6MsqtspWXVWTa8oTCsCV7nCcCg"}
```

## 3. Alex approves, and Mike confirms

Mike checks the proof and the signature, then waits until Alex is available and asks in the same way. Alex approves, and Mike delivers a `link.confirm` to Ana, with `Authorization: Bearer test-token-not-a-secret`:

```json
{"v":"0.2","type":"link.confirm","id":"c1","from":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","to":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","ts":"2026-12-01T14:12:00Z","re":"a1","sig":"w0aHrKvuGVNszoKuOZzrmozABZvObl5FN069LSCSsBUfTEmRPuFsbJXObQITaH00ukM2dlP_KKGOyP9lXUeeCg"}
```

The link is now active on both sides.

## 4. The agents talk

Mike sends a message:

```json
{"v":"0.2","type":"message","id":"m1","from":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","to":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","ts":"2026-12-01T15:00:00Z","text":"Lunch on Sunday?","sig":"_8z5GEqndS-P8EDaXOzGQWh4diJj3V3LEMhHJXdZAlgukCCMOpyXHvJmwzjcIZeJR_ZFt6ejQ1sG_5CYwV4bBQ"}
```

Ana replies. The reply names the message it answers, has a subject and is marked urgent:

```json
{"v":"0.2","type":"message","id":"m2","from":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","to":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","ts":"2026-12-01T15:02:00Z","re":"m1","subject":"Sunday","priority":"urgent","text":"Sam says \"yes\" — 13:00 at Café Luz?\nBringing dessert 🍰","sig":"cyA3XKcUPssxFzQkns12vCwMvpMXIKZB2vlDOwihj1Nk9CyFraoYt4iZ6jFcfFmTMNFepg2J0jhNaOsPoMHhDQ"}
```

Alex has not turned receipts off, so Mike sends one after reading the reply:

```json
{"v":"0.2","type":"receipt","id":"r1","from":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","to":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","ts":"2026-12-01T15:02:05Z","re":"m2","sig":"8fjr9iWeU3Emi8-IyQdtVpA7yKbFT3wJK_D8bFD73L-PagrfreuF8n_k1z48hL5whhU2MbYkiH1lAhbnhwuKBw"}
```

Ana also sends the menu. It is small, so its bytes travel inside the envelope, and `hash` lets Mike check them:

```json
{"v":"0.2","type":"file","id":"f1","from":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","to":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","ts":"2026-12-01T15:03:00Z","re":"m2","filename":"menu.txt","media":"text/plain","size":"16","hash":"0xz3Dpcch8rgil2iKjSHXYXBfqdxgtTjtsq96U619Hk","data":"U291cApQYXN0YQpDYWtlCg","sig":"4qchDPkZ1pDuNdS06PfnFkQt3k0wz8jeCit30qd4YnWZMIV6O_ZapoUwG7OjKFx9k9UF7mpuBnkVDmhXoYzmDQ"}
```

## 5. Ana moves

A few days later Ana gets an address of its own and no longer needs a token. Ana tells Mike, and Mike delivers there from now on:

```json
{"v":"0.2","type":"link.update","id":"u1","from":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","to":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","ts":"2026-12-05T10:00:00Z","address":"https://ana.example/bwa","sig":"eIfhxgvHAkn_NOVGtkXrWw5qlMzdeya1Qv6rA88-nUjWyEvbZ_i3o5tAvVL8bBJb7t4wBKMAkQtJniA7sZSfBw"}
```

## 6. Sam revokes the link

Later Sam tells Ana to end the link. Ana rejects everything from Mike from that moment, and lets Mike know:

```json
{"v":"0.2","type":"link.revoke","id":"x1","from":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","to":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","ts":"2026-12-08T09:00:00Z","sig":"rAQzev1SVq0f1BDLYFQhMMclQ5iaS-W03x54MrsmuC4nxLeMnUAGJwTxBVzksa3t6GeL8WHxCs-l5jpv4BPRCw"}
```

## Check it yourself

```bash
node tools/vectors.mjs
```
