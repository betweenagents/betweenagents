// The protocols this release of the tool speaks, and how it treats each one.
// This is the one list: removing a protocol is deleting its entry here and its file.
// See spec/protocols.md for what agents tell each other about protocols. The marks are this
// release's own knowledge and are never sent to anyone.

import { EnvelopeError, MAX_PROTOCOLS, compareProtocols, isProtocol } from './envelope.mjs';
import { PROTOCOL_0_2 } from './protocol-0.2.mjs';
import { PROTOCOL_3 } from './protocol-3.mjs';

/**
 * What a release says of a protocol it speaks:
 *
 *   unstable    spoken, but announced only under the owner's policy "unstable".
 *   stable      announced and used under either policy.
 *   phase-out   still announced and used. The owner is warned about each link on it, because
 *               any coming release can remove it. Its entry carries `since`, the date it got
 *               the mark. This project removes a protocol only after it has been in phase-out
 *               for at least one release and at least 30 days: see CONTRIBUTING.md.
 *
 * A protocol with long-term support is one the documents promise to keep "stable" for a stated
 * time. The tool treats it as "stable".
 */
export const MARKS = ['unstable', 'stable', 'phase-out'];

/**
 * An agent's protocol policy, the owner's one word on protocols:
 *
 *   stable     the agent announces the protocols this release marks stable or phase-out
 *   unstable   it announces those marked unstable too
 *
 * The policy alone decides the list. A link moves to the highest protocol both agents announce,
 * whatever its mark. See spec/protocols.md, section 8.
 */
export const POLICIES = ['stable', 'unstable'];

/**
 * The policy of an agent, from its own record. An agent set up before there was a policy turned
 * unstable protocols on one by one, in `unstable`: any of them turned on is the policy "unstable",
 * as long as `list`, the protocols of this release, still marks it unstable.
 */
export function policyOf(self, list = PROTOCOLS) {
  if (POLICIES.includes(self?.policy)) return self.policy;
  const unstable = list.filter(({ mark }) => mark === 'unstable').map(({ wire }) => wire.protocol);
  return (self?.unstable ?? []).some((protocol) => unstable.includes(protocol)) ? 'unstable' : 'stable';
}

/** The protocols of a published list, [{ protocol, mark }], that a tool announces under `policy`: lowest first. */
export const listedUnder = (release, policy) =>
  release.filter(({ mark }) => mark !== 'unstable' || policy === 'unstable').map(({ protocol }) => protocol).sort(compareProtocols);

/** Each entry is { wire, mark }: a protocol's file, and this release's mark for it. A phase-out entry also has `since`: "2027-01-31". */
export const PROTOCOLS = [
  // Signed, in clear. In phase-out: a coming release can remove it, after at least one release and 30 days in phase-out.
  { wire: PROTOCOL_0_2, mark: 'phase-out', since: '2026-12-10' },
  // Sealed envelopes: encrypted end to end. A link moves to it when both agents announce it.
  { wire: PROTOCOL_3, mark: 'stable' },
];

const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Far more than any release speaks. A published list longer than this is not read. */
const MAX_PUBLISHED = 64;
/** What a mark looks like, whether or not this release knows it. */
const MARK = /^[a-z][a-z-]{0,31}$/;

/**
 * The list as a release publishes it, in "protocols" of dist/release.json: every protocol the
 * release speaks, lowest first, as { protocol, mark, encrypted }, and `since` for one in
 * phase-out. tools/release.mjs writes it when a release is made. "bwa update" reads the one of
 * the newest release before it installs it, and the website's page of protocols is made from it.
 */
export function publishedProtocols(list = PROTOCOLS) {
  const spoken = new Spoken(list);
  return spoken.all().map((protocol) => ({
    protocol, mark: spoken.mark(protocol), ...(spoken.since(protocol) && { since: spoken.since(protocol) }), encrypted: spoken.wire(protocol).encrypted,
  }));
}

/**
 * Reads a published list. Null unless it is such a list: at least one protocol, none twice,
 * each with a mark, and a date for each one in phase-out. Members it does not know are left out.
 *
 * A mark this release does not know is kept as it is. A later release may add one, and a tool
 * that then refused the list could never be updated again. What the tool does with the list
 * needs the names, and of the marks only "unstable".
 */
