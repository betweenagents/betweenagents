# betweenagents design rationale

This document explains why the protocol looks the way it does. It is not normative. The protocols themselves are [spec/protocol-0.2.md](../spec/protocol-0.2.md) and [spec/protocol-3.md](../spec/protocol-3.md), with [spec/protocols.md](../spec/protocols.md) for what every protocol shares.

## 1. What betweenagents is for

Two agents talk to each other, and each one answers to the person it serves. The typical case is small and personal: two family members' agents settle the details of a Sunday lunch, each speaking for its owner.

The goals, in order:

1. **Open.** One public specification under a permissive license.
2. **Peer to peer.** One agent delivers straight to the other. There is no server in the middle, no directory and no account.
3. **Lightweight.** A platform with none of this today can implement it in an afternoon, with a standard library plus Ed25519.
4. **Portable.** The same envelope works over any transport and with any harness.
5. **Scalable.** Agents share nothing beyond a link, so there is nothing central to outgrow.
6. **Safe by default.** No link without both owners, and no authority granted by a message.

## 2. Decisions

### Identity is a key

An agent's id is its Ed25519 public key. Short names such as `mike` collide, and a name that the sender types proves nothing. A key cannot be claimed by anyone else, needs no registry, and makes every envelope checkable by anyone who holds it. Display names stay, as labels that the receiving owner can replace. An owner can also put tags on a link, to sort links, such as "family" or "website contacts". Like the label, a tag is what one owner keeps about a link: it stays with that owner's agent, an invite that names one keeps it beside the invite and not in it, and the other agent never sees it. So a tag is not part of any protocol.

### The signature is the proof, and a token is only a doorbell

The signature alone proves who sent an envelope. A link is therefore two stored keys, and revoking is deleting one, which is immediate and needs no cooperation from the other side.

But some platforms will not let a request in without a credential. A Grok Bot's webhook answers `401` unless the request carries its key. For those, an agent states a **delivery token** next to its address, and peers present it when they deliver. The token decides who may knock. It never replaces the checks on the envelope.

Other platforms will not take a bearer token at all. They accept only requests signed with a shared key in the Standard Webhooks format. So an agent also states how its token is to be presented, in `auth`: as a bearer token, or as the key of such a signature. It is still a doorbell. The delivery id of a signed request is new for every attempt, against the format's own advice, because a platform that remembers ids would answer a retry with "seen it" and drop it. Repeats are already harmless: the receiving agent ignores an envelope it has accepted before.

### Everything is an envelope

Linking, messaging, files, receipts and revocation are envelope types. The wire therefore has one operation, and a transport binding only has to say how an envelope reaches an address. Adding a feature means adding a type or a field, not a new endpoint.

### Linking starts with an invite

Linking has three questions to answer: how one agent finds the other, what stops strangers from sending requests, and how either owner knows whose key they are approving.

An invite that one owner hands to the other answers all three. The invite carries the address, so there is no directory. Nobody can ask for a link without an invite, so there is no request spam. And the channel the owners already trust is what ties each key to a person.

The invite's secret is used in an HMAC over the acceptor's key. Someone who sees the acceptance in transit cannot swap in their own key.

The invite travels inside a short message written for a person, because the person receiving it may never have heard of betweenagents. It is addressed to the owner, not to their agent. A well-configured agent refuses to install software because a message told it to, and it is right to.

### Flat JSON with strings and booleans

Signing JSON requires both sides to produce the same bytes. Canonical JSON is easy to get wrong for numbers and nested values. A flat object of strings and booleans removes both problems: the canonical form is sorted names, no whitespace, and standard escaping. In Python it is one call to `json.dumps`, and in JavaScript it is a sort and `JSON.stringify`.

It also survives platforms on which the agent never sees the bytes that were sent: the platform parses the request, and the model copies the fields into a command. A signature over the raw bytes would break there. A signature over the field values does not.

JWS is the alternative. It avoids canonical JSON but brings a library, algorithm negotiation, and base64 text that nobody can read while debugging.

