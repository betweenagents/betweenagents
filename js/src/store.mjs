// Where an agent keeps its key and records on disk. Everything lives under one folder, its home:
//
//   $BWA_HOME/key           the private key (or pass it in $BWA_KEY and keep no file)
//   $BWA_HOME/self.json     this agent: name, owner, address, token, auth, availability, settings
//   $BWA_HOME/rules.json    the owner's rules for every connection
//   $BWA_HOME/links/<id>/   one folder per connection: link.json, and sent/ for unconfirmed sends
//   $BWA_HOME/labels/  requests/  invites/  seen/  inbox/  inboxed/  outbox/  notices/  own/  filekeys/
//                             the other records, one file each (see agent.mjs). own/ holds what a
//                             protocol keeps for this agent itself: for protocol 3, its encryption
//                             keys, which stay here also when the identity key is in $BWA_KEY
//   $BWA_HOME/log.jsonl     every envelope accepted or sent, and every message or file the owner
//                           had dropped before it was delivered, for the owner to audit
//                           Beside a sealed message sent, its subject, which never travels in clear.
//                           An envelope received and not taken is a short summary, not the envelope.
//                           At 10 MB the file becomes log.1.jsonl, in place of the one before
//   $BWA_HOME/log.lock/     present only while a process moves log.jsonl to log.1.jsonl
//   $BWA_HOME/files/        files received inline
//
// Several agents can share a machine and a user: each has its own home, and nothing is written
// outside it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { UsageError, importState, setUp } from './agent.mjs';
import { b64u, newSeed, unb64u } from './envelope.mjs';
import { FileStorage, MemoryStorage } from './storage.mjs';

// The size at which log.jsonl is moved to log.1.jsonl and a new one begun. One earlier file is kept.
export const LOG_BYTES = 10 * 1_048_576;
// Of an envelope received and not taken, the log keeps only these, each cut to this many characters.
const SUMMARY_TEXT = 64;
// A lock on moving the log older than this was left by a process that stopped, and is taken over.
const LOG_LOCK_STALE_MS = 60_000;

/**
 * What the log keeps of an envelope received and not taken: who it says it is from, its type and
 * id, and its size. Nothing it says has been checked, so none of it is more than a few characters.
 */
function summary(envelope) {
  const text = (value) => (typeof value === 'string' ? value.slice(0, SUMMARY_TEXT) : undefined);
  const object = envelope && typeof envelope === 'object' ? envelope : {};
  let size;
  try {
    size = Buffer.byteLength(JSON.stringify(envelope) ?? '');
  } catch {
    size = 0;
  }
  return { from: text(object.from), type: text(object.type), id: text(object.id), size };
}

/**
 * Takes the lock folder `lock` if no process holds it, and says whether it did. It never waits. A
 * lock older than LOG_LOCK_STALE_MS was left by a process that stopped, and is taken over.
 */
