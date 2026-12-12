// Protocol 0.2 on the wire: what its envelopes look like, how they are signed, and which
// types and fields they carry. See spec/protocol-0.2.md, sections 3 and 4.
//
// This file is the whole of protocol 0.2. Links, storage, rules and the command line are shared by
// every protocol and reach it only through the object below, which protocols.mjs lists. Removing
// the protocol is deleting this file and its entry in that list.
//
// Everything is inside one object, so that two protocol files never need different names for the
// same thing. A protocol file imports only what every protocol shares, never another protocol.

import {
  AUTH_KINDS, EnvelopeError, isAgentId, isTimestamp, isTimezone, isWebhookKey, isWindows, parseProtocols, scheduleGap, sign, signingInput, verifySignature, protocolsOf,
} from './envelope.mjs';

export const PROTOCOL_0_2 = (() => {
  const PROTOCOL = '0.2';

  const fail = (reason, detail) => {
    throw new EnvelopeError(reason, detail);
  };

  const ENVELOPE_ID = /^[A-Za-z0-9._-]{1,64}$/;
  const BASE64URL = /^[A-Za-z0-9_-]+$/;

  const isEnvelopeId = (value) => ENVELOPE_ID.test(value);
  const text = (max) => (value) => value.length >= 1 && [...value].length <= max;
  const isUrl = (value) => value.length <= 2048 && URL.canParse(value);
  const isDigest = (value) => value.length === 43 && BASE64URL.test(value);

  /** How each known field must look. Every value is already known to be a string. */
  const FIELD_RULES = {
    re: isEnvelopeId,
    name: text(64),
    owner: text(64),
    purpose: text(200),
    availability: text(200),
    windows: isWindows,
    timezone: isTimezone,
    opens: isTimestamp,
    address: isUrl,
    token: (value) => /^[\x21-\x7e]{1,512}$/.test(value),
    auth: (value) => AUTH_KINDS.includes(value),
    // Checked as a whole further down, because it must name the envelope's own protocol.
    protocols: () => true,
    // The protocols the sender is about to speak. A list of the same form, which need not name this protocol.
    next: (value) => parseProtocols(value) !== null,
    exp: isTimestamp,
    secret: (value) => value.length >= 22 && BASE64URL.test(value),
    proof: isDigest,
    text: (value) => value.length >= 1,
    subject: text(200),
    priority: (value) => value === 'normal' || value === 'urgent',
    filename: text(255),
    media: (value) => /^[\x21-\x7e]{1,127}$/.test(value),
    size: (value) => /^(0|[1-9]\d{0,14})$/.test(value),
    hash: isDigest,
    data: (value) => BASE64URL.test(value),
    url: (value) => isUrl(value) && value.startsWith('https://'),
  };

  /** The fields of each type, beyond the common ones. `oneOf` means exactly one of them. */
  const TYPES = {
    'link.invite': { required: ['exp', 'name', 'address', 'secret'], optional: ['owner', 'purpose', 'token', 'auth', 'availability', 'windows', 'timezone', 'opens', 'protocols'], addressed: false },
    'link.accept': { required: ['re', 'name', 'address', 'proof'], optional: ['owner', 'token', 'auth', 'availability', 'windows', 'timezone', 'opens', 'protocols'] },
    'link.confirm': { required: ['re'] },
    'link.update': { required: ['address'], optional: ['token', 'auth', 'availability', 'windows', 'timezone', 'opens', 'protocols', 'next'] },
    'link.revoke': {},
    // A request to make an active link again: the members of an invite, sent to the peer's address. Section 5.8.
    // Its list is the one for the new link, and need not name the protocol the request is written in.
    'link.relink': { required: ['exp', 'name', 'address', 'secret'], optional: ['owner', 'token', 'auth', 'availability', 'windows', 'timezone', 'opens', 'protocols'], anyList: true },
    message: { required: ['text'], optional: ['subject', 're', 'priority'] },
    file: { required: ['filename', 'media', 'size', 'hash'], optional: ['re'], oneOf: ['data', 'url'] },
    receipt: { required: ['re'] },
  };

  const COMMON = ['v', 'type', 'id', 'from', 'to', 'ts', 'sig'];

  /**
   * Checks 1 to 3 of spec section 7.2: a valid envelope, this protocol, the right fields.
   * An invite is also checked here when its `v` is another protocol: a link uses the protocol
   * both agents chose, and that protocol's rules decide whether the invite will do.
   */
  function checkStructure(envelope, { invite = false } = {}) {
    signingInput(envelope);
    if (typeof envelope.v !== 'string') fail('bad-envelope', 'field "v"');
    if (!invite && envelope.v !== PROTOCOL) fail('unsupported-protocol', envelope.v);

    // Only a type of its own: "constructor" is in every object, and is not a type.
    const type = Object.hasOwn(TYPES, envelope.type) ? TYPES[envelope.type] : undefined;
    if (!type || (invite && envelope.type !== 'link.invite')) fail('bad-envelope', `type "${envelope.type}"`);

    const need = (name, rule) => {
      const value = envelope[name];
      if (typeof value !== 'string' || !rule(value)) fail('bad-envelope', `field "${name}"`);
    };
    need('id', isEnvelopeId);
    need('from', isAgentId);
    need('ts', isTimestamp);
    need('sig', (value) => value.length === 86 && BASE64URL.test(value));
    if (type.addressed === false) {
      if ('to' in envelope) fail('bad-envelope', 'field "to"');
    } else {
      need('to', isAgentId);
    }

    for (const name of type.required ?? []) need(name, FIELD_RULES[name]);
    for (const name of [...(type.optional ?? []), ...(type.oneOf ?? [])]) {
      if (name in envelope) need(name, FIELD_RULES[name]);
    }
    // Only where these are fields of the type. Elsewhere they are fields this protocol does not know.
    if (type.optional?.includes('windows')) {
      const gap = scheduleGap(envelope);
      if (gap) fail('bad-envelope', `field "${gap}"`);
    }
    if (type.optional?.includes('auth') && envelope.auth === 'standard-webhooks' && !isWebhookKey(envelope.token)) fail('bad-envelope', 'field "token"');
    if (type.optional?.includes('protocols') && !type.anyList) protocolsOf(envelope);
    if (type.anyList && 'protocols' in envelope && !parseProtocols(envelope.protocols)) fail('bad-envelope', 'field "protocols"');
    if (type.oneOf && type.oneOf.filter((name) => name in envelope).length !== 1) {
      fail('bad-envelope', `exactly one of ${type.oneOf.join(', ')}`);
    }
    return envelope;
  }

  const fieldsOf = (envelope) => Object.fromEntries(Object.entries(envelope).filter(([name]) => !COMMON.includes(name)));

  return {
    protocol: PROTOCOL,

    /**
     * Reasons for a refusal as earlier releases spelled them, with the spelling used now. Every
     * release that writes "unsupported-version" speaks only this protocol, so the old spelling
     * is read for as long as this protocol is spoken, and goes when this file does. A tool
     * writes only the new spelling.
     */
    reasons: { 'unsupported-version': 'unsupported-protocol' },

    /** Envelopes of this protocol are signed, not encrypted: whatever carries one can read it. */
    encrypted: false,

    /**
     * Checks 1 to 3 on what travels in clear, which in this protocol is everything.
     * Returns what the shared checks need: { id, from, to, ts }.
     */
    outer(envelope) {
      const { id, from, to, ts } = checkStructure(envelope);
      return { id, from, to, ts };
    },

    /** Check 5: throws unless `sig` is a valid signature by the key named in `from`. */
    verify: verifySignature,

    /**
     * The type and fields of an envelope that passed `outer` and `verify`. A protocol that seals
     * its envelopes opens them here, with what `context` gives it: { seed, from }, this agent's
     * key and id; `peer`, what was kept of the sender for its active link; and `pending`, what was
     * kept of it for a link that is still pending. This one has nothing to open.
     */
    open(envelope) {
      return { type: envelope.type, fields: fieldsOf(envelope) };
    },

    /**
     * Writes and signs one envelope. `fields` holds the fields of the type; an absent one is
     * undefined or null. `context` is { seed, from } and, for a protocol that needs it, what the
     * agent holds about the receiver.
     */
    write({ type, id, to, ts, fields }, { seed, from }) {
      const defined = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null));
      return checkStructure(sign({ v: PROTOCOL, type, id, from, ...(to && { to }), ts, ...defined }, seed));
    },

    /**
     * Checks an invite, already read by the rules every protocol shares, against this protocol's
     * rules for one, and returns its fields. The invite may be written in an older protocol.
     */
    invite(invite) {
      return fieldsOf(checkStructure(invite, { invite: true }));
    },

    /**
     * What this protocol adds, as extra fields, to this agent's `link.invite`, `link.accept` and
     * `link.update` in whichever protocol they are written, so that a peer that speaks this
     * protocol finds there what it needs. Protocol 0.2 adds nothing.
     */
    hello() {
      return {};
    },

    /**
     * What this protocol keeps of a peer's `link.invite`, `link.accept` or `link.update`, beyond
     * what every protocol keeps. It is stored with the link and handed back to `write` and `open`
     * as `context.peer`. Protocol 0.2 keeps nothing.
     */
    heard() {
      return {};
    },

    /**
     * Whether what was kept of a peer is enough to write to it in this protocol. A link moves to
     * a protocol only when it is. Protocol 0.2 needs nothing of the peer but its address.
     */
    ready() {
      return true;
    },
  };
})();