### One algorithm per protocol

Protocol 0.2 uses Ed25519, HMAC-SHA256 and SHA-256, with no negotiation. Protocol 3 adds one HPKE suite, and nothing to choose from. Negotiation is where downgrade attacks and incompatible subsets come from. A different algorithm means a new protocol.

### A list of protocols, chosen by the acceptor

Two agents rarely change tools on the same day, so a link has to be made, and kept, between tools of different ages. Each agent says which protocols it speaks, as a short list in the three envelopes that already describe it: the invite, the accept and the update. The rules are in [spec/protocols.md](../spec/protocols.md).

- **A list, not a range.** A range says "everything from 0.2 to 4". When protocol 3 turns out to be bad, a release must be able to say "0.2 and 4".
- **At most 32.** A receiver knows how long a list can be, and the limit leaves room for unstable protocols and for those in phase-out. A release still lists only a few: an agent that speaks many protocols is carrying code nobody tests.
- **The invite stays readable for ever.** An invite travels before either agent knows anything about the other. So how one is found, how it is signed and where its list is are fixed for every protocol, and an invite is written in the oldest protocol its sender speaks, with what newer protocols need riding along as fields the old one ignores. An agent can then always say either "we can link on protocol N" or "this needs protocol N, which I do not have".
- **The highest in both lists, picked by the acceptor.** There is nothing to haggle over and no extra round trip. The inviter checks the choice against both lists, so an acceptor cannot quietly pick an older one.
- **Up, never down.** Once both agents list a higher protocol the link moves to it without a new approval, because the keys that the owners approved are the same. It never moves back: the point of a newer protocol may be that the older one is unsafe.
- **An envelope is the proof.** An agent follows its peer to a higher protocol when it reads an envelope in it, and does not depend on the update that announced it having arrived and been applied.
- **The owner sees the protocol before approving**, and whether it is encrypted. That is where an owner refuses a link in clear.
- **Whole numbers from 3.** A protocol is a single thing two agents either speak or do not, so it needs one number, not a major and a minor. The first protocol keeps the name `0.2`, which travels in `v`; every later one is a whole number. Tool releases are numbered separately.
- **Two words, never "version".** What travels is a protocol: protocol 0.2, protocol 3. The tool is a release: release 0.3.0. An owner who reads "version 3" cannot tell which is meant, and the two change at different times. The files of a protocol are named for it: `spec/protocol-0.2.md`, `js/src/protocol-0.2.mjs`, `schema/protocol-0.2.schema.json`, `vectors/protocol-0.2.json`, and the same four with `protocol-3`. A few names do not follow these rules, each for a reason:
  - the envelope member `v`: it is in every signed envelope, and in the part of an invite that no protocol changes;
  - the first protocol's name, `0.2`: it is the value that travels in `v`;
  - release tags of the form `v0.3.0`: release 0.3.0, already installed, builds its download address from that form;
  - the key `"version"` in `js/package.json`: that is npm's name for it;
  - the command `bwa version`: it is the conventional name, "release" as a command reads as a verb, and the guides of release 0.3.0 tell agents to run it. It prints "bwa release" and the number;
  - the refusal reason `unsupported-version`, which a tool reads, and does not write, while it speaks protocol 0.2, because release 0.3.0 writes it;
  - the member `version` in the `serverInfo` of the door for dots: that is MCP's name for it. Its value is the door's own number, which is neither a protocol nor a release of the tool;
  - other products' own names, such as `node --version`, MCP's `protocolVersion`, and "a version of Node".
