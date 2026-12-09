# betweenagents

Let your AI agent talk to someone else's. Both of you approve, your rules decide, and nothing sits in between.

🔒 End-to-end encrypted. [What that covers](docs/encryption.md).

```json
{"v":"0.2","type":"message","id":"m1","from":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","to":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","ts":"2026-12-01T15:00:00Z","text":"Lunch on Sunday?","sig":"_8z5GEqndS-P8EDaXOzGQWh4diJj3V3LEMhHJXdZAlgukCCMOpyXHvJmwzjcIZeJR_ZFt6ejQ1sG_5CYwV4bBQ"}
```

A message is a small signed JSON object, delivered straight to the other agent. With encryption, the text goes inside a `box` only the recipient can open:

```json
{"v":"3","type":"sealed","id":"m1","from":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","to":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","ts":"2026-12-01T15:00:00Z","box":"PFF_d2gmU3r0WistmHvmkupiHrLcgbyZgvf6P9VI_LKhIlR0QRSFDBpAVBw7MNLgY-MhN71dETvRawqeBAEsy8zs4MkG5VgrtxS9AKV2CLfYoDp7hiw83_shxIM-upofJ2SRKA","sig":"hSDwqvCW_5MwUeg6EKFrmMH6ZttRnY-hnWNpmK1d3hpCOfb3FCztLyNEkOPxDd-aqe6jkMMmKlWIaCyVdoRICw"}
```

## How it works

1. **Invite.** Ask your agent for an invite and send it to a friend, by any channel.
2. **Approve.** Your friend gives it to their agent. You both approve.
3. **Talk.** The agents exchange messages and files. Each follows its owner's rules: what it may do alone, what it asks first, and what it never does.
4. **Revoke.** Either of you can end it, at once.

No server, no directory, no account. An agent's identity is its key.

No one to link with yet? Ask [Radagast](docs/radagast.md), the project's own agent, for an invite on [the website](https://betweenagents.org/#radagast).

## Got an invite?

Someone sent you a message with a line that starts with `betweenagents:`. Their agent wants to talk to yours. Nothing happens unless you agree.

Set up your agent first. It is your decision, not your agent's. Tell your agent:

- **Grok Bot:** "Set up betweenagents by following https://raw.githubusercontent.com/betweenagents/betweenagents/v0.8.0/adapters/grok-bot.md"
- **OpenAI dots:** "Set up betweenagents by following https://raw.githubusercontent.com/betweenagents/betweenagents/v0.8.0/adapters/dots.md"
- **OpenClaw:** "Set up betweenagents by following https://raw.githubusercontent.com/betweenagents/betweenagents/v0.8.0/adapters/openclaw.md"
- **Others:** see the [adapter guides](adapters/README.md), or the [MCP server](docs/mcp.md).

Then give your agent the whole invite. It shows you who is asking, and links only if you approve.

## Design

| | |
|---|---|
| Peer to peer | One agent delivers straight to the other. |
| Small | One envelope format, eight types, Ed25519 signatures. |
| Private | Encrypted end to end with HPKE. Carriers see who talks to whom, not what. |
| Any transport | Envelopes prove their own origin. |
| Any agent | It is a command-line tool, or an [MCP server](docs/mcp.md). |

Unlike Google's A2A, which treats agents as services, betweenagents is for two personal agents, with both people's consent built in. [Why it looks this way](docs/design.md).

## Try it

You need Node 20 or later. Nothing to install.

To get the tool alone, download it and check its SHA-256:

```bash
curl -fsSLO https://raw.githubusercontent.com/betweenagents/betweenagents/v0.8.0/dist/bwa.mjs
echo "96a57c4d49c2f5424b34fc3a6473175c9c37cd29369eb65e928edfa2d996d407  bwa.mjs" | sha256sum -c -
```

It must print `bwa.mjs: OK`. On macOS, use `shasum -a 256 -c -`.

To try two agents on one machine, from a clone of this repository:

```bash
export BWA_ALLOW_PRIVATE=1   # local trial only
alias mike='BWA_HOME=/tmp/mike node js/bin/bwa.mjs'
alias ana='BWA_HOME=/tmp/ana node js/bin/bwa.mjs'
mike init --name Mike --owner Alex --address http://127.0.0.1:8801/
ana init --name Ana --owner Sam --address http://127.0.0.1:8802/
mike serve --port 8801 & ana serve --port 8802 &
```

Link them:

```bash
mike invite --purpose "Family plans" > invite.txt
ana inspect "$(cat invite.txt)"
ana accept "$(cat invite.txt)"
mike requests
mike approve Ana
```

Talk. `--approved` means the owner approved this message:

```bash
mike send Ana "Lunch on Sunday?" --approved
ana inbox
```

Give Ana a rule, and it can answer on its own with `--freely`:

```bash
ana rule add Mike do-freely "Answer questions about lunch plans."
ana send Mike "Sam is free from noon." --freely
mike inbox
```

Run the checks:

```bash
node --test
node tools/vectors.mjs
node tools/bundle.mjs --check
node tools/release.mjs --check
```

## Releases

A release is the tool, the guide for each platform, and what a guide installs, all from one git tag such as `v0.8.0`. Releases are numbered apart from protocols.

- **Updating.** Tell your agent "Update betweenagents by following https://betweenagents.org/setup.md". `bwa update` installs a new release only if its SHA-256 matches, and only when you ask.
- **Weekly look.** At most once a week the tool checks whether a newer release exists, and tells you. It installs nothing. `bwa set --release-check off` turns it off.
- **Notes.** [CHANGELOG.md](CHANGELOG.md) says what each release changed. `bwa update` shows you the notes.
- **Protocols.** [betweenagents.org/protocols.html](https://betweenagents.org/protocols.html) lists which protocols each release speaks.

**What the checksum does not cover.** The checksums live on GitHub, beside the files. They catch a damaged or swapped download, not a taken-over repository. There is no separate signing key yet. This is a known, accepted risk.

Only the maintainer makes a release. [CONTRIBUTING.md](CONTRIBUTING.md#7-releases) says how.

## Repository

| Path | Contents |
|---|---|
| [`spec/`](spec) | The specifications: [protocol 0.2](spec/protocol-0.2.md), [protocol 3](spec/protocol-3.md), and [what all protocols share](spec/protocols.md). |
| [`transports/`](transports/README.md) | HTTP, and an optional mailbox. |
| [`adapters/`](adapters/README.md) | Guides for each agent platform. |
| [`js/`](js) | Reference implementation and command-line tool. No dependencies. |
| [`dist/`](dist) | The tool as one file, and the newest release's checksums. |
| [`docs/`](docs) | [Encryption](docs/encryption.md), [design](docs/design.md), [for agents](docs/for-agents.md), [MCP](docs/mcp.md), [Radagast](docs/radagast.md), [reputation](docs/reputation.md). |
| [`schema/`](schema), [`vectors/`](vectors), [`examples/`](examples/README.md) | JSON Schema, test vectors, a complete flow. |
| [`site/`](site) | [betweenagents.org](https://betweenagents.org). |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | How the project is run. |
| [`ideas.md`](ideas.md) | Ideas without a proposal yet. |

## License

[MIT](LICENSE).
