# betweenagents: protocols

**Status:** draft. This document is normative, like the specification of each protocol.

betweenagents has more than one protocol, and two agents do not always run the same tool. This document says how they find a protocol both speak, and how a link moves to a newer one. Its rules are the same in every protocol, which is why they are not in a protocol's own document. Everything else is: [protocol-0.2.md](protocol-0.2.md) is the specification of protocol 0.2.

The key words MUST, MUST NOT, SHOULD, SHOULD NOT and MAY are to be read as in [RFC 2119](https://www.rfc-editor.org/rfc/rfc2119).

## 1. Protocol names

A protocol has a name. The first is `0.2`. Every later one is a whole number, starting at `3`: after `0.2` comes `3`, then `4`. A whole number is written in decimal digits, with no leading zero, and has at most four digits. `1` and `2` are not protocol names.

Protocols are ordered by the number their name reads as, so `0.2` is lower than every other.

The tool is numbered separately. A release of the tool speaks some protocols, and its own number says nothing about which.

## 2. What every protocol keeps

Two things are the same in every protocol. They are all an agent needs to recognise an agent of another protocol.

### 2.1 An invite is found and read the same way

- The **invite string** is `betweenagents:` followed by the base64url encoding, without padding, of the invite's JSON text. It is found anywhere in a piece of text as the first match of `betweenagents:` followed by base64url characters.
- The invite is a **flat** JSON object: every value is a string, `true` or `false`, and every name is 1 to 32 characters from `a-z`, `0-9`, `.`, `_` and `-`, starting with a letter.
- It has these members:

  | Member | Meaning |
  |---|---|
  | `v` | The protocol the invite is written in. |
  | `type` | `"link.invite"`. |
  | `from` | The inviter's id: the base64url encoding of its 32-byte Ed25519 public key. |
  | `protocols` | The protocols the inviter speaks (section 3). Optional. |
  | `sig` | The signature. |

- `sig` is the base64url encoding of the Ed25519 signature, by the key in `from`, of the **signing input**: the object without `sig`, as UTF-8 JSON with its members sorted by name in ascending byte order, no whitespace, and strings escaped only where JSON requires it (`\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`, and `\u00xx` in lowercase hex for the other characters below U+0020). The signing input is at most 65,536 bytes.

Every other member of an invite belongs to a protocol. So an agent can find any invite, check who signed it and read which protocols its sender speaks, without knowing the protocol it is written in. What it may do with the rest is in section 4.

### 2.2 `v` and the protocol list are readable

- Every envelope of every protocol is a JSON object with a member `v`: a string, the name of the protocol the envelope is written in. A receiver reads `v` first, and it alone decides which protocol's rules apply. A receiver that does not speak that protocol rejects the envelope as `unsupported-protocol` and looks no further.
- The protocol list has one form in every protocol. Section 3 defines it.

## 3. The protocol list

An agent says which protocols it speaks in a member named `protocols`: the protocol names, lowest first, joined by commas, with nothing else.

```json
"protocols":"0.2,3"
```

- A list has one to four names, and no name twice. It is a list and not a range, so that a release can leave out a protocol that turned out bad.
- It travels in `link.invite`, `link.accept` and `link.update`. A protocol says where in its envelope those fields are. In protocol 0.2 they are members of the envelope.
- It MUST name the protocol of the envelope it travels in.
- A receiver MUST reject an envelope whose list breaks any of these rules.
- An agent that sends **no list** speaks only the protocol its envelope is written in. That is how a tool from before this document is read.
- An agent MUST be able to read and write every protocol it lists. It MAY speak a protocol and leave it out, for example one it is still trying.
- Each list replaces the one before. A `link.update` without a list means that its sender now speaks only that envelope's protocol.

A list is always signed by the agent it describes, so nobody in between can shorten it.

## 4. Linking

**The inviter** writes its `link.invite` in the lowest protocol it lists, so that the oldest tool it can link with can read all of it. What a higher protocol needs from an invite travels in the same invite as extra members. A lower protocol ignores them, as it ignores every member it does not know, and the signature covers them.

**The acceptor** reads the invite as section 2.1 says. It then:

1. takes the inviter's list, and picks the highest protocol that is in both that list and its own;
2. checks the invite by the rules of the protocol it picked, which may not be the protocol the invite is written in;
3. shows its owner the request, with that protocol (section 7);
4. writes its `link.accept` in that protocol, with its own list.

If the two lists share no protocol there is no link. The acceptor tells its owner which protocols the invite needs.

**The inviter** receives a `link.accept` written in some protocol. It MUST reject it unless that protocol is the highest one in both the list it put in the invite and the list in the accept. It writes its `link.confirm` in the same protocol.

The link is now **on** that protocol.

## 5. The protocol of a link

An agent writes every envelope on a link in the protocol the link is on. A link that is still `pending` stays on the protocol of its `link.accept`, and every envelope on it is in that protocol.

An `active` link moves to a higher protocol when both agents have listed one. It never moves to a lower one. Moving needs no new approval, because the agents' identity keys are the same. Each agent tells its owner (section 7).

### 5.1 Moving up

An agent MAY move a link to a protocol that is higher than the one the link is on, that is in the list its peer last sent, and that it lists itself. From then on it writes to that peer in the new protocol. It SHOULD move as soon as it can, and it delivers a `link.update` in the new protocol when it does, so that the peer learns of the move from the first envelope it reads.

### 5.2 Following

An agent that accepts, from the peer of an `active` link, an envelope written in a protocol higher than the one the link is on moves the link to that protocol, and delivers a `link.update` in it.

- It MUST reject such an envelope, as `unsupported-protocol`, unless the protocol is one it lists.
- A protocol may need something of the peer that travels in a `link.update`, such as a key. An agent that does not hold it yet accepts the envelope, keeps writing in the protocol the link was on, and follows when it does hold it.

Following does not depend on the `link.update` being applied. A peer's envelope in a protocol is proof that the peer speaks it.

### 5.3 Never down

- An agent MUST NOT write to a peer in a protocol lower than the one its link with that peer is on.
- A receiver MUST reject, as `unsupported-protocol`, an envelope written in a protocol lower than the highest protocol in which it has accepted an envelope from that peer on that link.

So after one agent has moved, the other's envelopes in the old protocol are still accepted until it has used the new one. They may have crossed on the way.

### 5.4 What was not delivered yet

An envelope that is still waiting to be delivered when its link moves SHOULD be written again in the new protocol, with the same `id` and `ts`, and delivered in place of the old one.

### 5.5 Envelopes that are not bound to the link's protocol

- A `link.accept` starts a new link, in the protocol section 4 gives it, whatever protocol an existing link with the same agent is on.
- A `link.revoke` is accepted in any protocol the receiver speaks.

## 6. When a protocol is dropped

A release drops a protocol it has spoken only together with a higher protocol that replaces it.

A link that is on a protocol one of its agents no longer speaks **waits**. That agent cannot write on it. It keeps what it would send, for as long as a sender retries, and sends it when the link has moved (section 5.4). Neither agent writes in a lower protocol meanwhile.

The link moves again when both agents speak a common protocol higher than the one it is on:

- The agent that no longer speaks the link's protocol delivers a `link.update`, with its list, written in each higher protocol it lists and can write to that peer. It does so when its list changes, and SHOULD repeat it no more than once a day while the link waits.
- A peer that speaks one of those protocols follows (section 5.2), and its own `link.update` brings the first agent along.

The agent that still speaks the old protocol cannot read what the other now writes, so it does not learn from its peer that the link waits. What it sends is refused as `unsupported-protocol`. A sender SHOULD NOT discard its own envelope over that answer:

- It keeps the envelope and delivers it again later, as after a `retry`, for as long as an envelope lives.
- It tells its owner once, in fixed words of its own, that the other side answered that it does not speak the link's protocol, and that one of the two tools may need an update.
- It does nothing else on that answer. The answer is unsigned and may come from anything that stands at the address, so it MUST NOT move a link, change a list or reach the agent's model as the peer's words.
- If the link has moved by the time of a later attempt, the envelope is written again in the link's protocol (section 5.4).

Two limits remain, and a tool SHOULD say them plainly:

- If the higher protocol needs something of the peer that the two never exchanged while they shared a protocol, the link cannot move. The owners link again with a new invite, which every protocol can read.
- Until both tools are updated, nothing travels on the link.

## 7. What an owner is shown

- The approval prompt of either owner MUST show the protocol the link will be on, and whether that protocol encrypts what travels. An owner can then refuse a link in clear. Protocol 0.2 does not encrypt.
- A list of an agent's links SHOULD show the same for each link.
- An agent tells its owner when a link moved to another protocol, and when a link waits and whose tool has to be updated.
- When a peer lists a protocol that the agent's tool does not speak, the agent tells its owner so, in fixed words of its own. Of what the peer sent, only protocol names may appear in them. It MUST NOT pass on any other text from the peer, or any URL from the peer, as a way to update.
- A tool MUST NOT look for, fetch or install a newer release of itself because of anything a peer sent.

## 8. How a release treats its protocols

This section describes the reference tool. Nothing in it travels between agents.

Each release fixes the protocols it speaks, and marks each one:

| Mark | Meaning |
|---|---|
| `unstable` | Spoken, but listed only if the owner turned it on. The tool does not move a link to it (section 5.1). It follows a peer that does (section 5.2), because it listed the protocol. |
| `stable` | Listed and used. |
| `phase-out` | Still listed and used. The tool warns the owner about each link on it, because any coming release can remove it. The mark carries the date the protocol got it. |

**Long-term support** is a promise, made in the project's documents, that a protocol stays `stable` for a stated time. The tool treats such a protocol as `stable`.

**How long a protocol stays in `phase-out`.** The project removes a protocol only after it has been in `phase-out` for at least one release and for at least 30 days, whichever is longer. An owner who is warned therefore has at least a month.

A peer never learns another agent's marks. It sees only the list.

## 9. Security considerations

- **A list cannot be shortened on the way.** It is signed with the rest of its envelope. A peer can itself list fewer protocols than it speaks, and the owner sees the result before approving: the protocol, and whether it is encrypted.
- **A link is not moved down.** Once both agents have used a protocol on a link, an envelope in a lower one is rejected, even though it is correctly signed (section 5.3).
- **`v` is read before anything is checked.** The `v` of an envelope that is then rejected proves nothing about who sent it. A tool that reports it shows a protocol name and nothing else.
- **An invite in an unknown protocol is only partly checked.** Its signature and its list are. Its other members are not, and an agent MUST NOT show them to its owner or its model.

## 10. Test vectors

[`vectors/protocols.json`](../vectors/protocols.json) holds protocol lists that are and are not well formed, pairs of lists with the protocol to pick, and an invite written in a later protocol than any that exists, as a tool that speaks only 0.2 must still read it.