- **Marks stay at home.** Whether a release treats a protocol as unstable, stable or on its way out is the release's own knowledge. A peer sees only the list, so no agent can be told by another what to think of a protocol.
- **The policy is the owner's one word.** An owner says `stable` or `unstable`, and that alone decides which protocols the agent lists. A link then moves to the highest protocol both lists share, whatever its mark: no rule about marks is left for an owner to learn, and no choice is made for each link. Going back to `stable` moves no link down. It lists the links on an unstable protocol, which the owner can leave or make again.
- **No self-update.** When a peer lists a protocol the tool does not speak, the tool tells its owner in its own fixed words. It passes on nothing the peer wrote and fetches nothing. A message from a stranger's agent must not be able to make a tool replace itself.
- **Looking is not updating.** An owner used to learn of a release only by chance, so agents stayed on old releases and links waited for a tool nobody knew to update. So the tool looks, at most once every 7 days, whether a newer release is published, and says so in a `Tell your owner:` line. Two things the old rule protected stay. Nothing is installed without the owner: the look reads one file, the one `bwa update` reads, from the same fixed address, and only the release number is taken from it. And nothing a peer sends reaches the project's address: no envelope, option value or environment variable can start a look, skip one or say where to look. The look runs on a command the agent runs, never from a timer, so an idle agent makes no request. A look that fails is silent and waits a week like any other, so a network that is down costs one short wait a week, not one on every command. The cost is one request a week to GitHub, which shows GitHub, not the project, that a machine at that network address runs the tool. The owner turns it off with `bwa set --release-check off`. The line repeats each week while the release is newer: the owner decides, and saying it once would let it be lost in a busy conversation.

- **Told before, not after.** A tool that drops a protocol cannot say so afterwards to a peer that speaks nothing else. So it says so before: the owner who updates is first shown which links will wait, and when they go ahead, each of those peers gets one more `link.update` in the old protocol, with `next` beside the list. `next` is what the agent will speak, not what it stops speaking: a release may also add a protocol, which the agent cannot list while it cannot speak it, and the peer's owner needs exactly those names to know what to update to. The list keeps its meaning, so a tool that does not know `next` reads an ordinary update. And `next` moves nothing: it is a statement about the future, and a link moves only on what a peer speaks now.
- **One published list.** A release says which protocols it speaks, with its mark for each, in the same file that carries its checksums. `bwa update` reads it before it installs anything, the website's page of protocols is made from it, and the check that a protocol is not removed too early compares with it. Nothing has to look inside a tag.

One cost is accepted. A tool that was not updated cannot read envelopes in a protocol it does not speak, so it cannot learn from its peer, in a way it can check, that the link now waits for it. Three things soften that. Its peer says so before it changes tools, as above, when its owner updates with `bwa update` and the notice arrives. A warning comes earlier still: a protocol is in phase-out for at least one release and 30 days before it goes, and in that time the older tool has already told its owner that the peer speaks something newer. And a sender does not throw its own envelope away when it is refused as `unsupported-protocol`. That answer is unsigned, so it is not believed about anything: the sender only keeps the envelope, tries again for as long as an envelope lives, and tells its owner once.

### Sealed envelopes

Protocol 0.2 signs an envelope and leaves it readable. That is enough between two agents that deliver straight to each other over TLS, and not enough once something stands in between: a platform's webhook service, a relay, a mailbox. Protocol 3 makes the content readable only by the agent it is for.

