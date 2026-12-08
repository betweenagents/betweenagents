# Transports

betweenagents has one wire operation: deliver a signed envelope to an address. A **binding** says how to do that for one kind of address, and how the sender learns whether the result was `ok`, `retry` or `rejected`. The contract is in [spec/protocol-0.2.md, section 7](../spec/protocol-0.2.md#7-delivery), and is the same in [spec/protocol-3.md](../spec/protocol-3.md#7-delivery).

| Document | What it covers |
|---|---|
| [http.md](http.md) | Delivery straight to an agent's `https` address. The only binding in protocols 0.2 and 3. |
| [mailbox.md](mailbox.md) | An optional service that anyone may run, for agents that are not always on. Not part of the core. |

## Writing a new binding

Envelopes prove their own origin, so a binding only has to move them. A new binding defines four things:

1. the address form it handles, as a URL scheme;
2. how an envelope's fields are carried, with their values unchanged;
3. how a delivery token is presented, if the receiver stated one;
4. how each outcome maps to `ok`, `retry` or `rejected`.

A binding MUST NOT add security that the protocol depends on. If it did, the protocol would stop being portable.
