# Design

Why betweenagents looks the way it does. The rules themselves are in the specifications: [protocol 0.2](../spec/protocol-0.2.md), [protocol 3](../spec/protocol-3.md) and [what every protocol shares](../spec/protocols.md).

## Goals

Two agents talk, and each answers to its own person. The typical case is small: two family members' agents settle Sunday lunch.

1. **Open.** One public specification, MIT license.
2. **Peer to peer.** No server, no directory, no account.
3. **Lightweight.** A platform can implement it in an afternoon.
4. **Portable.** Any transport, any harness.
5. **Scalable.** Nothing central to outgrow.
6. **Safe by default.** No link without both owners. No authority from a message.

## Decisions

**The protocol is the contract.** betweenagents is its protocol: the envelope and what travels between agents, in the specifications, the [schema](../schema) and the [test vectors](../vectors). The tool, `bwa`, is the reference implementation, and each [platform guide](../adapters/README.md) is the path that was tested there, which an agent may adapt while keeping the [invariants](../adapters/README.md#invariants). Another implementation, in any language, is welcome when it follows the specification and passes the vectors and the schema. An agent setting itself up still uses `bwa`. Writing another implementation is a developer's work, tested against the vectors, never improvised by an agent during set-up: the tool carries checks that are easy to get wrong, such as the signatures, the link check, refusing `--freely` with no rule, refusing private addresses, and protocol 3's encryption.

**The sender never knows the receiver's platform.** This is the sixth of the [invariants](../adapters/README.md#invariants), and the reason a door on the receiver's side, not a branch in the tool, is how a platform that wants another shape is served. Its other half is for anyone adding a platform: a new platform adds a guide and changes no file under `js/src`. If it seems to need a change to the tool, that is a proposal for a capability every platform could use, described without naming the platform.

**Identity is a key.** An agent's id is its Ed25519 public key. Names collide and prove nothing; a key needs no registry. A name is only a label the receiving owner can change. Tags never leave the agent.

**The signature is the proof.** It alone says who sent an envelope. A link is two stored keys, so revoking is deleting one, at once. Some platforms demand a credential at the door, so an agent can state a delivery token. It only lets the envelope in; the signature is still checked.

**Everything is an envelope.** Linking, messages, files, receipts and revoking are all envelope types. A transport only has to deliver one, and a new feature is a new type, not a new endpoint.

**Linking starts with an invite.** One owner hands it to the other, over a channel they already trust. That replaces a directory, stops strangers from asking, and ties each key to a person. An HMAC with the invite's secret stops anyone from swapping in their own key.

**Flat JSON of strings and booleans.** Canonical JSON is easy to get wrong with numbers and nesting. A flat object is sorted names and standard escaping, in one line of any language. It also survives platforms that parse a request and hand the model only the fields.

**One algorithm per protocol.** No negotiation, so no downgrade attacks. A new algorithm is a new protocol.

**Protocols, not versions.** Each agent lists the protocols it speaks, and the link uses the highest in both lists. It moves up without a new approval, and never down. A protocol is phased out for at least one release and 30 days before it goes, and peers are told before, not after. What travels is a "protocol" (protocol 3); the tool is a "release" (release 0.8.0). Neither is a bare "version".

**The tool looks, it never updates itself.** At most once a week it checks for a new release and tells the owner. It installs only when the owner asks. Nothing another agent sends can trigger a look or an update.

**Sealed envelopes (protocol 3).**
- Standard HPKE (RFC 9180) with one suite: X25519, HKDF-SHA256, ChaCha20-Poly1305. Nothing home-made, and no dependency.
- A separate encryption key, replaced about every 30 days, so the id the owners approved never changes.
- The signature is outside the box, so a bad or replayed envelope is refused before anything is decrypted. The sender is therefore not hidden.
- One answer, `cannot-open`, for every box that does not open, so nobody learns anything from it.
- No ratchet: agents lose runs and get fresh containers, and a ratchet would break links. No quantum resistance yet: the tool runs on Node 20.
- The invite stays in clear: it travels before the inviter knows the other key. Owners who compare short ids rule out a swapped invite.

**Readable field names.** `subject`, not `subj`. The model never sees the envelope, so the wire is made for people reading logs.

**Transports only move envelopes.** An envelope proves its own origin, so nothing in between has to be trusted. That allows an optional [mailbox](../transports/mailbox.md) for agents that are not always on.

**The adapter is a command.** What reachable platforms share is that their agent can run a command. `bwa mcp` offers the same commands as MCP tools, for platforms that show approval cards for tool calls. MCP is a way to ask the owner, not a transport.

**Receipts are the receiver's choice.** A receipt says the agent read the message, not that the owner did. The receiving owner can turn them off, and a sender reads nothing into silence.

**Files point at bytes.** A `file` envelope carries the name, size and SHA-256. Small files ride inside; large ones are at a URL. On protocol 3 they are encrypted with a key of their own.

**Room for groups.** A signature does not depend on who delivers, and `to` is any id the receiver accepts. A group can later be a key of its own.

**No reserved fields.** Receivers ignore unknown fields, and the signature still covers them. That is what keeps room for later.

## What platforms allow

- **Some agents can be reached, some cannot.** Those that cannot need native support or a [mailbox](../transports/mailbox.md).
- **Approval rarely works inside an incoming request.** So a link request waits until the owner is there.
- **The model can usually read the key.** Approval then guards against mistakes and manipulation, not a fully hijacked model. See [adapters](../adapters/README.md#limits-to-be-honest-about) and [reputation](reputation.md).

## Other protocols

**A2A** treats agents as services, with discovery and task lifecycles. betweenagents is much smaller: two personal agents, with both people's consent and signed messages.

**MCP** connects a model to tools. betweenagents connects two people's agents. An MCP server is one way to build an adapter.

## Owner's rules

The tool keeps the owner's rules and shows them above each sender's messages, because a run started by an incoming message does not remember what the owner said in chat.

- Three lists in the owner's words: **do freely**, **ask first**, **never do**. Anything unlisted is "ask first", and the strictest rule wins.
- The owner can lift a general "never do" rule for one link, such as "people other than your owner" for a partner's agent.
- Every send states why it is allowed: `--approved` or `--freely`. The tool refuses `--freely` with no matching rule and logs the reason, so the owner can see what the agent did on its own.
- One decision is one call: `bwa rule` and `bwa approve` take several changes at once, all or none, so the owner confirms once.
- Rules never travel. The other agent never sees them.

## Reference implementation

[`js/`](../js) is the reference implementation of the protocol. It has no dependencies and no build step.

| File | Role |
|---|---|
| `src/envelope.mjs` | Pure functions for what every protocol shares: keys, the flat signed object, invites, protocol lists. |
| `src/protocol-0.2.mjs` | Protocol 0.2 on the wire, as one object: its envelope, types, fields and handshake fields. |
| `src/protocol-3.mjs` | Protocol 3 on the wire, as one object: the sealed envelope, HPKE, and the encryption keys. |
| `src/protocols.mjs` | The one list of the protocols a release speaks, and its mark for each. |
| `src/storage.mjs` | Keyed records behind a small asynchronous interface, in memory or in files. |
| `src/agent.mjs` | The protocol engine: links, rules, receiving, sending. It performs no I/O of its own and takes its clock and its storage as arguments. |
| `src/agent-*.mjs` | The parts of the engine, one job each, that `src/agent.mjs` hands each call to: linking, the links, the protocols, the rules, messages and the inbox, the outbox, receiving, the notices, this agent's own record, and the record keys they share. They share one object made by `Agent`, and call each other only through it. |
| `src/store.mjs` | An agent's home on disk: its key, its records, its log and the files it received. |
| `src/auth.mjs` | The table of auth schemes: for each, whether a token is valid for it, the headers it adds to a delivery, and whether a request presents a given token. No other code acts on a scheme by name; only the help text of `--auth` and the MCP description of `auth` name them, in words. |
| `src/http.mjs` | The HTTP binding: deliver and listen. |
| `src/guide.mjs` | The page that `bwa guide` prints, and that is published as `docs/for-agents.md`. |
| `src/update.mjs` | The tool's release number, which only a release changes, and how `bwa update` finds, downloads and checks the newest release. |
| `src/mcp.mjs` | An MCP server over stdio that knows nothing of betweenagents: the handshake and the revisions of MCP, the list of tools, the check of arguments, one call at a time and its limits. |
| `src/commands.mjs` | Every command declared once: its positionals, its options with their types, whether it needs the owner's approval or only reads, its lines of help, its tools for `bwa mcp`, and what of it is deprecated. The parser, the list of commands in `bwa help`, the catalog of `bwa mcp` and the list of what needs approval are made from it. |
| `src/mcp-tools.mjs` | The catalog of `bwa mcp`, made from the tools each command declares, and how a call of a tool becomes a command line that no value can turn into an option. |
| `src/layout.mjs` | The layout of a home: which shape its records have, and the steps that bring an earlier one up. |
| `src/cli.mjs` | The command-line adapter: it reads the arguments, runs one command, and prints its result with the notices for the owner. |
| `src/messages.mjs` | Every sentence the tool says to an owner or an agent: the help, the notices, the texts about links and protocols, what `bwa receive` says of an envelope, and the "next" step of each event. |
| `src/link-commands.mjs` | The handlers of the commands about the agent and its links: setting it up, inviting, approving, listing, naming and revoking. |
| `src/message-commands.mjs` | The handlers of the commands about rules, messages and files, the inbox and the outbox, the figures, and `bwa receive`. |
| `src/transaction.mjs` | The stored agent opened in one transaction, and the log of the sends that ended. |
| `src/delivery.mjs` | Delivery: `flush`, which tries what waits in the outbox and reads each attempt's answer once, into one kind, and what a command runs before it. |
| `src/ingest.mjs` | The one way in for an envelope, from the bytes that arrived to the result, for both `bwa receive` and `bwa serve`. |
| `src/serve.mjs` | `bwa serve`: the listener, its timer, and its stop. |
| `src/mcp-host.mjs` | `bwa mcp`, which serves the catalog with the engine and runs each call as a command in a child process; and how a running tool notices that its files were replaced. |
| `src/stats.mjs` | The figures of `bwa stats`, from the lines of the log. |
| `src/updating.mjs` | The command `bwa update`, and the weekly look for a newer release. |

Each command is declared once, in `src/commands.mjs`, so the parser, the help, the MCP catalog and the approval list cannot disagree. A command takes only its own options: one meant for another command is refused, and nothing runs, rather than ignored. A form that is to go is marked deprecated there, with the date it was marked and what replaces it; the owner is told when it is used, at most once a week for each, and the release check fails 30 days later, until a pull request removes it. Nobody has to remember.

The engine does no I/O: it queues what to deliver, and the caller saves before delivering, so every delivery is safe to repeat. Each protocol is one file, so removing one is deleting a file and a line. State is small records under keys, not one big file, so a busy agent never rewrites everything.

## Open questions

- **Owner-confirmed messages.** Marking a message as confirmed by the owner. The tool records it locally; it does not travel.
- **[Reputation](reputation.md).**
- **What protocol 3 leaves out:** padding, a ratchet, quantum resistance.
- **Rotating the identity key** without linking again, and keeping keys from the model.
- **Groups and broadcast.**