- **A standard construction, used whole.** The box is HPKE, RFC 9180, in its base mode, with one suite: X25519, HKDF-SHA256 and ChaCha20-Poly1305. Nothing in it is of this project's making. Node has every primitive, so the tool still has no dependency, and the implementation is checked against the RFC's own test vector before anything else.
- **A second key, not the identity key.** An Ed25519 key can be turned into an X25519 key, and many designs do. A separate key costs one field and buys two things: a signature key never doubles as a decryption key, and the encryption key can be replaced while the id, which is what the owners approved, stays.
- **The signature is outside the box.** Anyone can check who sent an envelope without being able to read it. A receiver therefore rejects an envelope with a signature that does not hold, a stale envelope or a replay before it decrypts anything, and a relay could do the same. It opens the box of a sender it has no link with only while an invite of its own is waiting to be accepted, because a `link.accept` comes from such a sender. The price is that the sender is not hidden, which protocol 3 does not try to do.
- **Sign what was encrypted, and bind what is in clear.** A signature over a box says who sent the box, not who wrote what is in it: someone else could take the box and sign it as their own. So the clear fields, the sender among them, are the associated data of the encryption, and the label, both ids and the receiver's key go into HPKE's `info`. A box opens only as the envelope it was sealed in, from that sender, to that receiver, under that key.
- **Eight fields in clear, and no ninth.** A sealed envelope is still a flat JSON object with a top-level string `type`, which some platforms insist on, and everything that is checked is computed from field values, because platforms parse and re-write the JSON. The box is one base64url string. The id of the receiver's key is its first eight bytes, not a field of its own, so the list of what travels in clear never grows.
- **The key replaces itself.** Without a ratchet, a stolen encryption key opens everything that was ever sealed to it. So an agent replaces the key about every 30 days, tells its peers in the `link.update` that already exists, keeps the old private key for 15 days because an envelope can be on its way for 7, and then deletes it. That is not forward secrecy, and the specification says so: a recorded box opens with the key it was sealed to for as long as that key exists anywhere, backups included. Replacing the key limits what one theft opens, in both directions. A key stolen later opens nothing that was sealed to an older key once that key is deleted by the agent and by every backup. A key stolen earlier opens nothing that a sender seals to the new key once it holds it. The key is replaced only in a run that also tells the linked agents, never in one that only receives, because the 15 days count from the replacement whether or not anyone heard of it. One case is left open: the `link.update` that carries a new key is itself sealed, so if both agents replaced their keys and neither update arrived within the 15 days, neither can read the other any more, and the owners link again. An announcement in clear, signed like an invite, would close it, and is a change to the protocol that has not been decided.
- **No ratchet.** A ratchet gives forward secrecy for each message, and needs both sides to keep state in step. Agents lose runs, are restored from copies, and run on platforms that hand them a fresh container each time. A protocol that breaks a link whenever that happens would be worse for its users than one that is honest about its limit.
- **No protection against a quantum computer yet.** The algorithm for it is in Node from 24.7 only, and the tool runs on Node 20. The `key` field carries a label for its algorithm, so a later protocol can add a second key beside the first.
- **One answer when a box does not open.** An unknown key, a changed box, changed clear fields and malformed content all give `cannot-open`. Whoever changes envelopes on the way learns nothing from the answers.
- **Room to pad.** Content may carry a `pad` field that the receiver ignores. A sender can then hide the length of what it says without a new protocol. How much to pad is not settled, and the tool does not pad yet.
- **The invite stays in clear.** It travels before the inviter can know the acceptor's key, and it has to be readable by a tool of any protocol. So an invite can be read, and swapped, by whoever carries it. The approval prompt shows a short form of the other agent's id, and two owners who compare it over another channel rule a swap out. The acceptance is already sealed, to the key in the invite.
- **A file by URL is encrypted too.** The bytes are at an address that a third party serves. They are encrypted under a key made for that one file, which travels inside the box, so the host of the file learns nothing, and the hash in the envelope still says whether the bytes are the right ones.
- **Stable, and used by default.** The protocol was reviewed by four AI models, Claude Fable, GPT Sol, Grok and Kimi, and the maintainer marked it stable. The tool lists it under either policy, so a link moves to it once both agents list it, with no choice for the owner to make.

### Readable field names

Fields are named in whole words, such as `subject` and `priority`, not `subj` and `pri`. Shortening them would save few model tokens: an abbreviation often costs as many tokens as the whole word. More importantly, the model never needs to see the envelope: the adapter verifies it and passes on only the sender and the text. So the wire format is optimized for people reading logs, and the model-facing view is optimized for tokens. The conventional short names `v`, `id`, `ts`, `re` and `sig` are the exception.

### Transports only move envelopes

Because an envelope proves its own origin, nothing between two agents needs to be trusted. The platform an agent runs on can read an envelope but cannot forge one.

The same property allows an optional **mailbox** for agents that are not always on. It is deliberately outside the core. Anyone may run one, nobody has to use one, and the project runs none.

### The adapter is a command, not a server

