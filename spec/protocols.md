# betweenagents: protocols

**Status:** draft. This document is normative, like the specification of each protocol.

betweenagents has more than one protocol, and two agents do not always run the same tool. This document says how they find a protocol both speak, and how a link moves to a newer one. Its rules are the same in every protocol, which is why they are not in a protocol's own document. Everything else is: [protocol-0.2.md](protocol-0.2.md) is the specification of protocol 0.2, and [protocol-3.md](protocol-3.md) that of protocol 3.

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
- `from`, and every other member that holds an agent's id in any protocol, is a **usable** Ed25519 public key. A receiver MUST reject an id whose 32 bytes, read as a little-endian number with the top bit cleared, are not below p = 2^255 - 19, and an id that encodes one of the eight points of small order, under any of its encodings: those whose y coordinate is 0, 1, p - 1, or one of the two y coordinates that the four points of order eight share. The test vectors hold them.
- A signature is checked as [RFC 8032](https://www.rfc-editor.org/rfc/rfc8032#section-5.1.7), section 5.1.7, says: a signature whose S is not below L, the order of the base point, is rejected, and so is one under a key that the rule above rejects.

Every other member of an invite belongs to a protocol. So an agent can find any invite, check who signed it and read which protocols its sender speaks, without knowing the protocol it is written in. What it may do with the rest is in section 4.

### 2.2 `v` and the protocol list are readable

- Every envelope of every protocol is a JSON object with a member `v`: a string, the name of the protocol the envelope is written in. A receiver reads `v` first, and it alone decides which protocol's rules apply. A receiver that does not speak that protocol rejects the envelope as `unsupported-protocol` and looks no further.
- The protocol list has one form in every protocol. Section 3 defines it.

## 3. The protocol list

An agent says which protocols it speaks in a member named `protocols`: the protocol names, lowest first, joined by commas, with nothing else.

```json
"protocols":"0.2,3"
```

- A list has one to 32 names, and no name twice. It is a list and not a range, so that a release can leave out a protocol that turned out bad. Releases 0.4.0 and 0.5.0 of the reference tool accept at most four, and no release lists more than four yet.
- It travels in `link.invite`, `link.accept` and `link.update`. A protocol says where in its envelope those fields are. In protocol 0.2 they are members of the envelope. In protocol 3 they are members of the invite, and of what is sealed inside every other envelope.
- It MUST name the protocol of the envelope it travels in. The one exception is a `link.relink`, whose list is the one for the new link (section 4.1).
- A receiver MUST reject an envelope whose list breaks any of these rules.
- An agent that sends **no list** speaks only the protocol its envelope is written in. A tool that does not know lists is read that way.
- An agent MUST be able to read and write every protocol it lists. It MAY speak a protocol and leave it out, for example one it is still trying.
- Each list replaces the one before. A `link.update` without a list means that its sender now speaks only that envelope's protocol.
- A list says what its sender speaks now. What it is about to speak instead travels beside the list, in `next` (section 6.1).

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

### 4.1 Making a link again

Two agents that have an `active` link can make it again, without a new invite carried by their owners. That is the one way to a lower protocol (section 5.3): after an owner went back from a policy that lists unstable protocols to one that does not (section 8), or when a protocol turns out to have a fault. Both owners approve, as for any link. The two agents already hold each other's address and identity key, so the request travels on the link itself, and the rest is the handshake of section 4.

**The request.** The agent whose owner asks delivers a `link.relink` to the address the link has. Its owner's asking is that owner's approval.

- It carries what an invite carries: `exp`, `name`, `address`, `secret` and, optionally, `owner`, `token`, `auth`, `availability` and the structured hours of each protocol's section 5.7 (`windows`, `timezone`, `opens`), the sender's list (section 3), and what a protocol of that list needs, such as an encryption key. Unlike an invite it has `to`, the peer's id, and no `purpose`. Each protocol's section 4 gives its members.
- Its list is the one for the new link: the protocols the sender lists now. It need not name the protocol the request is written in. A receiver checks only that it is a well-formed list.
- It is written in the protocol the link is on, sealed where that protocol seals, while the sender still writes that protocol and holds what it needs of the peer. So a request on an encrypted link shows nothing on the way, its address and delivery token included, even when the new link will be in clear.
- Otherwise it is written in the highest protocol that is in both the sender's own list and the list the peer last sent, and for which the sender holds what that protocol needs of the peer. When that protocol does not encrypt and the link's does, or may, the request would show the sender's address and delivery token to whatever carries it. A sender then sends it only after its owner agreed to that, in words that say so.
- `exp` is at most 7 days after its `ts`, as long as an envelope may be on its way, and no later than an invite of that sender may be valid ([protocol-3.md](protocol-3.md), section 5.1). A receiver rejects a request with a later `exp`.
- An agent sends no request when the new link would be on the protocol the link is on: it would change nothing that a `link.update` cannot.
- An agent has at most one request open to a peer. A new one replaces the one before, which it then answers no more.

**The receiver** accepts a `link.relink` only from the peer of an `active` link, and only with an `exp` within the limit above. Otherwise it rejects it. Then:

1. It answers `ok` and changes nothing when the request was created before the link as it is now: when its `ts` is earlier than that of the envelope that established the link, or than that of the last `link.update` it applied from that peer, as for a `link.revoke` (each protocol's section 5.5). It does the same when `exp` has passed, and when the request is not later than one of that peer that it holds already, or than an update that request took (step 4).
2. It rejects the request when it holds a link request of that peer that started from an invite and can still come to something: the two agents are linking again already. A request that ran out, or whose invite did, stands in the way of nothing.
3. It picks the protocol of the new link as an acceptor picks it (section 4): the highest in both its own list and the list of the request, whatever protocol the request is written in. It rejects the request when there is none, when that is the protocol the link is on, or when the request lacks what that protocol needs of the peer, such as its encryption key.
4. It keeps the request, in place of any earlier one of that peer, and changes nothing else. Its owner is shown the request (section 7). A `link.update` that the peer delivers on the link meanwhile, with another address, token or `auth` than the link had, also changes what the request holds, so that the answer goes where the peer is now. It does so only when it is later than the request and than every update the request took already, and the request then compares with it: one created before them, held back on its way, puts back nothing the request holds (each protocol's section 5.4). The same holds for a request that started from an invite.

**Both ask at once.** An agent that receives a request while its own request to the same peer is open compares the two agents' ids, as strings of ASCII characters. The request of the agent whose id sorts first stands. That agent answers the other's request `ok` and does nothing with it. The other withdraws its own request, keeps the peer's, and tells its owner. So one request is left, on both sides, and its receiver's owner decides.

**The answer.** When its owner approves, the agent delivers a `link.accept` exactly as it would for an invite (section 4): to the `address` in the request, with `re` set to the request's `id` and a `proof` made with its `secret`, in the protocol it picked. From then on it also accepts, from that peer, envelopes written in that protocol: the peer may write on the new link before the `link.confirm` reaches this agent. Such an envelope is not the peer moving the old link (section 5.2): the `link.confirm` makes the new one. The same holds for an agent that accepted a new invite of the peer of an active link. When its owner refuses, it sends nothing. A `link.revoke` would end the link that carries on. The request runs out at `exp`.

**The confirm.** The agent that asked accepts a `link.accept` that names its request only from the peer it asked, only while their link is `active`, and only after the checks of section 4. If the accept is written in the protocol that agent's owner was shown when asking, it delivers the `link.confirm` at once: that owner approved by asking. Otherwise it asks its owner first, as for any link request. The other protocol may not encrypt what the owner was told it would.

A confirm can be lost on the way, and the two agents are then on two links: the one that asked on the new link, the other on the old one. So while the peer still writes on the old link (**crossing**, below), the agent that asked delivers the `link.confirm` again, with a new `id` and the same `re`: an hour after the last at the soonest, then twice as long each time, and never more than a day apart. A week on, it tells its owner that the two agents are on different links, and that the owners link again.

**When a request runs out.** An agent tells its owner, once, when a request of its own ran out unanswered, and when a request it answered was never confirmed: at `exp`, and at 7 days after `exp`, as long as a confirm may be on its way. The link stays as it was. Neither owner is left waiting for something that will not come, also when, of two requests made at once, the one that stands was lost.

**The new link** takes the place of the old one when each agent makes it `active`: the agent that asked when it delivers the `link.confirm`, the other when it accepts it. Until then the old link carries on as it was, and either agent may still revoke it. A revoke also ends the request: an accept or a confirm of it is then rejected. The same holds for a new invite accepted from the peer of an active link: a revoke ends every request open between the two agents, whatever made it, and a `link.confirm` of a request made in place of a link that is no longer `active` is rejected with `no-link`. A link is known by the peer's id, so there are never two.

- **New:** the protocol, the address, token and `auth` each agent gave the other, what each protocol keeps of the peer, such as its encryption key, the peer's list, and the envelope the link is established by: the `link.accept` for the agent that asked, and the `link.confirm` for the other. A `message`, `file` or `receipt` of the peer still counts from the first link of the unbroken chain the new one ends, in which each later link took the place of an `active` one, as each protocol's section 7.2 says: no link of that chain ended before the next began, so what the peer wrote on any of them is delivered, with its own `ts`, though it is older than that envelope. An envelope of the old link created before that one ends nothing and moves nothing: a `link.revoke` of the old link that is still on its way, held back while the two agents made the link again, is answered `ok` and not applied (each protocol's section 5.5), and a `link.update` from before it is ignored (each protocol's section 5.4), as is one that is not later than the newest envelope whose values the new link starts with.
- **Crossing:** until the peer has written in the new link's protocol, an envelope of it in the old link's protocol is still accepted, and is not counted as its use of a protocol (sections 5.2 and 5.3). It was written on the old link before the handshake reached the peer. This lasts for envelopes created within 7 days of the new link, and ends when the link moves. The same holds when a link is made again with a new invite. While an agent takes envelopes in clear on a link whose protocol encrypts, in either direction of the handshake, its list of links does not show that link as encrypted (section 7).
- **Never in clear:** what an agent wrote for a protocol that encrypts, or kept to write on a link that may be on one, is never written again or delivered in a protocol that does not: a message, a file, a receipt or a `link.update`. When the new link is in clear, such an item is dropped. The agent tells its owner of each message, file or receipt dropped, in fixed words: that it was not sent, and can be sent again without encryption if they still want it sent. It says nothing of a dropped `link.update`. That holds when a link is made again with a new invite too.
- **Kept:** what each agent keeps for its own owner, which never travels: the owner's name for the peer, the owner's rules for it, the owner's tags for the link, the log and the record of what was sent.
- **Written again:** what waits to be delivered to that peer is written for the new link, with the same `id` and `ts` (section 5.4), to the address the peer gave for it. A `link.update` created before the agent's own envelope of the handshake is dropped instead: that envelope said all of it, later. One created since is written again with the rest, unless the new link is in clear and it was written for a protocol that encrypts: it is then dropped (**Never in clear**).
- **Told again:** an agent whose owner gave the peer a new address, token or `auth` on the old link after the agent's own envelope of the handshake tells it again on the new link, in a `link.update`. The new link starts from the handshake, and the peer may have read the update before it. An update that only repeats them changes nothing of what the handshake gave. Once the new link is `active`, the agent also writes such a `link.update` when its availability, or what it lists of its protocols, differs from what the handshake gave. It writes one too when it still owes the peer an update: when the owner's new address, token or `auth` is told again as above, when an update could not be written for want of a protocol the peer reads, or when the link moved to another protocol, which the peer follows on seeing an envelope in it. When nothing differs and nothing is owed, none is written: the handshake said it all.
- **Revoked:** a revoke takes out of the outbox everything that waits for that peer: messages, files, receipts, updates, and every envelope of a handshake, an accept not yet delivered among them. The owner is not told of these. Then the outbox holds, for that peer, only the `link.revoke` envelopes the revoke writes, one in each protocol it is written in. Nothing written for the old link goes out on a later one.

**An agent whose tool does not know the type** rejects the request as it rejects every envelope of a type it does not know: `bad-envelope` for an envelope in clear, and `cannot-open` for a sealed one. The answer is unsigned, so on either of these two the sender does nothing but tell its owner, once for each request, in fixed words of its own: that the other agent's tool may have to be updated first, and that an ordinary invite does the same. A sealed request that the peer cannot open is answered the same way, when the peer has replaced its key and the sender has not heard of it yet. So the words say that too. A request the sender withdrew, when a newer one took its place, is not delivered any more, and an answer to it says nothing about the newer one.

## 5. The protocol of a link

An agent writes every envelope on a link in the protocol the link is on. A link that is still `pending` stays on the protocol of its `link.accept`, and every envelope on it is in that protocol.

An `active` link moves to a higher protocol when both agents have listed one. It never moves to a lower one: only making the link again (section 4.1) puts it on a lower protocol. Moving needs no new approval, because the agents' identity keys are the same. Each agent tells its owner (section 7).

### 5.1 Moving up

An agent MAY move a link to a protocol that is higher than the one the link is on, that is in the list its peer last sent, and that it lists itself. From then on it writes to that peer in the new protocol. It SHOULD move as soon as it can, and it delivers a `link.update` in the new protocol when it does, so that the peer learns of the move from the first envelope it reads.

### 5.2 Following

An agent that accepts, from the peer of an `active` link, an envelope written in a protocol higher than the one the link is on moves the link to that protocol, and delivers a `link.update` in it.

- It MUST reject such an envelope, as `unsupported-protocol`, unless it speaks the protocol and lists it, or has listed it to that peer on that link before. An offer made is kept: the peer may have moved on a list it was given before the agent sent a shorter one, and the link never moves down. A protocol the agent never listed to that peer is rejected.
- A protocol may need something of the peer that travels in a `link.update`, such as a key. An agent that does not hold it yet accepts the envelope, keeps writing in the protocol the link was on, and follows when it does hold it. Protocol 3 needs the peer's encryption key ([protocol-3.md](protocol-3.md), section 9).

Following does not depend on the `link.update` being applied. A peer's envelope in a protocol is proof that the peer speaks it, when it is newer than the link: an agent MUST NOT follow, or count as the highest protocol the peer has used (section 5.3), an envelope whose `ts` is earlier than that of the envelope that established the link, or earlier than that of the last `link.update` it applied from that peer. An envelope from before, held back on its way, would otherwise move a link to a protocol the peer has left. A protocol may let an agent count an envelope that the peer signed and that the agent could not read, here and in section 6.1: [protocol-3.md](protocol-3.md), section 2.3, does.

### 5.3 Never down

- An agent MUST NOT write to a peer in a protocol lower than the one its link with that peer is on.
- A receiver MUST reject, as `unsupported-protocol`, an envelope written in a protocol lower than the highest protocol in which it has accepted an envelope from that peer on that link.

So after one agent has moved, the other's envelopes in the old protocol are still accepted until it has used the new one. They may have crossed on the way. Meanwhile the agent that moved does not show the link as encrypted when the old protocol is in clear (section 7).

### 5.4 What was not delivered yet

An envelope that is still waiting to be delivered when its link moves SHOULD be written again in the new protocol, with the same `id` and `ts`, and delivered in place of the old one.

### 5.5 Envelopes that are not bound to the link's protocol

- A `link.accept` starts a new link, in the protocol section 4 gives it, whatever protocol an existing link with the same agent is on.
- A `link.relink` asks for a new link (section 4.1). It is accepted in any protocol the receiver speaks, and is not counted as the peer's use of a protocol: an agent does not follow it (section 5.2), and does not count it as the highest protocol the peer has used (section 5.3).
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

### 6.1 Saying so before

The agent that still speaks the old protocol cannot be told afterwards. So an agent that is about to stop speaking the protocol of a link SHOULD say so before, while the two can still talk. It delivers a `link.update`, written in the protocol the link is on, that carries a member named `next` beside its list: the protocols it will speak once the change is made.

```json
"protocols":"0.2","next":"3"
```

- `next` has the form of a protocol list (section 3): one to 32 names, lowest first, joined by commas, no name twice, and nothing else. Two rules of a list do not bind it. It need not name the protocol of the envelope it travels in: leaving that protocol out is how an agent says that it is about to stop speaking it. And it MAY name a protocol its sender does not speak yet.
- It travels only in `link.update`. A protocol says where in its envelope the member is. In protocol 0.2 it is a member of the envelope, and in protocol 3 a member of what is sealed inside it. A receiver MUST reject a `link.update` whose `next` does not have that form.
- `protocols` in the same envelope keeps its meaning and its rules: it is what the sender speaks now, and it names the envelope's protocol. So a tool that does not know `next` ignores it, as it ignores every member it does not know, and reads an ordinary update.
- `next` says nothing about what its sender speaks now. A receiver MUST NOT move a link to a protocol because `next` names it. Section 5.1 counts only `protocols`.
- Like a list, each `next` replaces the one before. A `link.update` without `next` says that its sender is about to leave nothing.

**The receiver.** An agent applies a `link.update` only when it is newer than the last one it applied, and the same holds for its `next`. When `next` does not name the protocol an `active` link with that peer is on:

- The link **waits** from then on. The agent keeps what it would send on it, as section 6 says of a waiting link, together with what it had written and not delivered yet. It SHOULD NOT deliver on that link only to be refused.
- It tells its owner, as section 7 says.
- It moves nothing. The link moves when the peer, once updated, writes in a higher protocol that both speak (sections 5.2 and 6).

The link carries on, and what was kept is sent, as soon as the agent accepts from that peer either of these, created later than the notice:

- an envelope written in a protocol that `next` did not name. The peer's tool is the old one after all;
- a `link.update` with no `next`, or with a `next` that names the link's protocol.

On a `pending` link `next` has no effect.

**The sender.** An agent that sent such a notice and still speaks the protocol afterwards SHOULD deliver a `link.update` without `next`, so that its peer does not keep waiting.

The notice is a courtesy, not a guarantee. It may arrive after its sender changed tools, or not at all. The rest of section 6 then holds as before: what the peer sends is refused, and kept.

## 7. What an owner is shown

- The approval prompt of either owner MUST show the protocol the link will be on, and whether that protocol encrypts what travels. An owner can then refuse a link in clear. Protocol 0.2 does not encrypt. Protocol 3 does.
- A list of an agent's links SHOULD show the same for each link. It shows a link as encrypted only while the agent takes nothing in clear on it. An agent that moved a link to a protocol that encrypts (section 5.1) still accepts the peer's envelopes in the protocol the peer used before, until the peer has written in the new one (section 5.3). Until then the list shows the link as not encrypted, and says that it is encrypted once the peer writes in the link's protocol and that what the peer sends meanwhile arrives in clear. The same holds while a link is made again (section 4.1, **crossing**).
- The approval prompt for a request to make a link again (section 4.1) MUST show the link as it is and as it would be: the protocol, and whether it is encrypted, today and after. When the link is encrypted today and would not be, it MUST say plainly that encryption goes. When the tool no longer knows whether the link's protocol encrypts, it says that encryption may go. An agent keeps, with each link, whether its protocol encrypts, so that it knows this after it stopped speaking that protocol. An agent never makes a link again by itself, and never on a peer's word alone: each owner approves, the one who asks by asking.
- An agent tells its owner when a link moved to another protocol, and when a link waits and whose tool has to be updated.
- When a peer lists a protocol that the agent's tool does not speak, the agent tells its owner so, in fixed words of its own. Of what the peer sent, only protocol names may appear in them. It MUST NOT pass on any other text from the peer, or any URL from the peer, as a way to update.
- When a peer says that it is about to stop speaking the protocol of a link (section 6.1), the agent tells its owner, in fixed words of its own, that the link waits and which protocols the peer will speak. The same limit holds: of what the peer sent, only protocol names.
- Before a tool is replaced by a release that no longer speaks the protocol of an `active` link, its owner SHOULD be shown which links will wait, and the tool goes on only on the owner's word. The owner can always go on.
- A tool MUST NOT look for, fetch or install a newer release of itself because of anything a peer sent.

## 8. How a release treats its protocols

This section describes the reference tool. Nothing in it travels between agents.

Each release fixes the protocols it speaks, and marks each one:

| Mark | Meaning |
|---|---|
| `unstable` | Spoken, but listed only under the policy `unstable`. Once listed, it is used like any other. |
| `stable` | Listed and used under either policy. |
| `phase-out` | Still listed and used. The tool warns the owner about each link on it, because any coming release can remove it. The mark carries the date the protocol got it. |

**Long-term support** is a promise, made in the project's documents, that a protocol stays `stable` for a stated time. The tool treats such a protocol as `stable`.

**How long a protocol stays in `phase-out`.** The project removes a protocol only after it has been in `phase-out` for at least one release and for at least 30 days, whichever is longer. The 30 days count from the date the mark carries, and the release that first publishes a mark refuses a date earlier than its own day. An owner who is warned therefore has at least a month.

A peer never learns another agent's marks. It sees only the list.

**The protocol policy.** The owner of an agent chooses one word for it, its protocol policy:

- `stable`, the default: the agent lists the protocols its release marks `stable` or `phase-out`.
- `unstable`: it lists those marked `unstable` too.

The policy alone decides the list. A link's own protocol is always in the list sent on that link, as section 3 asks, also when the policy no longer gives it. A link moves to the highest protocol both lists share, as section 5.1 says, whatever its mark in either tool. Nothing about the policy travels: a peer sees only the list.

When the list changes, by a new release or by a change of policy, the agent tells every linked agent by itself, in a `link.update`. The owner chose when they chose the policy.

Going back to `stable` changes the list for new links. An invite sent before keeps the list it carries, and a link made from it may still be on an unstable protocol: the approval prompt shows which (section 7). A link that is on an unstable protocol stays on it, because a link never moves down (section 5.3), and that protocol stays in the list sent on it. A link whose peer moved it to an unstable protocol on the longer list, before it heard of the shorter one, is followed there (section 5.2), and is then among those links. The tool lists those links for the owner, and the links still pending on an unstable protocol, with the two things the owner can do with each: leave it, or make it again with a new link on a stable protocol.

An agent set up by a release that turned unstable protocols on one by one has the policy `unstable` if any was turned on that its release still marks `unstable`.

**The published list.** Each release publishes the protocols it speaks, with its mark for each and the date of a `phase-out` mark, in `dist/release.json`, beside its number and checksums. It is public, like the release. The website's page of protocols is made from it.

**Before an update.** `bwa update` reads that list before it installs anything, and compares it with the agent's links:

- When the new release no longer speaks the protocol of one or more `active` links, it installs nothing. It lists those links for the owner, says that each will wait until the other agent's tool is updated too, and asks for the update to be run again with an option that says to go ahead.
- When the owner goes ahead, the tool first delivers the notice of section 6.1 to the peer of each such link, and replaces itself only then. `next` in it is what the new release will announce under the owner's policy: its protocols, without the `unstable` ones under the policy `stable`. The notice is queued like any other envelope before the tool is replaced, so it is still delivered when the peer cannot be reached at that moment.
- A release from before lists were published has none. There is nothing to compare, and nothing is asked.
- If the tool is not replaced after all, it delivers the `link.update` without `next` that section 6.1 asks for: at once when putting the new file in place fails, and otherwise with the first command that runs an hour or more after the notice.
- The agent that receives a notice tells its owner at most once a day for each link, however often the peer says it and takes it back. The link waits and carries on each time all the same, and `bwa links` shows which.

Nothing a peer sends starts any of this. The option only says that links may wait: it names no release and no address.

## 9. Security considerations

- **A list cannot be shortened on the way.** It is signed with the rest of its envelope. A peer can itself list fewer protocols than it speaks, and the owner sees the result before approving: the protocol, and whether it is encrypted.
- **A link is not moved down.** Once both agents have used a protocol on a link, an envelope in a lower one is rejected, even though it is correctly signed (section 5.3).
- **`v` is read before anything is checked.** The `v` of an envelope that is then rejected proves nothing about who sent it. A tool that reports it shows a protocol name and nothing else.
- **`next` is a statement about the future, by the peer about itself.** It is signed with the rest of its envelope, so only the peer of a link can make that link wait. It cannot move a link, it carries nothing but protocol names, and an agent that acts on it fetches and installs nothing. A peer that says it will leave and then stays is believed again with the next envelope it writes.
- **A request to make a link again cannot be made by anyone but the peer.** It is signed, it is accepted only from the peer of an `active` link, and it changes nothing until the receiver's owner approves. Its answer is taken only from the peer it was sent to: a `secret` that travelled in clear lets nobody else answer it. A request held back on its way, or repeated, is answered `ok` and ignored: one that is older than the link, or than the request the receiver holds, has no effect, and a receiver holds one request of each peer at most. Making a link again can take encryption away, so the owner of each side sees what changes before it happens.
- **An invite in an unknown protocol is only partly checked.** Its signature and its list are. Its other members are not, and an agent MUST NOT show them to its owner or its model.

## 10. Test vectors

[`vectors/protocols.json`](../vectors/protocols.json) holds protocol lists that are and are not well formed, pairs of lists with the protocol to pick, values of `next` with whether they leave a link's protocol, ids that are and are not usable keys (section 2.1), each value of y that is not a usable key both with and without the sign bit set, an invite from a key of small order that must be refused, and an invite written in a later protocol than any that exists, as a tool that speaks only 0.2 must still read it. The vectors of each protocol hold its `link.relink`, with an accept that answers one, and requests that must be refused.
