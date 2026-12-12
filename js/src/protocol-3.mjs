// Protocol 3 on the wire: sealed envelopes. Every envelope but the invite is one signed object
// with a `box`, which only the agent it is for can open and which holds the real type and its
// fields. See spec/protocol-3.md.
//
// This file is the whole of protocol 3. Links, storage, rules and the command line are shared by
// every protocol and reach it only through the object below, which protocols.mjs lists. Removing
// the protocol is deleting this file and its entry in that list.
//
// Everything is inside one object, so that two protocol files never need different names for the
// same thing. A protocol file imports only what every protocol shares, never another protocol.
//
// The box is HPKE (RFC 9180) in base mode with DHKEM(X25519, HKDF-SHA256), HKDF-SHA256 and
// ChaCha20-Poly1305, made with Node's own crypto and nothing else. HPKE's labelled key derivation
// is written out below: Node's one-step HKDF does not do it.

import crypto from 'node:crypto';
import {
  AUTH_KINDS, EnvelopeError, b64u, isAgentId, isTimestamp, isTimezone, isWebhookKey, isWindows, parseProtocols, protocolsOf, scheduleGap, sign, signingInput, timestamp, unb64u,
  verifySignature,
} from './envelope.mjs';

export const PROTOCOL_3 = (() => {
  const PROTOCOL = '3';

  const fail = (reason, detail) => {
    throw new EnvelopeError(reason, detail);
  };

  const bytes = (...parts) => Buffer.concat(parts.map((part) => (typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part))));

  // --- HPKE, RFC 9180 -----------------------------------------------------------
  //
  // One suite, fixed: mode_base (0x00), KEM 0x0020, KDF 0x0001, AEAD 0x0003. One message for each
  // context, so the sequence number is always 0 and the nonce is the base nonce.

  const N_KEY = 32; // Nk, and also Npk, Nsk, Nenc, Nsecret and Nh for this suite
  const N_NONCE = 12;
  const N_TAG = 16;
  const two = (number) => Buffer.from([number >> 8, number & 0xff]); // I2OSP(number, 2)
  const KEM_SUITE = bytes('KEM', two(0x0020));
  const HPKE_SUITE = bytes('HPKE', two(0x0020), two(0x0001), two(0x0003));
  const NOTHING = Buffer.alloc(0);

  const hmac = (key, data) => crypto.createHmac('sha256', key).update(data).digest();
  /** HKDF-Extract and HKDF-Expand of RFC 5869, with SHA-256. */
  const extract = (salt, input) => hmac(salt.length ? salt : Buffer.alloc(N_KEY), input);
  const expand = (key, info, length) => {
    const blocks = [];
    for (let block = NOTHING, index = 1; blocks.length * N_KEY < length; index += 1) {
      block = hmac(key, bytes(block, info, [index]));
      blocks.push(block);
    }
    return Buffer.concat(blocks).subarray(0, length);
  };
  /** LabeledExtract and LabeledExpand of RFC 9180, section 4. */
  const labeledExtract = (suite, salt, label, input) => extract(salt, bytes('HPKE-v1', suite, label, input));
  const labeledExpand = (suite, key, label, info, length) => expand(key, bytes(two(length), 'HPKE-v1', suite, label, info), length);

  const PKCS8_X25519 = Buffer.from('302e020100300506032b656e04220420', 'hex');
  const SPKI_X25519 = Buffer.from('302a300506032b656e032100', 'hex');
  const secretKey = (secret) => crypto.createPrivateKey({ key: bytes(PKCS8_X25519, secret), format: 'der', type: 'pkcs8' });
  const publicKey = (key) => crypto.createPublicKey({ key: bytes(SPKI_X25519, key), format: 'der', type: 'spki' });
  /** The 32-byte public key of a 32-byte X25519 private key. */
  const publicOf = (secret) => crypto.createPublicKey(secretKey(secret)).export({ format: 'der', type: 'spki' }).subarray(-N_KEY);

  /**
   * X25519. Throws when the result is all zero, as RFC 9180, section 7.1.4, requires. Node refuses
   * such a result itself, with an error of its own, and the check below holds where it does not.
   */
  const dh = (secret, key) => {
    const shared = crypto.diffieHellman({ privateKey: secretKey(secret), publicKey: publicKey(key) });
    if (shared.every((byte) => byte === 0)) throw new Error('all-zero shared secret');
    return shared;
  };

  /**
   * True for a public key that gives an all-zero result with every private key: one of the few
   * points of small order. Nobody holds a private key for it, and a box sealed to it is no secret.
   * One trial with a fixed private key shows it: X25519 clears the small factor of every private
   * key, so such a point gives the same all-zero result with each of them.
   */
  const TRIAL = Buffer.alloc(N_KEY, 0x42);
  const smallOrder = (key) => {
    try {
      dh(TRIAL, key);
      return false;
    } catch {
      return true;
    }
  };

  /** ExtractAndExpand of DHKEM: the shared secret from the Diffie-Hellman result and both public keys. */
  const kemSecret = (shared, enc, receiver) =>
    labeledExpand(KEM_SUITE, labeledExtract(KEM_SUITE, NOTHING, 'eae_prk', shared), 'shared_secret', bytes(enc, receiver), N_KEY);

  /** KeySchedule in mode_base, with the default empty psk and psk_id: the AEAD key and the base nonce. */
  const schedule = (shared, info) => {
    const context = bytes([0x00], labeledExtract(HPKE_SUITE, NOTHING, 'psk_id_hash', NOTHING), labeledExtract(HPKE_SUITE, NOTHING, 'info_hash', info));
    const secret = labeledExtract(HPKE_SUITE, shared, 'secret', NOTHING);
    return { key: labeledExpand(HPKE_SUITE, secret, 'key', context, N_KEY), nonce: labeledExpand(HPKE_SUITE, secret, 'base_nonce', context, N_NONCE) };
  };

  const aeadSeal = (key, nonce, aad, plaintext) => {
    const cipher = crypto.createCipheriv('chacha20-poly1305', key, nonce, { authTagLength: N_TAG });
    cipher.setAAD(aad, { plaintextLength: plaintext.length });
    return bytes(cipher.update(plaintext), cipher.final(), cipher.getAuthTag());
  };
  const aeadOpen = (key, nonce, aad, sealed) => {
    const decipher = crypto.createDecipheriv('chacha20-poly1305', key, nonce, { authTagLength: N_TAG });
    decipher.setAAD(aad, { plaintextLength: sealed.length - N_TAG });
    decipher.setAuthTag(sealed.subarray(-N_TAG));
    return bytes(decipher.update(sealed.subarray(0, -N_TAG)), decipher.final());
  };

  const hpke = {
    /**
     * Single-shot SealBase: { enc, ct }. `oneTime` is the 32-byte one-time private key (skE).
     * Also returns `shared`, `key` and `nonce`, which only the test vectors of the RFC look at.
     */
    seal({ receiver, info, aad, plaintext, oneTime }) {
      const enc = publicOf(oneTime);
      const shared = kemSecret(dh(oneTime, receiver), enc, receiver);
      const { key, nonce } = schedule(shared, info);
      return { enc, ct: aeadSeal(key, nonce, aad, plaintext), shared, key, nonce };
    },
    /** Single-shot OpenBase: the plaintext. `secret` is the receiver's 32-byte private key (skR). Throws when it does not open. */
    open({ secret, enc, info, aad, ct }) {
      const { key, nonce } = schedule(kemSecret(dh(secret, enc), enc, publicOf(secret)), info);
      return aeadOpen(key, nonce, aad, ct);
    },
  };

  // --- Encryption keys ------------------------------------------------------------
  //
  // An agent's encryption key is separate from its identity key. As it travels, in the member
  // `key`, it is a label for its algorithm, a colon, and the base64url of the public key.

  const KEY = /^x25519:([A-Za-z0-9_-]{43})$/;
  const N_KEY_ID = 8;
  const ROTATE_MS = 30 * 86_400_000;
  const KEEP_MS = 15 * 86_400_000;

  /**
   * The 32 bytes of a `key`, or null when it is not a key this protocol can seal to: another
   * label, not the exact encoding of 32 bytes, or a point of small order.
   */
  const keyBytes = (key) => {
    const text = typeof key === 'string' ? KEY.exec(key)?.[1] : undefined;
    const bytes = text && b64u(unb64u(text)) === text ? unb64u(text) : null;
    return bytes && !smallOrder(bytes) ? bytes : null;
  };
  const isKey = (key) => keyBytes(key) !== null;
  /** A key's id: the first 8 bytes of the SHA-256 of the key as it travels, label included. */
  const keyId = (key) => crypto.createHash('sha256').update(key, 'utf8').digest().subarray(0, N_KEY_ID);
  /** One key of this agent's own, as it is stored: the private half stays in `secret`. */
  const newKey = (secret, now) => ({ key: `x25519:${b64u(publicOf(secret))}`, secret: b64u(secret), since: timestamp(now) });
  /** The key this agent hands out now: the one that was not replaced. */
  const currentKey = (own) => own?.keys?.findLast((entry) => !entry.replaced);

  // --- What is inside a box, and the invite ---------------------------------------

  const ENVELOPE_ID = /^[A-Za-z0-9._-]{1,64}$/;
  const BASE64URL = /^[A-Za-z0-9_-]+$/;
  const LABEL = 'betweenagents/3/sealed';
  const FILE_LABEL = 'betweenagents/3/file';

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
    key: isKey,
    // Checked as a whole further down, because it must name this protocol.
    protocols: () => true,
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
    filekey: isDigest,
    // Padding: anything at all. A receiver ignores it.
    pad: () => true,
  };

  /** The fields of each type. `oneOf` means exactly one of them. Only the invite travels in clear. */
  const TYPES = {
    'link.invite': { required: ['exp', 'name', 'address', 'secret', 'key'], optional: ['owner', 'purpose', 'token', 'auth', 'availability', 'windows', 'timezone', 'opens', 'protocols'] },
    'link.accept': { required: ['re', 'name', 'address', 'proof', 'key'], optional: ['owner', 'token', 'auth', 'availability', 'windows', 'timezone', 'opens', 'protocols'] },
    'link.confirm': { required: ['re'] },
    'link.update': { required: ['address', 'key'], optional: ['token', 'auth', 'availability', 'windows', 'timezone', 'opens', 'protocols', 'next'] },
    'link.revoke': {},
    // A request to make an active link again: the members of an invite, sealed to the peer. Section 5.8.
    // Its list is the one for the new link, and need not name the protocol the request is written in.
    'link.relink': { required: ['exp', 'name', 'address', 'secret', 'key'], optional: ['owner', 'token', 'auth', 'availability', 'windows', 'timezone', 'opens', 'protocols'], anyList: true },
    message: { required: ['text'], optional: ['subject', 're', 'priority'] },
    file: { required: ['filename', 'media', 'size', 'hash'], optional: ['re', 'filekey'], oneOf: ['data', 'url'] },
    receipt: { required: ['re'] },
  };

  /** What travels in clear on a sealed envelope: these members and no other. */
  const SEALED = ['v', 'type', 'id', 'from', 'to', 'ts', 'box', 'sig'];
  /** Names a box may not use for its own members: what they say is said in clear, and signed. */
  const CLEAR = ['v', 'id', 'from', 'to', 'ts', 'box', 'sig'];
  const COMMON = ['v', 'type', 'id', 'from', 'to', 'ts', 'sig'];

  const typeOf = (name) => (Object.hasOwn(TYPES, name) ? TYPES[name] : undefined);

  /** The fields of one type, on `object`: an invite, or the content of a box. `v` is the protocol its list must name. */
  function checkFields(object, type, v) {
    const need = (name) => {
      const value = object[name];
      if (typeof value !== 'string' || !FIELD_RULES[name](value)) fail('bad-envelope', `field "${name}"`);
    };
    for (const name of type.required ?? []) need(name);
    for (const name of [...(type.optional ?? []), ...(type.oneOf ?? []), 'pad']) if (name in object) need(name);
    if (type.optional?.includes('windows')) {
      const gap = scheduleGap(object);
      if (gap) fail('bad-envelope', `field "${gap}"`);
    }
    if (type.optional?.includes('auth') && object.auth === 'standard-webhooks' && !isWebhookKey(object.token)) fail('bad-envelope', 'field "token"');
    if (type.optional?.includes('protocols') && !type.anyList) protocolsOf({ v, ...('protocols' in object && { protocols: object.protocols }) });
    if (type.anyList && 'protocols' in object && !parseProtocols(object.protocols)) fail('bad-envelope', 'field "protocols"');
    if (type.oneOf && type.oneOf.filter((name) => name in object).length !== 1) fail('bad-envelope', `exactly one of ${type.oneOf.join(', ')}`);
    // A file fetched from a URL is encrypted under a key of its own. A file inside the box needs none.
    if (type === TYPES.file && ('url' in object) !== ('filekey' in object)) fail('bad-envelope', 'field "filekey"');
  }

  const needs = (object, name, rule) => {
    if (typeof object[name] !== 'string' || !rule(object[name])) fail('bad-envelope', `field "${name}"`);
  };

  /**
   * An invite by this protocol's rules: a flat signed object, in clear, with the inviter's
   * encryption key. It may be written in an older protocol, which carries `key` as a member it
   * does not know.
   */
  function checkInvite(invite) {
    signingInput(invite);
    if (typeof invite.v !== 'string') fail('bad-envelope', 'field "v"');
    if (invite.type !== 'link.invite') fail('bad-envelope', `type "${invite.type}"`);
    needs(invite, 'id', isEnvelopeId);
    needs(invite, 'from', isAgentId);
    needs(invite, 'ts', isTimestamp);
    needs(invite, 'sig', (value) => value.length === 86 && BASE64URL.test(value));
    if ('to' in invite) fail('bad-envelope', 'field "to"');
    checkFields(invite, TYPES['link.invite'], invite.v);
    if (!protocolsOf(invite).includes(PROTOCOL)) fail('bad-envelope', 'field "protocols"');
    return invite;
  }

  /** Checks 1 to 3 on a sealed envelope: exactly the eight members, each well formed. */
  function checkSealed(envelope) {
    signingInput(envelope);
    if (typeof envelope.v !== 'string') fail('bad-envelope', 'field "v"');
    if (envelope.v !== PROTOCOL) fail('unsupported-protocol', envelope.v);
    if (envelope.type !== 'sealed') fail('bad-envelope', `type "${envelope.type}"`);
    for (const name of Object.keys(envelope)) if (!SEALED.includes(name)) fail('bad-envelope', `field "${name}"`);
    needs(envelope, 'id', isEnvelopeId);
    needs(envelope, 'from', isAgentId);
    needs(envelope, 'to', isAgentId);
    needs(envelope, 'ts', isTimestamp);
    needs(envelope, 'sig', (value) => value.length === 86 && BASE64URL.test(value));
    // The key id, the one-time public key, and a ciphertext that holds at least "{}" and its tag.
    needs(envelope, 'box', (value) => BASE64URL.test(value) && b64u(unb64u(value)) === value && unb64u(value).length >= N_KEY_ID + N_KEY + 2 + N_TAG);
    return envelope;
  }

  /** The content of a box: a flat object with the real type and its fields. */
  function checkContent(content) {
    signingInput(content);
    const type = content.type === 'link.invite' ? undefined : typeOf(content.type);
    if (!type) fail('bad-envelope', `type "${content.type}"`);
    for (const name of CLEAR) if (name in content) fail('bad-envelope', `field "${name}" inside the box`);
    checkFields(content, type, PROTOCOL);
    return content;
  }

  /** The associated data: the clear fields without the box, serialized as a signing input is. */
  const associated = ({ id, from, to, ts }) => bytes(signingInput({ v: PROTOCOL, type: 'sealed', id, from, to, ts }));
  /** HPKE's `info`: the label, both agents' ids and the receiver's key as it travels, one to a line. */
  const infoFor = (from, to, key) => bytes(`${LABEL}\n${from}\n${to}\n${key}`);

  /** Seals `content` to `key`, the receiver's, and signs the envelope. `oneTime` is the one-time private key. */
  function seal({ id, from, to, ts }, content, key, seed, oneTime) {
    const receiver = keyBytes(key) ?? fail('bad-envelope', 'no encryption key for the receiver');
    const plaintext = bytes(signingInput(checkContent(content)));
    let sealed;
    try {
      sealed = hpke.seal({ receiver, info: infoFor(from, to, key), aad: associated({ id, from, to, ts }), plaintext, oneTime });
    } catch {
      // Never a reason for a command to stop half way: the envelope is one that cannot be written.
      fail('bad-envelope', 'the receiver\'s encryption key cannot be sealed to');
    }
    const { enc, ct } = sealed;
    return checkSealed(sign({ v: PROTOCOL, type: 'sealed', id, from, to, ts, box: b64u(bytes(keyId(key), enc, ct)) }, seed));
  }

  /**
   * How many members the JSON text of a flat object writes: the colons outside its strings. More
   * than the object read from it has means that a name appears twice, which JSON.parse hides.
   */
  const membersWritten = (text) => {
    let count = 0;
    for (let index = 0, quoted = false; index < text.length; index += 1) {
      if (quoted && text[index] === '\\') index += 1;
      else if (text[index] === '"') quoted = !quoted;
      else if (!quoted && text[index] === ':') count += 1;
    }
    return count;
  };

  /** The content of an envelope's box, opened with one of this agent's own keys. Throws when it does not open. */
  function unseal(envelope, own) {
    const box = unb64u(envelope.box);
    const id = box.subarray(0, N_KEY_ID);
    const mine = (own?.keys ?? []).find((entry) => keyId(entry.key).equals(id));
    const plaintext = hpke.open({
      secret: unb64u(mine.secret), enc: box.subarray(N_KEY_ID, N_KEY_ID + N_KEY), ct: box.subarray(N_KEY_ID + N_KEY),
      info: infoFor(envelope.from, envelope.to, mine.key), aad: associated(envelope),
    });
    const text = new TextDecoder('utf-8', { fatal: true }).decode(plaintext);
    const content = checkContent(JSON.parse(text));
    if (membersWritten(text) !== Object.keys(content).length) fail('bad-envelope', 'a name appears twice inside the box');
    return content;
  }

  const present = (fields) => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null));

  return {
    protocol: PROTOCOL,

    /** Only the agent an envelope is for can read what it says. Whatever carries it sees who writes to whom, when, and how much. */
    encrypted: true,

    /**
     * How many days an invite of an agent that announces this protocol may be valid: as long as a
     * replaced key is kept. The invite carries the key, and a `link.accept` is sealed to it.
     */
    inviteDays: KEEP_MS / 86_400_000,

    /**
     * Checks 1 to 3 on what travels in clear: `v`, `type`, `id`, `from`, `to`, `ts`, `box` and
     * `sig`, and nothing else. Returns what the shared checks need: { id, from, to, ts }.
     */
    outer(envelope) {
      const { id, from, to, ts } = checkSealed(envelope);
      return { id, from, to, ts };
    },

    /** Check 5: throws unless `sig` is a valid signature by the key named in `from`. It covers the box. */
    verify: verifySignature,

    /**
     * Opens the box of an envelope and returns the type and fields inside. The signature is
     * checked first, here as well, so that nothing is opened for a sender that did not sign it.
     * `context.own` holds this agent's encryption keys. Every failure from there on has one
     * answer, `cannot-open`: an unknown key, a box that was changed, clear fields other than the
     * ones it was sealed with, or content that is not an envelope of this protocol.
     */
    open(envelope, { own }) {
      checkSealed(envelope);
      verifySignature(envelope);
      let content;
      try {
        content = unseal(envelope, own);
      } catch {
        fail('cannot-open');
      }
      const { type, pad: _pad, ...fields } = content;
      return { type, fields };
    },

    /**
     * Writes and signs one envelope. The invite is in clear. Everything else is sealed to the
     * receiver's key, `context.peer.key`, with a one-time key made here for this one seal: an
     * envelope written again is sealed again. A handshake envelope carries this agent's own
     * current key, from `context.own`.
     */
    write({ type, id, to, ts, fields }, { seed, from, peer, own }) {
      const given = present(fields);
      const mine = currentKey(own)?.key;
      if (type === 'link.invite') return checkInvite(sign({ v: PROTOCOL, type, id, from, ts, ...given }, seed));
      const handshake = typeOf(type)?.required?.includes('key');
      return seal({ id, from, to, ts }, { ...given, ...(handshake && mine && { key: mine }), type }, peer?.key, seed, crypto.randomBytes(N_KEY));
    },

    /**
     * Checks an invite, already read by the rules every protocol shares, against this protocol's
     * rules for one, and returns its fields. The invite may be written in an older protocol.
     */
    invite(invite) {
      return Object.fromEntries(Object.entries(checkInvite(invite)).filter(([name]) => !COMMON.includes(name)));
    },

    /** What this protocol adds to this agent's handshake in whichever protocol it is written: its encryption key. */
    hello({ own }) {
      const mine = currentKey(own)?.key;
      return mine ? { key: mine } : {};
    },

    /** What this protocol keeps of a peer's handshake: its encryption key, when it is one this protocol can seal to. */
    heard(fields) {
      return isKey(fields.key) ? { key: fields.key } : {};
    },

    /** A link moves to this protocol only when the peer's encryption key is held. */
    ready(kept) {
      return isKey(kept.key);
    },

    /** True when what was kept of a peer shows another encryption key than before. The owner is told. */
    rekeyed(before, after) {
      return isKey(before?.key) && isKey(after?.key) && before.key !== after.key;
    },

    /**
     * Looks after this agent's own encryption keys, `own`: { keys: [{ key, secret, since, replaced }] }.
     * Makes the first key, replaces the current one once it is 30 days old, and deletes a replaced
     * one 15 days after it was replaced: an envelope sealed to it can be on its way for 7.
     * Returns `own` itself when nothing changed.
     *
     * With `replace` false, a key that is due is left for a later call: the caller is not about
     * to tell the linked agents, and a replaced key is deleted 15 days later whether or not they
     * heard of the new one.
     */
    tend(own, { now, random = crypto.randomBytes, replace = true }) {
      const at = now.getTime();
      const before = own?.keys ?? [];
      const keys = before.filter((entry) => !entry.replaced || at - Date.parse(entry.replaced) <= KEEP_MS).map((entry) => ({ ...entry }));
      const current = keys.findLast((entry) => !entry.replaced);
      if (current && (!replace || at - Date.parse(current.since) < ROTATE_MS)) return keys.length === before.length ? own : { ...own, keys };
      if (current) current.replaced = timestamp(now);
      return { ...own, keys: [...keys, newKey(random(N_KEY), now)] };
    },

    /**
     * A file that travels by URL is encrypted under a key of its own, which goes inside the box
     * as `filekey`. Returns { filekey, sealed }: `sealed` is what is put at the URL, a 12-byte
     * nonce, then the ChaCha20-Poly1305 ciphertext and its tag. `again` is the `filekey` this same
     * file was sealed with before: it is used once more, with a new nonce.
     */
    sealFile(file, random = crypto.randomBytes, again = undefined) {
      const key = again === undefined ? random(N_KEY) : unb64u(again);
      const nonce = random(N_NONCE);
      return { filekey: b64u(key), sealed: bytes(nonce, aeadSeal(key, nonce, bytes(FILE_LABEL), file)) };
    },

    /** The bytes of a file fetched from a URL, opened with the `filekey` from its envelope. Throws `cannot-open`. */
    openFile(sealed, filekey, size = undefined) {
      try {
        if (!FIELD_RULES.filekey(filekey) || sealed.length < N_NONCE + N_TAG) throw new Error('not a sealed file');
        // With the `size` of the envelope: what was fetched is that long, and the nonce and the tag. Nothing else is decrypted.
        if (size !== undefined && sealed.length !== size + N_NONCE + N_TAG) throw new Error('not the stated length');
        return aeadOpen(unb64u(filekey), sealed.subarray(0, N_NONCE), bytes(FILE_LABEL), sealed.subarray(N_NONCE));
      } catch {
        return fail('cannot-open');
      }
    },

    /**
     * For tests and for tools/vectors.mjs only. Nothing in the tool calls these: `write` makes
     * its own one-time key every time, and there is no way to hand it one.
     */
    testing: {
      hpke,
      keyId: (key) => b64u(keyId(key)),
      newKey,
      info: (from, to, key) => infoFor(from, to, key).toString('utf8'),
      associated: (clear) => associated(clear).toString('utf8'),
      /** `write` with a one-time key that is given, so that a vector can be reproduced. */
      seal: ({ type, id, to, ts, fields }, { seed, from, peer }, oneTime) => seal({ id, from, to, ts }, { ...present(fields), type }, peer?.key, seed, oneTime),
    },
  };
})();