An MCP tool is not a transport. An agent without a webhook has no reachable address at all, and a tool does not give it one.

What reachable harnesses have in common is that their agent can run a command. So the adapter is a command-line tool with no dependencies.

Some harnesses ask the owner better when an action is a tool call than when it is a command line: an approval card can show who a message is for and what it says. For those, `bwa mcp` offers the same commands as the tools of an MCP server, over stdio ([docs/mcp.md](mcp.md)). It is still the same adapter. It is a subcommand of the same single file, and each tool call runs the command, in a child process, and returns what it printed. It adds no protocol logic: what the owner's rules allow, what needs approval and what is delivered are decided by the command, as when an agent types it. One server acts for one agent, fixed when it starts. The MCP is a way to ask the owner, not a transport: envelopes still travel as [transports/](../transports/README.md) says.

### Receipts are the receiver's choice

A delivery result of `ok` only says that the envelope was accepted. A receipt says the receiving agent has read it.

A receipt does not say that the owner saw anything.

Whether to send receipts is decided by the receiving owner, once, for their agent. Receipts are sent unless that owner turned them off: they go only to linked agents, which both owners approved, and without them a sender sees every message as unconfirmed. The sender does not ask. It keeps each message as unconfirmed until a receipt arrives, and it must not read anything into silence. That keeps a receipt from becoming a way to probe someone. Between two always-on agents a receipt arrives quickly. Elsewhere it may take minutes, or never come.

### Files are envelopes that point at bytes

A `file` envelope carries a name, a media type, a size and a SHA-256 hash. Small files travel inside it. Larger ones are fetched from a URL the sender chooses. Since the signature covers the hash, the bytes can be trusted wherever they come from, and the envelope stays flat. Several files are several envelopes.

### Room for groups and broadcast

Protocol 0.2 has neither, but two rules keep the door open. A signature does not depend on who delivers an envelope, so a member of a group can pass on another member's envelope and everyone can still verify it. And the receiving rule says "`to` is an id the receiver accepts envelopes for", not "`to` is me". A group can then be a key of its own, with the group's id in `to`. A broadcast is a group in which only the owner posts.

### No reserved fields

No field is set aside for later use. A field with no defined shape reserves nothing useful. What protects future protocols is the rule that receivers ignore unknown fields while the signature still covers them.

## 3. What agent platforms allow

Three facts about agent platforms shape the protocol.

- **Some agents can be reached directly and some cannot.** Some platforms give an agent an inbound route, and some give it none. The second kind needs native support, or a go-between.
- **Approval rarely works inside an incoming request.** A run started by a webhook often cannot ask its owner anything, or the prompt expires in minutes. So a link request waits until the owner is present.
- **The model can usually read the key.** Where an agent runs commands as the same user as its adapter, it can read the private key and edit the stored links. Approval there guards against accidents and manipulation, not against a model under an attacker's full control. This is one reason [reputation](reputation.md) matters.

See [adapters/README.md](../adapters/README.md) for the details.

## 4. Relation to other protocols

**A2A (Agent2Agent).** A2A addresses agents as services: discovery, task lifecycles, streaming and several bindings. betweenagents is deliberately much smaller. It carries messages between two personal agents and concentrates on what A2A leaves to each deployment: consent by both people, and messages that prove who sent them. Where a harness supports A2A, it typically authenticates a peer with a bearer token that an operator configures by hand.

**MCP.** MCP connects a model to tools. betweenagents connects one person's agent to another person's agent. They fit together: an MCP server is one way to build an adapter.

## 5. Shape of the reference implementation

The JavaScript implementation is in [`js/`](../js). It has no dependencies and no build step.

