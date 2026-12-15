// Keyed records, the only way the engine keeps anything. Two implementations: files on disk,
// and memory for tests. Both offer the same small, asynchronous interface:
//
//   get(key)       the record, or undefined
//   put(key, value)
//   delete(key)
//   list(folder)   the names directly inside a folder: records and sub-folders, sorted
//   transaction(change)
//                  runs `change(records)` while no other transaction runs, and applies its
//                  writes together when it returns. If it throws, nothing is written.
//
// A key is a path such as "links/<agent id>/link". A record is any JSON value. Because every
// operation is asynchronous, a database can take the place of the files without touching the engine.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';

const LOCK_WAIT_MS = 15_000;
const LOCK_STALE_MS = 60_000;

/**
 * The writes of one transaction, held back until it ends. Reads see them at once. Over the records
 * of a transaction, it is also a view whose writes are never saved unless it is committed.
 */
export class Batch {
  #storage;
  #writes = new Map(); // key -> a copy of the value, or undefined for a delete

  constructor(storage) {
    this.#storage = storage;
  }

  async get(key) {
    if (this.#writes.has(key)) return structuredClone(this.#writes.get(key));
    return this.#storage.get(key);
  }

  async put(key, value) {
    this.#writes.set(key, structuredClone(value));
  }

  async delete(key) {
    this.#writes.set(key, undefined);
  }

  /** Includes records written in this transaction. A deleted record drops out, its folder does not. */
  async list(folder) {
    const names = new Set(await this.#storage.list(folder));
    const prefix = `${folder}/`;
    for (const [key, value] of this.#writes) {
      if (!key.startsWith(prefix)) continue;
      const [name, ...rest] = key.slice(prefix.length).split('/');
      if (value !== undefined) names.add(name);
      else if (!rest.length) names.delete(name);
    }
    return [...names].sort();
  }

  async commit() {
    for (const [key, value] of this.#writes) {
      if (value === undefined) await this.#storage.delete(key);
      else await this.#storage.put(key, value);
    }
  }
}

/** Records in memory. For tests, and for anyone who keeps state elsewhere. */
export class MemoryStorage {
  #records = new Map();
  #queue = Promise.resolve();

  async get(key) {
    return structuredClone(this.#records.get(key));
  }

  async put(key, value) {
    this.#records.set(key, structuredClone(value));
  }

  async delete(key) {
    this.#records.delete(key);
  }

  async list(folder) {
    const prefix = `${folder}/`;
    const names = new Set([...this.#records.keys()].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length).split('/')[0]));
    return [...names].sort();
  }

  transaction(change) {
    const run = this.#queue.then(async () => {
      const batch = new Batch(this);
      const result = await change(batch);
      await batch.commit();
      return result;
    });
    this.#queue = run.catch(() => {});
    return run;
  }
}

// A folder name may not start with a dot, so no key can climb out of the root. A record's own
// name may, because ".json" is always added to it.
const FOLDER_NAME = /^[\w-][\w.-]*$/;
const RECORD_NAME = /^[\w.-]+$/;

/**
 * Records as files: the key "links/X/link" is the file links/X/link.json under `root`.
 * Each write replaces a whole file at once, so a reader never sees half a record.
 * Transactions take a lock on the whole folder, which several processes respect.
 */
export class FileStorage {
  constructor(root) {
    this.root = root;
  }

  #file(key) {
    const parts = key.split('/');
    const name = parts.pop();
    if (!RECORD_NAME.test(name) || !parts.every((part) => FOLDER_NAME.test(part))) throw new Error(`Bad record key "${key}".`);
    return path.join(this.root, ...parts, `${name}.json`);
  }

  #folder(folder) {
    const parts = folder.split('/').filter(Boolean);
    if (!parts.every((part) => FOLDER_NAME.test(part))) throw new Error(`Bad folder "${folder}".`);
    return path.join(this.root, ...parts);
  }

  async get(key) {
    try {
      return JSON.parse(await fs.promises.readFile(this.#file(key), 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  async put(key, value) {
    const file = this.#file(key);
    await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temporary = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    await fs.promises.writeFile(temporary, `${JSON.stringify(value, null, 1)}\n`, { mode: 0o600 });
    await fs.promises.rename(temporary, file);
  }

  /** Deletes a record, and the folders it leaves empty. */
  async delete(key) {
    const file = this.#file(key);
    await fs.promises.rm(file, { force: true });
    for (let folder = path.dirname(file); folder.length > this.root.length; folder = path.dirname(folder)) {
      try {
        await fs.promises.rmdir(folder);
      } catch {
        break; // not empty, which is the usual case
      }
    }
  }

  async list(folder) {
    let entries;
    try {
      entries = await fs.promises.readdir(this.#folder(folder), { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    return entries
      .map((entry) => (entry.isDirectory() ? entry.name : /^(.+)\.json$/.exec(entry.name)?.[1]))
      .filter(Boolean)
      .sort();
  }

  async transaction(change) {
    await this.#lock();
    try {
      const batch = new Batch(this);
      const result = await change(batch);
      await batch.commit();
      return result;
    } finally {
      fs.rmdirSync(path.join(this.root, 'lock'));
    }
  }

  async #lock() {
    const lock = path.join(this.root, 'lock');
    for (const started = Date.now(); ;) {
      try {
        return fs.mkdirSync(lock);
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
      }
      const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > LOCK_STALE_MS) fs.rmSync(lock, { recursive: true, force: true });
      else if (Date.now() - started > LOCK_WAIT_MS) throw new Error(`Could not lock ${this.root}.`);
      else await sleep(25);
    }
  }
}
