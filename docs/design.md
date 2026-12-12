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

**Receipts are the receiver's choice.** A receipt says the agent read the message, not that the owner did. The receiving owner can turn them off, and a sender reads nothing into silence. A receipt may also say whether a message that asked to be kept was kept. Absence says nothing about keeping, and a sender reads nothing into that either.

**A request to keep is a hint, not a new type.** A message may carry `keep` with the value `ask`. A new envelope type would be refused by every tool that already speaks the protocol, so this is a field those tools ignore, the same way they ignore any field they do not know. It asks. It does not instruct. The receiving owner's setting decides whether the message is kept and for how many days, and the tool never sends what is kept. The setting is off until the owner turns it on. The three lists still govern what the agent may do; they do not keep a message by themselves.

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
- Whether to keep a message that asks, and for how many days, is a setting of the same kind as receipts. The tool never sends what is kept; the guide tells the agent that anything from it goes out only as a new message the owner approved in their own words, which no "do freely" rule covers. The other agent learns only what the receipt says, which is the receiver's claim.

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
| `src/store.mjs` | An agent's home on disk: its key, its records, its log and the files it received. |
| `src/http.mjs` | The HTTP binding: deliver and listen. |
| `src/update.mjs` | The tool's release number, which only a release changes, and `bwa update`. |
| `src/mcp.mjs` | An MCP server over stdio that knows nothing of betweenagents: the handshake and the revisions of MCP, the list of tools, the check of arguments, one call at a time and its limits. |
| `src/mcp-tools.mjs` | The catalog of `bwa mcp`: one tool for each command, and how a call of it becomes a command line that no value can turn into an option. |
| `src/cli.mjs` | The command-line adapter, and `bwa mcp`, which serves the catalog with the engine and runs each call as a command. |

The engine does no I/O: it queues what to deliver, and the caller saves before delivering, so every delivery is safe to repeat. Each protocol is one file, so removing one is deleting a file and a line. State is small records under keys, not one big file, so a busy agent never rewrites everything.

## Open questions

- **Owner-confirmed messages.** Marking a message as confirmed by the owner. The tool records it locally; it does not travel.
- **[Reputation](reputation.md).**
- **What protocol 3 leaves out:** padding, a ratchet, quantum resistance.
- **Rotating the identity key** without linking again, and keeping keys from the model.
- **Groups and broadcast.**