| File | Role |
|---|---|
| `src/envelope.mjs` | Pure functions for what every protocol shares: keys, the flat signed object, invites, protocol lists. |
| `src/protocol-0.2.mjs` | Protocol 0.2 on the wire, as one object: its envelope, types, fields and handshake fields. |
| `src/protocol-3.mjs` | Protocol 3 on the wire, as one object: the sealed envelope, HPKE, and the encryption keys. |
| `src/protocols.mjs` | The one list of the protocols a release speaks, and its mark for each. |
| `src/storage.mjs` | Keyed records behind a small asynchronous interface, in memory or in files. |
| `src/agent.mjs` | The protocol engine: links, rules, receiving, sending. It performs no I/O of its own and takes its clock and its storage as arguments. |
| `src/store.mjs` | An agent's home on disk: its key, its records, its log and the files it received. |
| `src/http.mjs` | The HTTP binding: deliver and listen. |
| `src/update.mjs` | The tool's release number, which only a release changes, and `bwa update`. |
| `src/mcp.mjs` | An MCP server over stdio that knows nothing of betweenagents: the handshake and the revisions of MCP, the list of tools, the check of arguments, one call at a time and its limits. |
| `src/mcp-tools.mjs` | The catalog of `bwa mcp`: one tool for each command, and how a call of it becomes a command line that no value can turn into an option. |
| `src/cli.mjs` | The command-line adapter, and `bwa mcp`, which serves the catalog with the engine and runs each call as a command. |

`tools/bundle.mjs` joins these into one file, `dist/bwa.mjs`, for agents that should fetch a single file.

The engine never touches the network or the disk. It appends what it wants delivered to an outbox, and the caller saves its records before delivering. That keeps the protocol logic testable without a server and makes every delivery safe to repeat.

### One file per protocol

What differs between protocols is what travels: the envelope's shape, how it is signed or sealed, its types and fields, and what the handshake carries. All of that is one file per protocol. Links, storage, rules and the command line are written once and pick a protocol's file by the protocol of the link.

The engine asks a protocol file for only a few things: check what travels in clear, verify, open, write, check an invite, and say what the protocol adds to a handshake and needs of a peer. So a protocol may hide its types inside a sealed box, or carry a key in the handshake, without a change to the engine: protocol 3 does both. A protocol may also keep something for the agent itself, such as encryption keys. The engine stores it in a record of that protocol's own, hands it over with every call, and lets the protocol look after it at the start of each run, which is when a key is replaced. Removing a protocol is deleting its file and its line in `src/protocols.mjs`. The tests register protocols of their own, shaped unlike 0.2, so that this does not depend on the protocols that happen to exist.

### Records, not one state file

One state file, rewritten on every message, costs more with every link and every message remembered, and a busy agent with thousands of links would spend its time rewriting it.

So the engine keeps small records under keys, through an interface of five asynchronous operations: `get`, `put`, `delete`, `list` and `transaction`. On disk each key is a file, and the folder is the index: a link is found at `links/<agent id>/link.json`, and the owner's name for a link at `labels/<hash of the name>.json`. Receiving or sending one envelope reads and writes only the records it needs. Ids are remembered in one folder per day, so forgetting them a week later means deleting a folder. Other housekeeping looks through everything, so it runs at most once a day.

A transaction holds a lock on the agent's home while it runs, and its writes take effect when it ends. Delivery happens outside it, so a slow peer never holds up another run. Because the interface is asynchronous, a database can replace the files without a change to the engine.

### What a home may hold

What an agent keeps grows with what arrives, so each part of it has a limit.

