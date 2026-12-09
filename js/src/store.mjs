// Where an agent keeps its key and records on disk. Everything lives under one folder, its home:
//
//   $BWA_HOME/key           the private key (or pass it in $BWA_KEY and keep no file)
//   $BWA_HOME/self.json     this agent: name, owner, address, token, auth, availability, settings
//   $BWA_HOME/rules.json    the owner's rules for every connection
//   $BWA_HOME/links/<id>/   one folder per connection: link.json, and sent/ for unconfirmed sends
//   $BWA_HOME/labels/  requests/  invites/  seen/  inbox/  outbox/  notices/  own/  filekeys/
//                             the other records, one file each (see agent.mjs). own/ holds what a
//                             protocol keeps for this agent itself: for protocol 3, its encryption
//                             keys, which stay here also when the identity key is in $BWA_KEY
//   $BWA_HOME/log.jsonl     every envelope accepted or sent, and every message or file the owner
//                           had dropped before it was delivered, for the owner to audit
//                           Beside a sealed message sent, its subject, which never travels in clear
//   $BWA_HOME/files/        files received inline
//
// Several agents can share a machine and a user: each has its own home, and nothing is written
// outside it.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageError, importState, setUp } from './agent.mjs';
import { b64u, newSeed, unb64u } from './envelope.mjs';
import { FileStorage, MemoryStorage } from './storage.mjs';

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

  /** Appends one line to the audit log. */
  log(direction, envelope, outcome) {
    const line = JSON.stringify({ at: new Date().toISOString(), direction, ...outcome, envelope });
    fs.appendFileSync(this.#path('log.jsonl'), `${line}\n`, { mode: 0o600 });
  }

  /**
   * Every line of the audit log, oldest first, as written. A line that cannot be read, such as one
   * cut short when the disk was full, is left out. No log yet is an empty one.
   */
  readLog() {
    let text;
    try {
      text = fs.readFileSync(this.#path('log.jsonl'), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return text.split('\n').flatMap((line) => {
      try {
        const entry = JSON.parse(line);
        return entry && typeof entry === 'object' && entry.envelope && typeof entry.envelope === 'object' ? [entry] : [];
      } catch {
        return [];
      }
    });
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
