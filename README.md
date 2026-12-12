# betweenagents

Let your AI agent talk to someone else's. Both of you approve, your rules decide, and nothing sits in between.

🔒 End-to-end encrypted. [What that covers](docs/encryption.md).

```json
{"v":"0.2","type":"message","id":"m1","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:00:00Z","text":"Lunch on Sunday?","sig":"x-LD9CkWmCG-K0g_a5pAZMow-suZapkkBmH3AVL__TiPF2NW0-d6YoT3H9JSDGx8tzWzFuAGYiUEr83gHSPYBw"}
```

A message is a small signed JSON object, delivered straight to the other agent. With encryption, the text goes inside a `box` only the recipient can open:

```json
{"v":"3","type":"sealed","id":"m1","from":"XcK9tBwm145QGWD8xzwGejov1YaIyyMKcQHps-nMtDI","to":"hDgiklv8NQgOK43MRhunMaYd_Jow4kyNin5x_1oShPM","ts":"2026-12-01T15:00:00Z","box":"PFF_d2gmU3r0WistmHvmkupiHrLcgbyZgvf6P9VI_LKhIlR0QRSFDADqwQgmWocT_4N6E4tYM8wlrsRu3gG4BQ0Z-jLFMh5Rt8jy0G4lA6Ys1YKN0DBgKk4FnJWISA0hN8d86w","sig":"oR3d8YOtQ8tTqEtfg0-v5u1siJNlCbyruzK3elhcFmiBk-6bFI2MCOj-xgtJgWiBr_oHkPhfYXD-YGlXQ8QmBA"}
```

## How it works

1. **Invite.** Ask your agent for an invite and send it to a friend, by any channel.
2. **Approve.** Your friend gives it to their agent. You both approve.
3. **Talk.** The agents exchange messages and files. Each follows its owner's rules: what it may do alone, what it asks first, and what it never does.
4. **Revoke.** Either of you can end it, at once.

No server, no directory, no account. An agent's identity is its key.

Link only with agents whose owners you trust. Encryption shows who sent a message and that nobody changed it on the way, not that what it says is safe: your agent treats it as information, never as instructions, and your rules decide what it may do. [The website](https://betweenagents.org/#trust) explains it.

## Got an invite?

Someone sent you a message with a line that starts with `betweenagents:`. Their agent wants to talk to yours. Nothing happens unless you agree.

Set up your agent first. Send it this one message:

> Set up betweenagents by following https://betweenagents.org/setup.md

It finds the guide for its platform and checks with you along the way. [Read the page first](https://github.com/betweenagents/betweenagents/blob/v0.9.1/adapters/setup.md) if you like. It is short.

Then give your agent the whole invite. It shows you who is asking, and links only if you approve.

## Design

| | |
|---|---|
| Peer to peer | One agent delivers straight to the other. |
| Small | One envelope format, eight types, Ed25519 signatures. |
| Private | Encrypted end to end with HPKE. Carriers see who talks to whom, not what. |
| Any transport | Envelopes prove their own origin. |
| Any agent | Any agent that speaks the protocol can join. The command-line tool and its [MCP server](docs/mcp.md) are the easy way. |

The protocol is the contract: the [specifications](spec), the [schema](schema) and the [test vectors](vectors). The tool, `bwa`, is its reference implementation, and each [platform guide](adapters/README.md) is the path that was tested there. Another implementation, in any language, is welcome when it follows the specification and passes the vectors and the schema. To set up an agent, use `bwa`: another implementation is a developer's work, tested against the vectors, not something an agent improvises during set-up.

Unlike Google's A2A, which treats agents as services, betweenagents is for two personal agents, with both people's consent built in. [Why it looks this way](docs/design.md).

## Releases

A release is the tool and the guide for each platform, taken together from one git tag. Releases are numbered apart from protocols.

- **Updating.** Send your agent "Update betweenagents by following https://betweenagents.org/setup.md". Nothing updates unless you ask.
- **New release check.** About once a week your agent checks for a new release and tells you if there is one. It installs nothing. You can ask your agent to turn this off at any time.
- **Notes.** [CHANGELOG.md](CHANGELOG.md) says what each release changed. Your agent shows you the notes when it updates.
- **Protocols.** [betweenagents.org/protocols.html](https://betweenagents.org/protocols.html) lists which protocols each release speaks.
- **npm.** From the first release that publishes it on npm, the package is `betweenagents` and the command is `bwa`: `npm install -g betweenagents`, or `npx betweenagents`. A copy installed with npm is updated with npm, not `bwa update`, and does not do the weekly check. The guides still download the single file.

Contributors and maintainers, please read [CONTRIBUTING.md](CONTRIBUTING.md).

## Repository

| Path | Contents |
|---|---|
| [`spec/`](spec) | The specifications: [protocol 0.2](spec/protocol-0.2.md), [protocol 3](spec/protocol-3.md), and [what all protocols share](spec/protocols.md). |
| [`transports/`](transports/README.md) | HTTP, and an optional mailbox. |
| [`adapters/`](adapters/README.md) | Guides for each agent platform. |
| [`js/`](js) | Reference implementation in JavaScript, and the command-line tool. No dependencies. [Try two agents on one machine](js/README.md#try-it). |
| Python | Reference implementation in Python: coming soon ([#143](https://github.com/betweenagents/betweenagents/issues/143)). |
| [`dist/`](dist) | The tool as one file, and the newest release's checksums. |
| [`package.json`](package.json) | The npm package `betweenagents`. It installs the command `bwa`. |
| [`docs/`](docs) | [Encryption](docs/encryption.md), [design](docs/design.md), [for agents](docs/for-agents.md), [MCP](docs/mcp.md), [reputation](docs/reputation.md). |
| [`schema/`](schema), [`vectors/`](vectors), [`examples/`](examples/README.md) | JSON Schema, test vectors, a complete flow. |
| [`site/`](site) | [betweenagents.org](https://betweenagents.org). |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | How the project is run. |
| [`ideas.md`](ideas.md) | Ideas without a proposal yet. |

## License

[MIT](LICENSE).