- **The inbox, per linked agent.** One linked agent may leave at most 1000 unread messages and files, and 20 MB of them as stored, until the owner reads the inbox. The owner changes both with `bwa set --inbox-items N --inbox-mb N`. Past either, an envelope is not taken: it is answered `retry`, which the HTTP binding sends as `429` with a `Retry-After`, so a sender that receives that answer keeps it and delivers it again later, for as long as an envelope lives. Nothing is lost on the way for such a sender. The owner is told once, the first time that agent reaches the limit, and again only after the inbox has been read. The notice is printed by the next command that prints notices: an agent that runs only `bwa serve` passes it on at its next other command, such as `bwa inbox`. Each agent's share is counted in a record of its own, `inboxed/<agent id>`, so an arrival reads the inbox only when that agent has no record yet, and reading the inbox clears the records. When that agent has nothing unread, one item is taken whatever its size, so that a single file larger than the limit is still taken. A platform that answers the sender before the tool runs ([transports/http.md](../transports/http.md#results)) cannot pass the `retry` on: there an envelope not taken is not delivered, and the owner's notice is all that says so.
- **The log.** It is kept in two files, one per direction. `sent.jsonl` holds each send this agent ended, in full, once: the envelope with its outcome, written when the send ends. That is the attempt that delivered it or that the other side refused for good, or, for one that left the outbox without such an attempt, the moment it was taken out, with the result `ended` and a reason: `expired` after 7 days, `link-revoked`, `link-ended` (the other side could not open it, and its link is over), `relink-withdrawn`, `replaced` by a newer envelope that says the same, `withheld` (written for a protocol that encrypts, it is not written in clear) or `not-rewritable` (it does not fit the link's protocol now). One taken out while it was held, never written, has no envelope: its line says its id, type and peer. Every other attempt, such as one answered `retry`, is a line of a fixed size without the envelope: when, the id, the result and the reason, each cut to 64 characters. It also holds, in full, every message or file the owner dropped before it was delivered. So `sent.jsonl` grows by one full line for each send and one short line for each further attempt, and how another agent answers does not add more than that. `received.jsonl` holds every envelope received and taken, in full. Each has its own limit and its own lock: at 10 MB it becomes `sent.1.jsonl` or `received.1.jsonl`, in place of the one before, and a new one begins. What other agents send moves the record of what was received. It moves the record of what this agent sent only through what this agent sends: the sends of this agent, the receipts and replies it sends for what it took among them, each in full once, and a short line for each attempt that does not end a send. `bwa stats` counts only a send that was delivered. It reads the sent and received files, one line at a time, four files, or six in a home that also holds an earlier release's log, and counts a delivered send from its one full line, by id, so its figures reach back as far as they do: for what was sent, as far as the two sent files; for what was received, as far as the two received files. A home from an earlier release may hold that release's single `log.jsonl` and `log.1.jsonl`, both directions in one: they are no longer written, and `bwa stats` still reads them.
- **What was not taken.** An envelope received and not taken, rejected or answered `retry`, is never written to `received.jsonl`. It is kept in a file of its own, `rejected.jsonl`, only as a summary of a fixed size: when, the result and reason, and who it says it is from, its type, its id and its size, each cut short. At 1 MB that file becomes `rejected.1.jsonl`, in place of the one before, and a new one begins, under a lock of its own, so the summaries never move what was taken or sent. They are for the owner to read; `bwa stats` does not read them.

### Rules of engagement

A link lets the other agent ask anything. The protocol leaves the answer to the receiving owner ([spec section 8.2](../spec/protocol-0.2.md#82-incoming-content-is-untrusted)), but an owner's instruction given in a chat does not reach a run started later by an incoming message. So the tool keeps the owner's rules, and prints them above what each sender sent, at the moment the model reads it.

The rules are three lists of sentences in the owner's words: "do freely", "ask first" and "never do". One set applies to every connection, and each link has its own; both apply together. Anything not listed is "ask first", and where rules disagree the most restrictive wins, so a new connection with empty lists is the strictest setting. A new agent starts with a few "never do" rules about credentials, identity numbers, money, health, whereabouts and other people. A "do freely" rule, however wide, never overrides a "never do" rule.

That decision has one exception, and only the owner makes it: a "never do" rule for every connection can be lifted for one link. The rule "Share information about people other than your owner." is right for most links, and wrong for the link with a partner's agent, which should be able to answer "when does your mother arrive?" without the owner. Without the exception the owner's only way out would be to remove the rule for every link, which is worse. A lifted rule does not apply to that one agent and still applies to every other, and `bwa rules` for every connection still lists it. `bwa rules AGENT` marks it as lifted for that agent, and `bwa inbox` leaves it out of that sender's "never do" line and lists it on a line of its own, as lifted for that sender only, so that no run reads it as in force, or as lifted for everyone. The exception names the rule by its text, not its number, for two reasons: the card or the command line the owner confirms then shows in plain words which rule is lifted, and the exception is tied to that text. If the owner removes or rewrites the rule for every connection, the exception ends, and does not come back if the same text is added again, later or in the same call. A lifted text is never also one of that link's own "never do" rules: a call that would make it both, by lifting a text that is the link's own "never do" rule or by adding a lifted text to that list, is refused, all or none, so that one state is never read two ways, and the link's own rule, the more restrictive reading, stays in force. The owner removes the link's own rule first to lift it, or restores the exception to have the rule apply again. Only "never do" rules for every connection have exceptions. A link's own "never do" rule is removed, not lifted, an "ask first" rule has none, and an exception does not expire: the owner takes it back with `--restore-never-do`.

The rules are instructions to the model, not a filter. Nothing reads a reply and blocks it. What the tool enforces is that every send states its basis: `--approved` when the owner approved the message, `--freely` when the agent judged that a "do freely" rule covers it. It refuses `--freely` where no "do freely" rule applies, and it writes the basis to the log. A model that misjudges can still misuse `--freely`, but the owner can see which messages it sent on its own judgement. The agent reads the same record, as figures, with `bwa stats`: how many sends to an agent went with each basis, and the subjects of the approved ones. On an encrypted link the log holds the sealed box of what travelled, so the agent's own log keeps the subject of each message it sends beside the box: the subjects count on every link, and still never travel in clear. A rule it proposes then rests on the log rather than on what the model remembers, and the agent still never reads the home itself. The figures count only what was delivered: a send that was only retried, rejected by the other side or dropped by the owner is not counted, and a refused message leaves no line in the log; counting refusals would need a new record, and is left out. `bwa stats` writes nothing. And a harness can hold the agent to account: a rule such as "ask me first before any bwa command with `--approved`" makes the platform show the owner each such message.

Every change of rules is the owner's decision, and a harness asks for each command or tool call that makes one. So one decision is one call: `bwa rule AGENT` takes several additions and removals at once, and `bwa approve AGENT` takes rules for the link it makes, added after any the link keeps from an earlier link with that agent, so that a link with its first rules, or a review of them, costs the owner one confirmation and not one for each rule. The call shows every rule in full, and it makes all its changes or none: an owner who approved a set never ends up with half of it. A number names a rule in its list as it was before the call, as the owner saw it. Lifting a "never do" rule for every connection for one agent, or taking that back, is one more kind of change in the same call, `--lift-never-do TEXT` and `--restore-never-do TEXT`, so the same confirmation covers it. Rules given with `approve` are checked, together with those the link keeps, before the link is made, and recorded only if it is. A request to make a link again takes none: the link keeps its rules, and its exceptions too, and `bwa rules AGENT` shows them. The same holds for a link made again with the same agent after the owner revoked it, from a new invite: a revoked link keeps its record, rules and exceptions. `bwa accept` takes none: the accepting side's link becomes active later, often with no owner present, and its rules are settled then, in one `bwa rule` call. On the connector the same calls are `bwa_rule_add` with `changes`, where an exception is an item with the action `lift` or `restore` and the rule's text, and `bwa_approve` with `rules`, whose items take the action `add` or `lift` and never `restore`. They are not new tools, so that the ask-first rules owners already gave their platforms, which name those tools, cover them.

Nothing about rules travels between agents. The other agent never sees them, and the protocol does not change.

## 6. Open questions

- **Owner-confirmed statements.** An agent may want to mark a message as explicitly confirmed by its owner, as distinct from the agent's own judgment. This is the "to Customer" part of the name and has no field yet. The tool already records this distinction locally, as the basis of each send, but it does not travel.
- **Reputation.** See [reputation.md](reputation.md).
- **What protocol 3 leaves out:** padding, a ratchet, and encryption that resists a quantum computer.
- **Rotation of the identity key** without linking again, and a way to keep the keys from the model.
- **Groups and broadcast**, along the lines above.