function takeLock(lock) {
  try {
    fs.mkdirSync(lock);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
  if (age <= LOG_LOCK_STALE_MS) return false;
  fs.rmSync(lock, { recursive: true, force: true });
  try {
    fs.mkdirSync(lock);
    return true;
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    throw error;
  }
}

export class Store {
  /**
   * `clock` is { now, wait } for an agent on this home, when it is not to use the real clock.
   * `protocols` is a list of the shape of PROTOCOLS in protocols.mjs, in place of this release's
   * own: only tests give one.
   */
  constructor({ home, env = process.env, clock, protocols } = {}) {
    this.home = home ?? env.BWA_HOME ?? path.join(os.homedir(), '.bwa');
    this.env = env;
    this.clock = clock;
    this.protocols = protocols;
    this.storage = new FileStorage(this.home);
  }

  #path(...parts) {
    return path.join(this.home, ...parts);
  }

  /** True when the home holds an agent, in this layout or in the single state.json of earlier releases. */
  exists() {
    return fs.existsSync(this.#path('self.json')) || fs.existsSync(this.#path('state.json'));
  }

  /** Creates the home directory, a key if none was supplied, and the first records. */
  async create(self) {
    if (this.exists()) throw new UsageError(`An agent already exists in ${this.home}.`);
    fs.mkdirSync(this.home, { recursive: true, mode: 0o700 });
    if (!this.env.BWA_KEY && !fs.existsSync(this.#path('key'))) {
      fs.writeFileSync(this.#path('key'), `${b64u(newSeed())}\n`, { mode: 0o600 });
    }
    await this.storage.transaction((records) => setUp(records, self));
  }

  /** The private key: from $BWA_KEY when set, otherwise from the key file. */
  seed() {
    const text = this.env.BWA_KEY ?? fs.readFileSync(this.#path('key'), 'utf8');
    const seed = unb64u(text.trim());
    if (seed.length !== 32) throw new UsageError('The private key must be 32 bytes, base64url encoded.');
    return seed;
  }

  /**
   * Runs `change(records)` with the home locked, and saves what it wrote when it returns.
   * Several processes can share one home: each waits its turn.
   */
  async transaction(change) {
    if (!this.exists()) throw new UsageError(`No agent in ${this.home}. Run "bwa init" first.`);
    return this.storage.transaction(async (records) => {
      await this.#convert();
      return change(records);
    });
  }

  /**
   * Runs `change(records)` to read only. On a home written by an earlier release, which no command
   * has converted yet, it reads the records from that release's state.json, in memory, and leaves
   * the home as it is: the conversion is left to a command that writes.
   */
  async reading(change) {
    if (!this.exists()) throw new UsageError(`No agent in ${this.home}. Run "bwa init" first.`);
    const old = this.#path('state.json');
    if (fs.existsSync(this.#path('self.json')) || !fs.existsSync(old)) return this.transaction(change);
    const records = new MemoryStorage();
    await importState(records, JSON.parse(fs.readFileSync(old, 'utf8')));
    return records.transaction(change);
  }

  /**
   * Converts a home written by an earlier release, once, while the home is locked. The records
   * go straight to disk, self.json last, and only then is the old file renamed to state.json.old.
   * A conversion that stops half way is therefore simply done again.
   */
  async #convert() {
    const old = this.#path('state.json');
    if (fs.existsSync(this.#path('self.json')) || !fs.existsSync(old)) return;
    await importState(this.storage, JSON.parse(fs.readFileSync(old, 'utf8')));
    fs.renameSync(old, `${old}.old`);
  }

  /**
   * Appends one line to the audit log. An envelope received and not taken is logged as a summary
   * of a fixed size: whoever sends it, it adds little to the log. The rest is logged in full.
   * Past LOG_BYTES the log is moved to log.1.jsonl, in place of the one before, and begun again.
   */
  log(direction, envelope, outcome) {
    const at = new Date().toISOString();
    const taken = direction !== 'received' || outcome.result === 'ok';
    const entry = taken ? { at, direction, ...outcome, envelope }
      : { at, direction, result: outcome.result, reason: String(outcome.reason ?? '').slice(0, SUMMARY_TEXT), ...summary(envelope) };
    const line = `${JSON.stringify(entry)}\n`;
    const file = this.#path('log.jsonl');
    const bytes = Buffer.byteLength(line);
    // Most lines find room, and are appended without a lock.
    const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
    if (size !== undefined && size + bytes > LOG_BYTES) this.rotateLog(bytes);
    fs.appendFileSync(file, line, { mode: 0o600 });
  }

  /**
   * Moves log.jsonl to log.1.jsonl, in place of the one before, when it has no room for `bytes`
   * more. Several processes can share one home, so it is done under a lock of its own, log.lock,
   * and the size is looked at again under it: a log that another process has already moved and
   * begun again has room, and stays where it is. Only a log over the limit is ever moved. While
   * another process holds the lock it does nothing, since that process is moving the log: the
   * line then goes into whichever file is log.jsonl when it is appended, and none is lost.
   * Synchronous, and apart from the lock of the records, so that `log` can run anywhere.
   * Returns whether it moved the log.
   */
  rotateLog(bytes) {
    const file = this.#path('log.jsonl');
    const lock = this.#path('log.lock');
    if (!takeLock(lock)) return false;
    try {
      const size = fs.statSync(file, { throwIfNoEntry: false })?.size;
      if (size === undefined || size + bytes <= LOG_BYTES) return false;
      fs.renameSync(file, this.#path('log.1.jsonl'));
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    } finally {
      try {
        fs.rmdirSync(lock);
      } catch {
        // Gone already, or cannot be removed: either way the line is still appended.
      }
    }
  }

  /**
   * Every line of the audit log that holds an envelope, oldest first, as written: those of
   * log.1.jsonl, then those of log.jsonl. It reads one line at a time and never a whole file. A
   * line that cannot be read, such as one cut short when the disk was full, is left out, and so is
   * the summary of an envelope not taken. No log yet is an empty one.
   */
  async *readLog() {
    // Both files are opened before either is read, log.jsonl first: what is read is then one pair
    // of generations, even when the log is moved meanwhile. A move between the two openings makes
    // both the same file, which is then read once, as the earlier one.
    const open = async (name) => {
      const stream = fs.createReadStream(this.#path(name), { encoding: 'utf8' });
      try {
        await new Promise((resolve, reject) => stream.once('open', resolve).once('error', reject));
      } catch (error) {
        stream.destroy();
        if (error.code === 'ENOENT') return undefined;
        throw error;
      }
      return stream;
    };
    const streams = [];
    try {
      const current = await open('log.jsonl');
      streams.push(current);
      const earlier = await open('log.1.jsonl');
      streams.push(earlier);
      const same = (a, b) => {
        const [x, y] = [fs.fstatSync(a.fd), fs.fstatSync(b.fd)];
        return x.dev === y.dev && x.ino === y.ino;
      };
      const order = current && earlier && same(current, earlier) ? [earlier] : [earlier, current];
      for (const stream of order) {
        if (!stream) continue;
        for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) {
          let entry;
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          if (entry && typeof entry === 'object' && entry.envelope && typeof entry.envelope === 'object') yield entry;
        }
      }
    } finally {
      for (const stream of streams) stream?.destroy();
    }
  }

  /** Saves a received file under a name that cannot escape the files directory. */
  saveFile(hash, filename, bytes) {
    const safe = path.basename(filename).replace(/[^\w.-]/g, '_').slice(-80) || 'file';
    const target = this.#path('files', `${hash.slice(0, 12)}-${safe}`);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    fs.writeFileSync(target, bytes, { mode: 0o600 });
    return target;
  }
}