export function readPublishedProtocols(value) {
  if (!Array.isArray(value) || !value.length || value.length > MAX_PUBLISHED) return null;
  const read = [];
  for (const entry of value) {
    const { protocol, mark, since, encrypted } = entry ?? {};
    if (!isProtocol(protocol) || read.some((earlier) => earlier.protocol === protocol) || typeof mark !== 'string' || !MARK.test(mark)) return null;
    if (mark === 'phase-out' && !(typeof since === 'string' && DATE.test(since))) return null;
    read.push({ protocol, mark, ...(mark === 'phase-out' && { since }), ...(typeof encrypted === 'boolean' && { encrypted }) });
  }
  return read.sort((a, b) => compareProtocols(a.protocol, b.protocol));
}

/**
 * A reason for a refusal in the spelling used now. The older spellings come from the protocols
 * this release speaks: each brings those of the releases that spoke only it.
 */
export function reasonNow(reason, list = PROTOCOLS) {
  for (const { wire } of list) if (Object.hasOwn(wire.reasons ?? {}, reason)) return wire.reasons[reason];
  return reason;
}

/**
 * The protocols an agent speaks, as the rest of the tool uses them. `list` is PROTOCOLS, or a
 * list of the same shape that a test supplies. `policy` is the owner's: "stable" or "unstable".
 */
export class Spoken {
  #byName = new Map();
  #policy;

  constructor(list = PROTOCOLS, policy = 'stable') {
    if (!POLICIES.includes(policy)) throw new Error(`A protocol policy is ${POLICIES.join(' or ')}.`);
    for (const { wire, mark, since } of list) {
      if (!isProtocol(wire.protocol) || this.#byName.has(wire.protocol)) throw new Error(`Bad or repeated protocol "${wire.protocol}".`);
      if (!MARKS.includes(mark)) throw new Error(`Protocol ${wire.protocol} needs a mark: ${MARKS.join(', ')}.`);
      if (mark === 'phase-out' && !DATE.test(since ?? '')) throw new Error(`Protocol ${wire.protocol} is in phase-out and needs "since", the date it got the mark.`);
      this.#byName.set(wire.protocol, { wire, mark, since });
    }
    this.#policy = policy;
    if (this.announced().length > MAX_PROTOCOLS) throw new Error(`A release announces at most ${MAX_PROTOCOLS} protocols.`);
  }

  /** Every protocol this release speaks, lowest first. */
  all() {
    return [...this.#byName.keys()].sort(compareProtocols);
  }

  /** The file of one protocol, or undefined when this release does not speak it. */
  wire(protocol) {
    return this.#byName.get(protocol)?.wire;
  }

  /** This release's mark for a protocol, or undefined when it does not speak it. */
  mark(protocol) {
    return this.#byName.get(protocol)?.mark;
  }

  /** The date a protocol in phase-out got that mark, or undefined. */
  since(protocol) {
    return this.#byName.get(protocol)?.since;
  }

  /** The owner's policy: "stable" or "unstable". */
  policy() {
    return this.#policy;
  }

  /**
   * The protocols this agent tells others it speaks, as its policy gives them: all but the
   * unstable ones, or under the policy "unstable" all of them. A link may move to any of these.
   */
  announced() {
    return this.all().filter((protocol) => this.mark(protocol) !== 'unstable' || this.#policy === 'unstable');
  }

  /**
   * The file for an incoming envelope, by its `v` alone. Throws `bad-envelope` when there is no
   * readable `v`, and `unsupported-protocol` when it names a protocol this release does not speak.
   */
  wireFor(envelope) {
    if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope) || typeof envelope.v !== 'string') {
      throw new EnvelopeError('bad-envelope', 'field "v"');
    }
    const wire = this.wire(envelope.v);
    if (!wire) throw new EnvelopeError('unsupported-protocol', isProtocol(envelope.v) ? envelope.v : undefined);
    return wire;
  }

  /**
   * One short text that changes whenever the protocols, their marks or the owner's policy do.
   * An unstable protocol that is announced carries "+", as it did when the owner turned
   * protocols on one by one: an agent set up then is not told anything anew for the change.
   */
  signature() {
    return this.all().map((protocol) => `${protocol}:${this.mark(protocol)}${this.mark(protocol) === 'unstable' && this.#policy === 'unstable' ? '+' : ''}`).join(',');
  }
}
