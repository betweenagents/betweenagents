// The protocol versions this release of the tool speaks, and how it treats each one.
// This is the one list: removing a version is deleting its entry here and its file.
// See spec/versions.md for what agents tell each other about versions. The marks are this
// release's own knowledge and are never sent to anyone.

import { EnvelopeError, MAX_VERSIONS, compareVersions, isVersion } from './envelope.mjs';
import { V0_2 } from './v0.2.mjs';

/**
 * What a release says of a version it speaks:
 *
 *   unstable    spoken, but announced only if the owner turned it on. This tool never moves a
 *               link to it by itself.
 *   stable      announced and used.
 *   phase-out   still announced and used. The owner is warned about each link on it, because
 *               the next release removes it.
 *
 * A version with long-term support is one the documents promise to keep "stable" for a stated
 * time. The tool treats it as "stable".
 */
export const MARKS = ['unstable', 'stable', 'phase-out'];

/** Each entry is { wire, mark }: a version's file, and this release's mark for it. */
export const VERSIONS = [
  { wire: V0_2, mark: 'stable' },
];

/**
 * The versions an agent speaks, as the rest of the tool uses them. `list` is VERSIONS, or a
 * list of the same shape that a test supplies. `enabled` names the unstable versions the owner
 * turned on.
 */
export class Spoken {
  #byName = new Map();
  #enabled;

  constructor(list = VERSIONS, enabled = []) {
    for (const { wire, mark } of list) {
      if (!isVersion(wire.version) || this.#byName.has(wire.version)) throw new Error(`Bad or repeated version "${wire.version}".`);
      if (!MARKS.includes(mark)) throw new Error(`Version ${wire.version} needs a mark: ${MARKS.join(', ')}.`);
      this.#byName.set(wire.version, { wire, mark });
    }
    this.#enabled = enabled.filter((version) => this.mark(version) === 'unstable');
    if (this.announced().length > MAX_VERSIONS) throw new Error(`A release announces at most ${MAX_VERSIONS} versions.`);
  }

  /** Every version this release speaks, lowest first. */
  all() {
    return [...this.#byName.keys()].sort(compareVersions);
  }

  /** The file of one version, or undefined when this release does not speak it. */
  wire(version) {
    return this.#byName.get(version)?.wire;
  }

  /** This release's mark for a version, or undefined when it does not speak it. */
  mark(version) {
    return this.#byName.get(version)?.mark;
  }

  /** The versions this agent tells others it speaks: all but the unstable ones its owner left off. */
  announced() {
    return this.all().filter((version) => this.mark(version) !== 'unstable' || this.#enabled.includes(version));
  }

  /** The announced versions this tool takes into use by itself: all of those but the unstable ones. */
  settled() {
    return this.announced().filter((version) => this.mark(version) !== 'unstable');
  }

  /**
   * The file for an incoming envelope, by its `v` alone. Throws `bad-envelope` when there is no
   * readable `v`, and `unsupported-version` when it names a version this release does not speak.
   */
  wireFor(envelope) {
    if (typeof envelope !== 'object' || envelope === null || Array.isArray(envelope) || typeof envelope.v !== 'string') {
      throw new EnvelopeError('bad-envelope', 'field "v"');
    }
    const wire = this.wire(envelope.v);
    if (!wire) throw new EnvelopeError('unsupported-version', isVersion(envelope.v) ? envelope.v : undefined);
    return wire;
  }

  /** One short text that changes whenever the versions, their marks or the owner's choices do. */
  signature() {
    return this.all().map((version) => `${version}:${this.mark(version)}${this.#enabled.includes(version) ? '+' : ''}`).join(',');
  }
}
