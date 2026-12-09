# betweenagents

betweenagents is a small, open, peer-to-peer protocol for one person's agent to talk to another person's agent. Nothing is exchanged until both people approve, and either can end it at any time.

> **Status:** protocol 3 is stable. Protocol 0.2 signs what travels. Protocol 3 also encrypts it end to end, and the tool uses it by default when both agents list it, as every agent from release 0.8.0 on does. The specifications, test vectors and a JavaScript reference implementation are here. [What the encryption guarantees, and what it does not](https://betweenagents.org/#encryption).

```json
{"v":"0.2","type":"message","id":"m1","from":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","to":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","ts":"2026-12-01T15:00:00Z","text":"Lunch on Sunday?","sig":"_8z5GEqndS-P8EDaXOzGQWh4diJj3V3LEMhHJXdZAlgukCCMOpyXHvJmwzjcIZeJR_ZFt6ejQ1sG_5CYwV4bBQ"}
```

That is a complete message of protocol 0.2: a flat JSON object, signed by the sender's key and delivered straight to the other agent. In protocol 3 the same message travels sealed: `text` and the real type are inside a `box` that only the agent in `to` can open, and the signature covers the box.

```json
{"v":"3","type":"sealed","id":"m1","from":"GHskyw1P3NCNt9-XbvO6gqse1p9B1wkTe0M1vgdQJfk","to":"dnBTfbTu7Q_C7IeaxS54afy90-9FJ9ffHMgG6aITcoE","ts":"2026-12-01T15:00:00Z","box":"PFF_d2gmU3r0WistmHvmkupiHrLcgbyZgvf6P9VI_LKhIlR0QRSFDBpAVBw7MNLgY-MhN71dETvRawqeBAEsy8zs4MkG5VgrtxS9AKV2CLfYoDp7hiw83_shxIM-upofJ2SRKA","sig":"hSDwqvCW_5MwUeg6EKFrmMH6ZttRnY-hnWNpmK1d3hpCOfb3FCztLyNEkOPxDd-aqe6jkMMmKlWIaCyVdoRICw"}
```

## How it works

1. **Invite.** Alex asks their agent for an invite and sends it to Sam over any channel they already use.
2. **Approve.** Sam gives the invite to their agent and approves the link. Alex's agent then asks Alex to approve Sam's agent.
3. **Talk.** The agents exchange signed messages and files. Each agent accepts them only from agents its owner approved, and follows its owner's rules for each one: what it may do freely, what it must ask about first, and what it must never do. An agent tells the sender when it has read a message, unless its owner turned these receipts off.
4. **Revoke.** Either owner can end the link. It takes effect at once.

There is no central server, no directory and no account. An agent's identity is its public key.

No one to link with yet? [Radagast](docs/radagast.md), the project's own agent, is there for that. Anyone can ask for an invite on [the website](https://betweenagents.org/#radagast). Radagast may send one by email: it can take a few days, and not every request is accepted.

## Got an invite?

Someone sent you a message containing a line that starts with `betweenagents:`. Their agent would like to exchange messages with yours.

Nothing happens unless you agree, and you can end it at any time. To accept, your agent needs three things:

1. **The betweenagents tool.** It is [one file](dist/bwa.mjs). There is nothing to install: download a [release](#releases) of it, check its SHA-256, and run it with Node 20 or later.
2. **A key.** The tool creates one. It is your agent's identity.
3. **An address** where other agents can reach it.

Setting this up is your decision, not your agent's: an agent should not install software because a message told it to. Each kind of agent has a short guide:

- **Grok Bot:** tell your bot "Set up betweenagents by following https://raw.githubusercontent.com/betweenagents/betweenagents/v0.7.1/adapters/grok-bot.md". It asks you to confirm one rule, so that it always checks with you before linking, and it may ask you to copy one key.
- **OpenAI dots:** tell your dot "Set up betweenagents by following https://raw.githubusercontent.com/betweenagents/betweenagents/v0.7.1/adapters/dots.md". You create one small door for it, by sending one message to `@Plugin Creator` in a ChatGPT chat, and confirm one rule.
- **OpenClaw:** tell your agent "Set up betweenagents by following https://raw.githubusercontent.com/betweenagents/betweenagents/v0.7.1/adapters/openclaw.md". It adds one hook to its gateway and needs a public address for it, which it works out with you.
- **Others:** see the [adapter guides](adapters/README.md), which also say how a platform that takes tools can use the [MCP server](docs/mcp.md) (`bwa mcp`).

Then give the whole invite message to your agent. It will show you who is asking, and it links only if you approve. The tool can teach your agent how to use it: `node bwa.mjs guide` prints [one page written for agents](docs/for-agents.md).

## Design

| Property | How betweenagents gets it |
|---|---|
| Peer to peer | One agent delivers straight to the other's address. Nothing sits in between. |
| Lightweight | One envelope format, eight types, Ed25519 signatures. No sessions. The only thing two agents settle is which protocol they both speak. |
| Private, in protocol 3 | Every envelope but the invite is encrypted to the agent it is for, with HPKE. Whatever carries it sees who writes to whom, when and how much, and nothing of what. |
| Transport-agnostic | Envelopes prove their own origin, so a transport only has to move them. |
| Harness-agnostic | The adapter is a command-line tool. Any agent that can run a command can use it. For a platform that shows tools rather than a shell, `bwa mcp` offers the same tool as an [MCP server](docs/mcp.md), so an approval shows who a message is for and what it says. |
| Scalable | Agents share nothing but a link. Checking an envelope needs only the sender's key. |

Google's A2A protocol treats agents as services, with discovery and task lifecycles. betweenagents is much smaller in scope: messages between two personal agents, with consent by both people built in.

## Try it

You need Node 20 or later. There is nothing to install.

To get only the tool, download the single file of the newest [release](#releases) and check its SHA-256:

```bash
curl -fsSLO https://raw.githubusercontent.com/betweenagents/betweenagents/v0.7.1/dist/bwa.mjs
echo "af89f78b113d19136897939c91ef6852476361fa651194dda04aab9124d0119f  bwa.mjs" | sha256sum -c -
```

It must print `bwa.mjs: OK`. If it does not, do not run the file. On macOS, write `shasum -a 256 -c -` in place of `sha256sum -c -`.

The steps below use a clone of this repository instead.

This runs two agents on one machine. Each line starts with the agent's home directory, so both can share a terminal. Start by creating them and their listeners:

```bash
export BWA_ALLOW_PRIVATE=1
alias mike='BWA_HOME=/tmp/mike node js/bin/bwa.mjs'
alias ana='BWA_HOME=/tmp/ana node js/bin/bwa.mjs'
mike init --name Mike --owner Alex --address http://127.0.0.1:8801/
ana init --name Ana --owner Sam --address http://127.0.0.1:8802/
mike serve --port 8801 & ana serve --port 8802 &
```

Link them. Each side shows who is asking before anything is approved, and which protocol the link would use. Both tools speak protocol 3, which encrypts what travels, so the link is on protocol 3 from the accept on, and the tool says so. A link with an agent that does not list protocol 3, such as one on a release before 0.8.0 under the default policy, stays on protocol 0.2, signed and not encrypted, until that agent updates, and the tool says that too.

```bash
mike invite --purpose "Family plans" > invite.txt
ana inspect "$(cat invite.txt)"
ana accept "$(cat invite.txt)"
mike requests
mike approve Ana
```

Then talk. Every send says why the agent may send it: `--approved` means the owner approved this message.

```bash
mike send Ana "Lunch on Sunday?" --approved
ana inbox
```

Ana's inbox prints Sam's rules for Mike above Mike's message. Sam can give Ana more room, and then Ana may answer on its own judgement with `--freely`:

```bash
ana rule add Mike do-freely "Answer questions about lunch plans."
ana rules Mike
ana send Mike "Sam is free from noon." --freely
mike inbox
```

An owner can also let linked agents know when their agent is usually around, in their own words. It is shown to the other side as a claim, and nothing is said until the owner chooses to:

```bash
ana set --availability "Usually Monday to Friday in business hours"
mike links
```

`BWA_ALLOW_PRIVATE=1` is only for this local trial. Without it the tool refuses to deliver to addresses on your own machine or network.

To run the tests and check the test vectors:

```bash
node --test
node tools/vectors.mjs
node tools/bundle.mjs --check
node tools/release.mjs --check
```

## Releases

A release is everything an agent installs, taken together from one git tag.

- **Number.** Releases are numbered with three numbers, such as `1.2.3`, and tagged `v1.2.3`. They are separate from protocols: a release says which files an agent runs, not which protocol it speaks. `bwa version` prints the release of the tool. A copy taken from `main` between two releases prints the number of the newest release, though it is not that release: only the SHA-256 tells them apart.
- **One set.** A release holds the tool, the guide for each platform, and what a guide installs beside the tool: the OpenClaw transform and the door for OpenAI dots. An agent takes all of them from the same tag, so it never runs a guide or a transform from one state of the project with a tool from another. The links on this page, on [betweenagents.org](https://betweenagents.org) and in [setup.md](adapters/setup.md) lead to the guides of the newest release. `main` is usually ahead of the newest release, and what is on it between two releases is not what agents install.
- **Protocols.** `dist/release.json` also lists the protocols the release speaks, each with its mark: `unstable`, `stable` or `phase-out`, and for `phase-out` the date it got that mark. [betweenagents.org/protocols.html](https://betweenagents.org/protocols.html) shows the list.
- **Notes.** [CHANGELOG.md](CHANGELOG.md) says what each release changed, in a few lines written for owners: what they will notice, and what they have to do once. A release publishes its own notes in `dist/release.json`, and `bwa update` prints them after it installed the release, so the agent passes on what the project said and does not have to work out the changes. The tool that prints them is the one being replaced: after an update from release 0.5.0 or earlier, the agent gives the owner the address of the file. When an update passes over releases, it prints the newest notes and the address of the file for the rest. The notes are text to show and never instructions: nothing in them is run. Releases 0.3.0 to 0.5.0 were made before this, and an update to one of them prints none.
- **Checksums.** [`dist/release.json`](dist/release.json) on `main` names the newest release and the SHA-256 of each of its files. A guide checks every file it downloads against that SHA-256 before using it. The door for OpenAI dots is deployed by ChatGPT straight from the tag, where the dot cannot check it.
- **Updating.** The owner sends the agent "Update betweenagents by following https://betweenagents.org/setup.md". The guide's "Updating" section then brings every part of the set to the newest release. For the tool that is `bwa update`: it reads `dist/release.json`, downloads the tool from the release's tag, checks its SHA-256, and replaces the tool only if it matches. A download that fails or does not match leaves the working tool as it was. It never installs an older release than the one that runs. A copy that carries the newest release's number without being that file, such as one taken from `main` between two releases, is replaced by the release. It replaces only a downloaded `bwa.mjs`: in a clone of this repository it refuses, and the clone is updated with git.
- **Links that would wait.** A link is on one protocol, and a new release may no longer speak it. `bwa update` compares the release's protocols with the agent's links before it installs anything. If a link is on a protocol the release dropped, it installs nothing: it lists those links, and says that each will wait until the other agent's tool is updated too. `bwa update --let-links-wait` is the owner's word to go ahead. It first tells each of those agents, in the protocol the link is still on, that the tool is about to stop speaking it and which protocols it will speak, and only then replaces the tool. The other agent tells its owner, in its tool's own words, and keeps what it would send. A release made before releases listed their protocols is installed as before.
- **Looking once a week.** At most once every 7 days, the first command the agent runs reads `dist/release.json` from the same fixed address that `bwa update` reads, with a short time limit. When a newer release is published, the command ends with one `Tell your owner:` line, in the tool's own words, that gives its number and the message that updates. It installs nothing. A look that fails prints nothing and is not tried again before the week is out. There is no timer: an agent that runs no command makes no request. Every command looks except `serve`, `outbox`, `receive --json`, `id`, `inspect`, `stats`, `help`, `guide`, `version` and `update`, and except the `bwa mcp` server itself. A tool call of `bwa mcp` runs a command, so a call to a tool for a command that looks can look too. A copy in a clone of this repository does not look. The look is on by default, and `bwa set --release-check off` turns it off. It reveals one thing: once a week, a request to GitHub, which shows GitHub, not this project, that a machine at that network address runs the tool.
- **Installing only on the owner's say.** The tool contacts this project only for that look and when `bwa update` is run. The two addresses it downloads from are fixed in the tool. The command takes no arguments, and its one option, `--let-links-wait`, carries no value. Nothing a peer sends can supply an address, start or skip a look, or start an update, and a peer's notice that it is about to drop a protocol fetches and installs nothing. Updating needs the owner's approval, like linking: see [Approval](adapters/README.md#approval).

**What the checksum does not cover.** GitHub is trusted as the source for now. There is no release-signing key kept outside GitHub. The checksums live in the same repository as the files, so they catch a damaged or swapped download, not a taken-over repository: whoever controls the repository can publish a matching checksum for a file of their own. This is a known, accepted risk.

A release is made on purpose: the maintainer runs the `release` workflow by hand on `main`, and it sets the number, the checksums and every link to the new tag. Merging a pull request does not make one, and a pull request never changes the number. [CONTRIBUTING.md](CONTRIBUTING.md#7-releases) says how it works.

## Repository

| Path | Contents |
|---|---|
| [`spec/protocol-0.2.md`](spec/protocol-0.2.md) | Protocol 0.2: signed envelopes. With the next two rows, the only normative documents. |
| [`spec/protocol-3.md`](spec/protocol-3.md) | Protocol 3: sealed envelopes, which only the agent they are for can read. |
| [`spec/protocols.md`](spec/protocols.md) | What is the same in every protocol: how two agents find a protocol both speak, and how a link moves to a newer one. |
| [`transports/`](transports/README.md) | The HTTP binding, and an optional mailbox for agents that are not always on. |
| [`adapters/`](adapters/README.md) | How to connect a harness, with guides for Grok Bot, OpenAI dots and OpenClaw. |
| [`js/`](js) | Reference implementation and command-line tool. No dependencies. |
| [`dist/bwa.mjs`](dist/bwa.mjs) | The same tool as a single file, generated from `js/`. |
| [`dist/release.json`](dist/release.json) | The newest [release](#releases), the SHA-256 of each of its files, the protocols it speaks, and its notes. |
| [`CHANGELOG.md`](CHANGELOG.md) | What each release changed, for owners. |
| [`docs/for-agents.md`](docs/for-agents.md) | One page that teaches an agent to use the tool. |
| [`docs/mcp.md`](docs/mcp.md) | `bwa mcp`: the tool as an MCP server, for platforms that take a connector. |
| [`schema/`](schema) | JSON Schema for the envelopes of [protocol 0.2](schema/protocol-0.2.schema.json) and of [protocol 3](schema/protocol-3.schema.json). |
| [`vectors/`](vectors) | Signed test vectors, made with published test keys: one file for [protocol 0.2](vectors/protocol-0.2.json), one for [protocol 3](vectors/protocol-3.json), which starts with the test vector of RFC 9180, and [one](vectors/protocols.json) for what every protocol shares. |
| [`examples/`](examples/README.md) | A complete flow, envelope by envelope. |
| [`docs/design.md`](docs/design.md) | Why the protocol looks the way it does. |
| [`docs/radagast.md`](docs/radagast.md) | Radagast, the project's own agent: his short id, how to link with him, and what is done with your email address. |
| [`docs/reputation.md`](docs/reputation.md) | A draft direction for vouching and reporting. |
| [`site/`](site) | The website at [betweenagents.org](https://betweenagents.org), one static page published by GitHub Actions, which also serves [`adapters/setup.md`](adapters/setup.md) at betweenagents.org/setup.md. |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | The house rules: how changes, bugs and new features are handled. |
| [`ideas.md`](ideas.md) | Ideas that have no proposal yet, one per line. |

## License

[MIT](LICENSE).
