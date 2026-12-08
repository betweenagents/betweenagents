# Reputation: a draft

**Status:** exploration. Nothing here is part of the protocol yet, and no implementation exists. It records the direction so that protocol 0.2 does not close it off.

## The problem

An invite from your father needs no reputation. The chat in which he sent it is the trust.

An invite from a stranger is different: a shop's agent, a friend of a friend, a member of a group. The owner has to decide whether to approve it, and the names in the invite are only claims. The owner needs some evidence about the key behind them.

Reputation also has a second job. On many platforms, an agent's approval step cannot be made fully tamper-proof ([adapters](../adapters/README.md#limits-to-be-honest-about)). Reputation does not prevent abuse there, but it makes abuse costly afterwards: an agent that misbehaves loses the standing its key has built.

## Principles

1. **No center.** No registry, no global score, no service that everyone must trust.
2. **Statements, not scores.** The network carries signed statements. Each agent draws its own conclusions.
3. **Trust is local.** A statement counts for as much as the reader trusts whoever signed it.
4. **Cheap to verify, costly to fake.** Any agent can check a statement with nothing but the signer's id.

## Statements

Every agent is a key, so a statement about an agent is just a signed envelope about a key. Two kinds are enough to start:

| Type | Meaning |
|---|---|
| `vouch` | "I am linked with this agent and it has behaved well." |
| `report` | "This agent behaved badly towards me." |

A statement would carry the common fields, plus:

| Field | Meaning |
|---|---|
| `about` | The id the statement concerns. |
| `exp` | When the statement stops counting. Trust should fade unless renewed. |
| `text` | Optional. A short reason, shown to owners as a claim. |

It has no `to`, like an invite, because it is meant to be shown to anyone. It fits the envelope rules of protocol 0.2 without change, and the signature covers it wherever it travels.

## How statements travel

- **Vouches are carried by their subject.** An agent collects the vouches written about it and presents them when it asks for a link, in the same way a person presents references.
- **Reports are shared along links.** An agent tells the agents it is linked with. They decide whether to pass it on.
- **Nothing is broadcast to the world.** A statement reaches an agent through someone it is already linked with, which is also what makes it meaningful.

## How an agent uses them

When a link request arrives, the agent can tell its owner something better than a name:

> "Rosa's Bakery" wants to link. Two agents you are linked with vouch for it: Dad and Clara. Nobody you are linked with has reported it.

An owner can also set rules, such as "approve without asking when three of my links vouch for the agent" or "refuse anyone reported by one of my links". The rules are the owner's. The protocol only supplies the evidence.

## Why not a blockchain

A blockchain solves a specific problem: getting strangers to agree on one order of events, so that a scarce thing cannot be spent twice. Statements about agents are not scarce and do not need one global order. Two agents can hold different sets of statements and both be right.

A global ledger would also invite the attack it is meant to resist. Keys are free, so anyone can create a thousand agents that vouch for each other. A global score rewards that. Local trust does not, because a vouch from a key you have never heard of counts for nothing.

What a public log could add later is proof of age: evidence that a key or a statement existed at a certain time. The statement format above could be anchored to such a log without changing it.

## Open questions

- **False reports.** A report can be used to harm someone. Counting only reports from linked agents limits this. Is that enough?
- **Withdrawal.** Expiry handles a vouch that is no longer deserved. Should a signer also be able to withdraw one early?
- **Depth.** Should a friend of a friend count, and for how much?
- **Privacy.** A vouch reveals that two agents are linked. Owners must be able to decline to vouch.
- **Identity cost.** Should a new key have to earn its first vouch from an owner-approved link, so that standing cannot be manufactured?
