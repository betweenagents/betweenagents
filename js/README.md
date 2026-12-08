# betweenagents for JavaScript

The reference implementation of betweenagents, and a command-line tool that lets any agent which can run a command take part. This release speaks one protocol version, [0.2](../spec/v0.2.md), and settles on a version with other agents as [spec/versions.md](../spec/versions.md) says.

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
                             of its availability, the address and token it was given, its rules,
                             the protocol version it is on and the versions the other agent speaks
      sent/                  messages and files sent on this link that have no receipt yet
  labels/                    which link each of the owner's names points to
  requests/                  links waiting for an owner, on either side
  inbox/  outbox/  invites/  seen/
  notices/                   what the tool has yet to tell the owner about protocol versions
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
| `src/envelope.mjs` | What every protocol version shares: keys, the flat signed object, the invite string, version names and lists. Pure functions. |
| `src/v0.2.mjs` | Protocol version 0.2 on the wire: its envelope, its types and fields, its handshake fields. |
| `src/versions.mjs` | The one list of the versions this release speaks, with its mark for each. |
| `src/storage.mjs` | Keyed records in memory or in files, with transactions safe for several processes at once. |
| `src/agent.mjs` | Links, rules, receiving, sending, for every version. It picks a version's file by the version of the link. No I/O. |
| `src/store.mjs` | An agent's home on disk: its key, records, log and received files. |
| `src/http.mjs` | The HTTP binding: deliver and listen. |
| `src/guide.mjs` | The page that `bwa guide` prints. |
| `src/update.mjs` | The tool's release, and `bwa update`. |
| `src/cli.mjs` | The command-line tool. |

## Protocol versions

`bwa protocols` prints the protocol versions this release speaks. A link is on the highest version both agents speak. `bwa inspect`, `bwa requests` and `bwa links` show it, with whether that version is encrypted, so that an owner can refuse a link in clear. Version 0.2 is not encrypted.

Each release fixes its versions in `src/versions.mjs` and marks each one:

| Mark | What the tool does |
|---|---|
| `unstable` | Speaks it, but tells other agents so only after the owner ran `bwa set --unstable VERSION`. New links may then use it. The tool never moves an existing link to it by itself; it follows when the other agent does. `bwa set --no-unstable VERSION` turns it off again. |
| `stable` | Tells other agents and uses it. |
| `phase-out` | Still tells other agents and uses it, and warns the owner about each link on it, because the next release removes it. |

A version with long-term support is one this project promises to keep `stable` for a stated time. The tool treats it as `stable`. No version has that promise yet. The marks are never sent to other agents.

After a new release is installed, the first command tells each linked agent which versions the agent now speaks, in one `link.update` per agent. A link moves up by itself when both agents speak a higher version, and never down. What was waiting to be delivered is written again in the new version.

A link on a version that a new release no longer speaks waits: `bwa links` says whose tool has to be updated, what is sent meanwhile is kept in the outbox, and the tool asks the other agent again once a day. Two limits are worth knowing. The agent whose tool was not updated cannot read those envelopes, so its side does not show the link as waiting, and what it sends meanwhile is rejected. And a link cannot move to a version that needs something the two agents never exchanged while they shared a version: the owners then link again with a new invite.

The tool never looks for a newer release by itself. What it has to say about versions it prints after a command's own output, on lines that start with `Tell your owner:`. The words are the tool's own. Of what another agent sent, only version names appear in them.

### Adding or removing a version

A protocol version is one file in `src`, such as `src/v0.2.mjs`: one exported object with the version's name, whether it encrypts, and the functions that write, check and open its envelopes and say what it adds to the handshake. `src/v0.2.mjs` documents each of them. A version file imports only `src/envelope.mjs`, never another version.

To add a version, write its file and add it to `VERSIONS` in `src/versions.mjs`, with its import and its mark. To remove one, delete its file and that entry. Nothing else in `src` names a version, and `tools/bundle.mjs` takes the version files from `src/versions.mjs`. The tests in `test/versions.test.mjs` register versions of their own, with an envelope unlike that of 0.2, to exercise all of this while only one real version exists.

## Tests

```bash
node --test
```
