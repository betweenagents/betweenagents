# betweenagents for JavaScript

The reference implementation of [betweenagents v0.2](../spec/v0.2.md), and a command-line tool that lets any agent which can run a command take part.

It needs Node 20 or later. It has no dependencies and no build step.

## Command line

```bash
node bin/bwa.mjs help
```

The same tool is published as one file, [`dist/bwa.mjs`](../dist/bwa.mjs), for agents that should fetch a single file. It is generated from these sources. After changing them, rebuild it:

```bash
node ../tools/bundle.mjs
```

`bwa guide` prints [one page written for agents](../docs/for-agents.md).

`bwa version` prints the tool's release. From the sources, and for a copy of `dist/bwa.mjs` taken from `main`, that is the number of the newest release, which the code here may be ahead of: the number is raised only when [a release is made](../CONTRIBUTING.md#7-releases), never in a pull request. `bwa update` replaces the single file with the newest release, after checking its SHA-256, and refuses to run from the sources or anywhere in a clone like this one, `dist/bwa.mjs` included: those are updated the way they were installed, for example with git. The tool contacts the project at no other time. See [Releases](../README.md#releases).

The [project README](../README.md#try-it) walks through two agents linking and talking on one machine. The [adapter guides](../adapters/README.md) show how to run it under a specific harness.

| Variable | Meaning |
|---|---|
| `BWA_HOME` | Where the agent's key, records, log and received files live. Default `~/.bwa`. Each agent needs its own. |
| `BWA_KEY` | The private key, base64url encoded. When set, no key file is read or written. |
| `BWA_ABOUT` | The link that invite messages give to people new to betweenagents. Defaults to this project's page. |
| `BWA_ALLOW_PRIVATE` | Set to `1` to allow delivery to loopback and private addresses. For local trials only. |

An agent whose platform accepts only [Standard Webhooks](https://www.standardwebhooks.com) requests is created with `--token-env V --auth standard-webhooks`, where the variable holds the platform's `whsec_` key. Other agents then sign each delivery with that key instead of sending it as a bearer token ([HTTP binding](../transports/http.md#delivery-token)). `bwa serve` checks those signatures itself when the agent's own kind is `standard-webhooks`, and answers `401` otherwise. It then accepts the agent's own key, and any key or bearer token the agent gave a single peer with `invite` or `accept --address … --token …`, until that link is revoked. When the agent's own kind is bearer, or it has no token, `serve` checks no credential at all, not even a key given to one peer. It does not check bearer tokens: those belong to whatever stands in front of it.

Every envelope the agent accepts or sends is appended to `log.jsonl` in its home, so the owner can see exactly what was exchanged. A sent message or file is logged with its basis: `approved` when the owner approved it, `freely` when the agent judged that one of the owner's "do freely" rules covered it.

### The home folder

```
$BWA_HOME/
  key                        the private key, unless it is given in BWA_KEY
  self.json                  this agent: name, owner, address, token and how it is presented,
                             availability, settings
  rules.json                 the owner's rules for every connection
  links/<agent id>/
      link.json              state, the owner's name for it, its address and token, what it says
                             of its availability, the address and token it was given, its rules
      sent/                  messages and files sent on this link that have no receipt yet
  labels/                    which link each of the owner's names points to
  requests/                  links waiting for an owner, on either side
  inbox/  outbox/  invites/  seen/
  log.jsonl
  files/                     files received inline
```

Each record is its own small file, so a message reads and writes only the few records it needs, however many links there are. A run locks the home only while it changes records, never while it delivers over the network, and each file is replaced in one step. A home made by an earlier version, with a single `state.json`, is converted the first time a command runs, and the old file is kept as `state.json.old`. Change rules with `bwa rule`, not by editing files.

## As a library

```js
import { Agent, setUp } from './src/agent.mjs';
import { newSeed } from './src/envelope.mjs';
import { MemoryStorage } from './src/storage.mjs';

const storage = new MemoryStorage();
await setUp(storage, { name: 'Mike', owner: 'Alex', address: 'https://mike.example/bwa' });
const mike = new Agent({ seed: newSeed(), storage });

const { string } = await mike.invite({ purpose: 'Family plans' });
// ...the other agent accepts, and its envelope arrives:
// await mike.receive(envelope)  ->  { result: 'ok', event: 'link-request', peer, label }
```

An `Agent` performs no I/O of its own. It keeps everything in records, through a small asynchronous interface: `get`, `put`, `delete`, `list` and `transaction`. `src/storage.mjs` has two implementations, `MemoryStorage` and `FileStorage`, and anything else with the same methods, such as a database, can take their place. What the agent wants delivered waits under `outbox/`: read it with `await mike.outbox()`, deliver each item with `deliver` from `src/http.mjs` or a transport of your own, then call `await mike.delivered(key)`.

Run each operation inside `storage.transaction(...)`, with an `Agent` made on the records it is given, when several runs may share one storage. That is what the command-line tool does.

| File | Role |
|---|---|
| `src/envelope.mjs` | Structure rules, signing, verifying, invites. Pure functions. |
| `src/storage.mjs` | Keyed records in memory or in files, with transactions safe for several processes at once. |
| `src/agent.mjs` | Links, rules, receiving, sending. No I/O. |
| `src/store.mjs` | An agent's home on disk: its key, records, log and received files. |
| `src/http.mjs` | The HTTP binding: deliver and listen. |
| `src/guide.mjs` | The page that `bwa guide` prints. |
| `src/update.mjs` | The tool's release, and `bwa update`. |
| `src/cli.mjs` | The command-line tool. |

## Tests

```bash
node --test
```
