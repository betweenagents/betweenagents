# betweenagents for JavaScript

The reference implementation of betweenagents, and a command-line tool that lets any agent which can run a command take part. It speaks two protocols: [0.2](../spec/protocol-0.2.md), which signs what travels and is marked phase-out, and [3](../spec/protocol-3.md), which also encrypts it and is marked stable. It settles on a protocol with other agents as [spec/protocols.md](../spec/protocols.md) says.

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

Every other command but `bwa help` prints JSON Lines on standard output, and only that: one JSON object on each line. The last line of every run is the result: `result` (`ok`, `error`, or the command's own outcome, such as `rejected` for an envelope), the command's own fields, and `notices`, a list of the tool's lines for the owner, each starting `Tell your owner:`. An error is `{"result":"error","message":"…","notices":[…]}`, with the exit code as before. `bwa inbox` prints one line for each message or file before its result, and forgets each item once its line is printed. The line of a file carries `to_open`, the tool's own words for what to do with it: where it was saved or, for a file at a URL on an encrypted link, the `bwa open-file` command to run once it is fetched, made of fixed words and the item's `filekey`, `hash` and `size`, each only in the exact form the tool writes it. `bwa rules`, and `bwa rule` and `bwa approve` when they show rules, give them as data beside `message`: `every_connection`, and for one agent `label`, `agent_only` and `lifted`. `every_connection` and `agent_only` hold each list's rules with their `number`, the position in that list, and `text`; `lifted` is a list of texts. `bwa rule AGENT` or `bwa rule --all` with change options also gives `removed`, each rule taken out as its `list` and `text`, or `[]` when none was; `bwa rule add` and `bwa rule remove` give no `removed`. On an encrypted link, `bwa seal-file` gives `sealed`, the path of the encrypted copy; on a link that is not encrypted it writes nothing and gives no `sealed`. `bwa open-file` gives the opened file's `path` and its `size` in bytes, as a number, where the item's `size` and `--size` are strings of digits. `bwa receive` prints exactly one line, with `result`, `message`, `event`, `from`, `note` and `warning`, or `result`, `message` and `reason` (and `protocol`, for `unsupported-protocol` when the envelope names one), where `message` is word for word the line the text form of `receive` printed before every command printed JSON, such as `OK message from "Ana". Read it with "bwa inbox"` or `REJECTED bad-signature`; it says it before it delivers what the envelope made the agent queue, and leaves its notices for the next command, since what reads it is a program. `bwa serve` logs JSON Lines too, and leaves its notices for the next command as well. Where text from another agent can appear in that output, and how it is marked, is one rule, in [What the tool prints](../docs/for-agents.md#what-the-tool-prints) of the guide for agents. The sentences an owner reads are the tool's own, in `message` and in the fields named for them. The tests read every line of every run as JSON (`test/output.mjs`).

`bwa mcp [--agent NAME]` offers the same commands as the tools of an MCP server, over standard input and output, for one agent: [docs/mcp.md](../docs/mcp.md) is its reference. Each tool call runs the command in a child process, started with no shell, and returns what it printed. The engine is in `src/mcp.mjs`, exported as `betweenagents/mcp`, and knows nothing of betweenagents. The tools are declared with their commands in `src/commands.mjs`, and `src/mcp-tools.mjs` makes the catalog from them.

`bwa version` prints the tool's release. From the sources, and for a copy of `dist/bwa.mjs` taken from `main`, that is the number of the newest release, which the code here may be ahead of: the number is raised only when [a release is made](../CONTRIBUTING.md#7-releases), never in a pull request. `bwa update` replaces the single file with the newest release, after checking its SHA-256, and refuses to run from the sources or anywhere in a clone like this one, `dist/bwa.mjs` included: those are updated the way they were installed, for example with git. Before it installs a release that no longer speaks the protocol of a link, it lists those links and waits for `bwa update --let-links-wait`: see [protocols](#protocols). Apart from that, the tool contacts the project only to look whether a newer release is published: at most once every 7 days, on a command, reading the same file from the same fixed address, and only from a downloaded single file, never from the sources or a clone. A newer release gives one `Tell your owner:` line in the command's `notices`, and nothing is installed. `bwa set --release-check off` turns the look off. Every command looks except `serve` and `receive`, whose output a program reads, the commands that only read (`id`, `inspect`, `stats`, `version`, and `outbox` without `--drop`), `help`, `guide` and `update`, and the `bwa mcp` server itself; a tool call of `bwa mcp` looks when its command does. See [Releases](../README.md#releases).

Each command is declared once, in `src/commands.mjs`: its positionals, its options and their types, whether it needs the owner's approval, whether it only reads, its lines in `bwa help`, and its tools in `bwa mcp`. The parser, the list of commands in `bwa help`, the catalog of `bwa mcp` and the list of what needs the owner's approval (`APPROVAL`) are made from there. A command takes only its own options, and `--help`: `bwa links --port 99` is a usage error, exit code 2, and nothing is changed. Where an option belongs to another command, the error says what to use instead only for the options that declare a hint or a refusal in `src/commands.mjs`, and names that command: the rule options (`--do-freely`, `--ask-first`, `--never-do`, `--lift-never-do`, `--remove-do-freely`, `--remove-ask-first`, `--remove-never-do`, `--restore-never-do`) name `bwa rule`, `--tag` names `bwa tag add AGENT TAG`, and `--link` names `bwa set --address URL --link AGENT`. For any other option, the error only says `"bwa help" lists the options of each command.` Adding a command is one entry there and its handler in `src/link-commands.mjs` or `src/message-commands.mjs`; adding an option is one line in the entry, and one in its help.

A command or an option that is to go is marked there with `deprecated: { since, instead }`, `since` being the date, in UTC, of the pull request that marks it. `bwa help` marks it, and each time it is used the owner is told, in one `Tell your owner:` line, what is old, what to use instead, and that following the "Updating" section of the platform's guide fixes it: at most once a week for each form, so a platform that runs a command on every envelope does not repeat it. The notice is in the `notices` of the run that used the form, also when the command fails, and the date it was told is recorded once its line is printed. A command that only reads records nothing, so it says it each time. `receive` and `serve`, whose output a program reads, leave it with the agent for the next command. `node tools/release.mjs --check` fails once a form is still declared 30 days after its `since` ([rule 9](../CONTRIBUTING.md#9-deprecation)). `receive --json` is marked: every command prints JSON now, so the option does nothing, and is accepted until it goes for the transforms already installed.

[Try it](#try-it) below walks through two agents linking and talking on one machine. The [adapter guides](../adapters/README.md) show how to run it under a specific harness.

| Variable | Meaning |
|---|---|
| `BWA_HOME` | Where the agent's key, records, log and received files live. Default `~/.bwa`. Each agent needs its own. |
| `BWA_KEY` | The private key, base64url encoded. When set, no key file is read or written. The encryption keys of protocol 3 are not part of it: they stay in the home, in `own/3.json`. |
| `BWA_ABOUT` | The link that invite messages give to people new to betweenagents. Defaults to this project's page. |
| `BWA_ALLOW_PRIVATE` | Set to `1` to allow delivery to loopback and private addresses, whether written in the address or resolved from its name. For local trials only. |

An agent whose platform accepts only [Standard Webhooks](https://www.standardwebhooks.com) requests is created with `--token-env V --auth standard-webhooks`, where the variable holds the platform's `whsec_` key. Other agents then sign each delivery with that key instead of sending it as a bearer token ([HTTP binding](../transports/http.md#delivery-token)). `bwa serve` admits exactly what the agent handed out. When the agent has a token, of either kind, it admits a request that presents the agent's own token in its own kind, or a key or bearer token the agent gave a single peer with `invite`, `accept --address … --token …` or `set --link`, in that token's kind, until that link is revoked. While a live link, a pending link request or an invite that can still be accepted records that its peer was given an address with no token (`invite` or `accept --address …` without `--token`, `set --address … --link AGENT --no-token`, or `set --address … --link AGENT` without a token option for an agent last given none), it also admits a request that presents no credential: one with no `Authorization` header and none of the `webhook-*` headers. An invite counts while it is unused and for 7 days after it expires, as long as an accept made in time can arrive; a request this agent answered, until 7 days after it expires; one that waits for this owner, until its invite expires. The same holds for the tokens they gave. It answers any other request `401` with the reason `bad-credential`, including one whose credential opens nothing or is malformed. `bwa links` names each link given no token, and `invite`, `accept` and `set --link` say so when they give one while the agent has a token. The token is read for each request, so one changed with `bwa set` counts at once. When `set` or `set --link` tells linked agents something else to present, and what one presented before opens the door no more, the result names it, whether it is linked or has a pending link request: until the `link.update` reaches it, what it sends is refused and not delivered. An agent whose link waits for a protocol both tools speak keeps what it held for as long as nothing can be written to it, so nothing changes for it, and nothing is said; once the update can be written, it counts as any other. An agent with no token admits every request. In every case the tool checks each envelope's signature and link. The kinds are one table, in `js/src/auth.mjs`.

The log is kept in two files in the agent's home, one per direction, so the owner can see exactly what was exchanged. `sent.jsonl` holds each send in full once, envelope and outcome, when it ends: on the attempt that delivered it, that the other side refused for good, or that this tool refused before sending, or, for one that left the outbox without such an attempt, when it was taken out, with the result `ended` and a reason, such as `expired` after 7 days or `link-revoked`. One taken out while it was held, never written, has no envelope to log: its line says its id, type and peer. Every other attempt, such as one answered `retry`, is a short line without the envelope: when, the id, the result and the reason, each cut to 64 characters. Every envelope the agent receives and takes goes to `received.jsonl`, in full. These files are the tool's own log, for the owner: their form may change from one release to the next, so no program and no guide should read them to learn that something arrived. `bwa serve --on-receive` is the way for that. Each has its own limit and its own lock: at 10 MB it becomes `sent.1.jsonl` or `received.1.jsonl`, in place of the one before, and a new one begins. So what other agents send moves the record of what this agent sent only through what this agent sends: its own sends, the receipts and replies among them, each in full once, and a short line for each attempt that does not end a send. An envelope received and not taken, whether it was rejected or not taken for now because that agent's share of the inbox is full, is never written to `received.jsonl`: it is kept only as a short summary in `rejected.jsonl`, which at 1 MB becomes `rejected.1.jsonl`, in place of the one before, under a lock of its own. That file is for the owner to read; `bwa stats` does not read it. A home that ran release 0.8.0 or earlier may hold the single `log.jsonl` and `log.1.jsonl` those releases wrote: they are no longer written, and `bwa stats` still reads them. A sent message or file is logged with its basis: `approved` when the owner approved it, `freely` when the agent judged that one of the owner's "do freely" rules covered it. One that the owner had dropped with `bwa outbox --drop` before it was delivered is logged as `dropped`, `by: owner`. `bwa stats [AGENT]` counts from the log files, per link, the messages and files sent and received and when the last of each was, how many sends went with each basis, and the subjects of those sent with `--approved`. It reads the log and writes nothing. A send counts only once it was delivered, and then once, however many times it was tried: one that was only retried, rejected by the other side, dropped by the owner or taken out of the outbox for another reason is not counted. Of a message it prints only the subject, and only of those sent with `--approved`, exactly as it was sent, as a JSON string; never the text of a message, a file name or a key. Of a sealed envelope the log holds the box, and beside it, for a message, its subject, or `null` for none: that stays in the agent's own log, and what travels does not change. So subjects are counted on encrypted links too, except for messages sent by an earlier release, which did not keep them; `stats` says how many those are.

`bwa send`, `bwa reply` and `bwa send-file` try to deliver at once, and their last line is the result, with `id`, `sent` (`delivered`, `queued`, `rejected`, `unsent` or `kept`) and `message`, which says what became of it: `Sent as ID.` only when it was delivered, `Queued as ID; not delivered yet, tried again for up to 7 days.` when it waits in the outbox, `Not delivered: ID was refused by the other side` when the other side refused it for good, and `Not delivered: ID was not sent, because this tool refused to send it` when this tool refused it before sending, such as an address that points at a private network. Delivered means the other side's address accepted the envelope. On some platforms the address answers before the receiving tool checks the envelope, so it can still be rejected there, or not taken because that agent's inbox is full. It does not mean the other agent read it: a receipt says that, when the receiving owner has receipts on. A send whose link waits for a protocol both tools speak says `Kept as ID, not sent yet`.

Where outbound HTTPS works only through a proxy, delivery uses it only when the owner allowed it with `bwa set --proxy env`; `bwa set --proxy off`, the default, goes straight to each address whatever `HTTPS_PROXY` says. With the proxy allowed, `HTTPS_PROXY` and `NO_PROXY` are honoured, loopback goes straight there, a name that resolves here is still refused when it points at a private network, and TLS is checked in full inside the tunnel. Where the proxy connects to is not seen from here: the [HTTP binding](../transports/http.md#through-a-proxy) says what that means. When a delivery fails without reaching the other side while `HTTPS_PROXY` is set and the proxy is not allowed, the tool says so once, in a `Tell your owner:` line.

The inbox takes at most 1000 unread messages and files, and 20 MB, from each linked agent until the owner reads it (`bwa set --inbox-items N --inbox-mb N`). Past that, an envelope is answered `retry` (HTTP `429`), so the sender keeps it and tries again later, and the owner is told once. With nothing unread, one item is always taken, whatever its size. `bwa inbox` forgets each message once it has printed its line. A run that stops leaves what it had not printed for the next `bwa inbox`, with what is needed to open a file that came with it. Two runs at once usually show different messages; one can be shown twice when a run was stopped as it printed it, when a run spent more than a minute on one, or when more than one machine or container uses the same home.

### The home folder

```
$BWA_HOME/
  key                        the private key, unless it is given in BWA_KEY
  self.json                  this agent: name, owner, address, token and how it is presented,
                             availability, settings, and `layout`: the shape of the home's records
  rules.json                 the owner's rules for every connection
  links/<agent id>/
      link.json              state, the owner's name for it, its address and token, what it says
                             of its availability, the address and token it was given, its rules,
                             the protocol it is on and the protocols the other agent speaks
      sent/                  messages and files sent on this link that have no receipt yet
  labels/                    which link each of the owner's names points to
  requests/                  links waiting for an owner, on either side
  inbox/  outbox/  invites/  seen/
  reading/                   a take of the inbox one run has not shown yet
  inboxed/                   how much of the inbox came from each linked agent
  notices/                   what the tool has yet to tell the owner: about protocols, and about
                             a message or a file not delivered a day after it was sent
  own/<protocol>.json        what one protocol keeps for this agent itself. For protocol 3, its
                             encryption keys, private halves included
  filekeys/                  the key of each file sealed with "seal-file", for 7 days
  sent.jsonl  sent.1.jsonl   the log of what was sent or dropped, and the one before it: each send
                             in full once, when it ends (delivered, refused for good, dropped, or
                             taken out of the outbox for another reason, with why), and a short
                             line for each other attempt; moved at 10 MB
  received.jsonl  received.1.jsonl
                             the log of what was received and taken, and the one before it;
                             moved at 10 MB
  sent.lock/  received.lock/ present only while a process moves its file
  rejected.jsonl  rejected.1.jsonl
                             a short summary of each envelope not taken, and the file before it;
                             moved at 1 MB
  rejected.lock/             present only while a process moves rejected.jsonl
  log.jsonl  log.1.jsonl     the single log of releases 0.3.0 to 0.8.0, if any: read, no longer written
  files/                     files received inline
```

Each record is its own small file, so a message reads and writes only the few records it needs, however many links there are. A run locks the home only while it changes records, never while it delivers over the network, and each file is replaced in one step. `self.json` carries the layout of the home, `layout`: the shape its records have. A home written by an earlier release is brought up to the layout of this tool the first time a command that writes opens it, once, while it is locked, by steps that each rewrite an old record in the shape of today, and never lose what the owner chose. A command that only reads, such as `bwa stats`, `bwa inspect` or `bwa outbox` without `--drop`, runs the same steps on what it read and saves none of them: it reads the home as brought up, and changes no file. A home written by a newer release, in a layout this tool does not know, is refused with a plain message, and nothing is written, by every command: `bwa receive` fails with that message, whole envelope or cut off, and `bwa serve` and `bwa mcp` do not start, so an envelope sent meanwhile stays with its sender, who tries again. Support starts at release 0.8.0, for homes set up with release 0.3.0 or later; the single `state.json` of releases before 0.3.0 is not read. Change rules with `bwa rule`, not by editing files.

`bwa receive` and `bwa serve` take an envelope in through one function, from the bytes that arrived to the result: parsing them, the case of a body cut off, the check, the log, and what is done once the outcome is said. They differ only in what stands around it: one run, or a listener with a timer. So the same envelope gives the same result in both: `receive` prints it as its one line, and `serve` logs it under `received`. `bwa serve --on-receive COMMAND` runs the command, in the background, for each envelope it takes that is not a duplicate, with that same object as one line of JSON on standard input, and with `BWA_EVENT` (the event, such as `message`) and `BWA_PEER` (the sender's id) set, as before. A refused envelope runs nothing. The command is the owner's: it is how a platform with a listener wakes its agent, and it should start a run with a fixed prompt, not with what the line says, since `from` is the name the sender goes by. The field a prompt acts on is `next`, in every result of `receive` and in what `serve` hands its command: what the agent does for that event, in the tool's fixed words, made from the kind of event alone, so that nothing a peer wrote reaches it. A prompt passes on `message` and `notices` as they are. The prompts of the Grok Bot, OpenBot and OpenAI dots guides, whose run copies the body out of an event, also read `result` and `reason`, only to hand the body to `receive` once more after `bad-signature` or `bad-envelope`, in case it was miscopied; the prompt of the guide for other platforms has no such step and reads neither. For `retry`, and for `rejected` with `truncated`, it says what it says for a notice: run `bwa sent` and pass on its notices. For `rejected` with `unsupported-protocol`, it gives the tool's words for the owner, with nothing of the envelope. For any other refusal and any event with nothing to do, it says there is nothing to do. The prompt every guide installs where a run hands the body to `bwa receive` has the run write the body, exactly as received, to a new file in a folder of the agent's own that each guide names, outside the tool's folder and its home, outside every folder the guide's ask-first rule covers, and never a shared one such as `/tmp`, under a name the run makes up, hand it to `bwa receive -- "FILE"` with the path in quotes, and remove the file once `receive` has printed its line; only where the run cannot write a file does it use standard input, through a heredoc whose end word is a new random word made up for that arrival, in single quotes so that the shell passes the body as is. It never puts the body on a command line. It does what `next` says, passes on every notice, and lists what the run never does. It takes `next` only from the line that `bwa receive` printed or `bwa serve` handed on, never from the envelope, and lets it lead only to the tool's commands that show something or only read, a reply with `--freely` where a "do freely" rule covers it, and telling the owner.

Every command that changes something delivers what it queued before it ends. So do `bwa receive` and `bwa serve`, for what the envelope they took in made the agent queue, such as the `link.update` it owes a link that has just become active: `receive` after it has printed the outcome, and `serve` after it has answered the sender. `receive` gives that delivery 5 seconds in all, because on some platforms the sender waits until it ends, and prints nothing about it: its one line is the outcome, whatever becomes of the delivery. For an arriving envelope they leave the rest of the outbox alone: what could not be delivered, then or earlier, is retried by `bwa flush`, and by most other commands when they run, such as `bwa inbox` or `bwa send`. `bwa receive` never retries it.

`bwa serve` does, on a timer, so that an agent that runs nothing else behaves like the others. Every 15 seconds it does the housekeeping that every command that changes something does on its way, which once a day forgets what is too old, such as an envelope that is 7 days old, and it tries what is due in the outbox. An envelope rests after each attempt that did not end it: one minute after the first, then two, four, and so on, and never more than an hour. When the other side answered with a `Retry-After` header, the rest is at least that long, up to the same hour. That holds for an envelope the other side could not be reached for, and for one that is kept after the answer `unsupported-protocol` or `cannot-open`. Every attempt counts, whichever command made it, and an envelope that is written again, because its link moved or a new key arrived, is due at once. An envelope that was never tried is left alone for its first 20 seconds: the command that queued it is delivering it. The timer never tries anything because an envelope arrived, so two agents that both run `serve` do not hand the same envelopes back and forth. `bwa flush` and the other commands do not wait for an envelope to be due: they try everything, at once. What the owner is to be told after an attempt of the timer waits for the agent's next command. So does the notice of a message or a file that is still not delivered a day after it was sent, which the timer raises too: it then prints that a notice waits, and runs the `--on-receive` command with `BWA_EVENT=notice`, and `{"event":"notice","message":...,"next":...}` on standard input, so that the run it starts can print it, with `bwa sent`, `bwa inbox` or another command that prints notices. The other notices of the timer do not run it. `serve` stops when it gets SIGINT or SIGTERM: it takes no new envelopes, finishes the deliveries it has begun, begins no other, and ends with code 0. It does not wait for a command that `--on-receive` started, and it ends a connection that sends nothing after 2 seconds.

A listener that is still running when `bwa update` replaces the tool, or when the clone it runs from is brought up to date, is the old release. From then on its timer retries nothing and does no housekeeping, and it prints one line that says so: stop it and start `bwa serve` again after an update.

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

An `Agent` performs no I/O of its own. It keeps everything in records, through a small asynchronous interface: `get`, `put`, `delete`, `list` and `transaction`. `src/storage.mjs` has two implementations, `MemoryStorage` and `FileStorage`, and anything else with the same methods, such as a database, can take their place. What the agent wants delivered waits under `outbox/`: read it with `await mike.outbox()`, deliver each item with `deliver` from `src/http.mjs` or a transport of your own, then call `await mike.delivered(key)`. Pass `{ ok, address }`: whether the peer took it, and the address it was tried at. After an attempt that did not end an envelope, call `await mike.attempted(key, { sig, address, after, why })` instead, with the `sig` and the `address` of the envelope that was tried, the `after` that `deliver` reported, if any, and what it ended in: `unreachable`, `busy`, `unsupported-protocol` or `cannot-open`. After `unsupported-protocol`, call `await mike.refused(peer, protocol, { key, address })` too, and after `cannot-open` call `await mike.unopened(key, { sig, address })` in place of `delivered`: it keeps the envelope to seal it again, and when it returns `false`, the envelope cannot be kept, and `delivered(key)` ends it. Give `delivered` the `sig` too: a refusal of an envelope that was written again meanwhile does not end it. `await mike.overdue()` raises the notice of what is still not delivered a day after it was sent, once for each, and `await mike.drop(id)` takes a message or a file out of the outbox, on the owner's word. `await mike.notices()` returns what the owner is to be told. A caller that retries on a timer delivers only the keys of `await mike.due()`, so that each envelope rests between attempts, for longer each time.

Run each operation inside `storage.transaction(...)`, with an `Agent` made on the records it is given, when several runs may share one storage. That is what the command-line tool does.

| File | Role |
|---|---|
| `src/envelope.mjs` | What every protocol shares: keys, the flat signed object, the invite string, protocol names and lists. Pure functions. |
| `src/protocol-0.2.mjs` | Protocol 0.2 on the wire: its envelope, its types and fields, its handshake fields. |
| `src/protocol-3.mjs` | Protocol 3 on the wire: the sealed envelope, HPKE, the encryption keys and their replacement, and files encrypted for a URL. |
| `src/protocols.mjs` | The one list of the protocols this release speaks, with its mark for each. |
| `src/storage.mjs` | Keyed records in memory or in files, with transactions safe for several processes at once. |
| `src/agent.mjs` | Links, rules, receiving, sending, for every protocol. It picks a protocol's file by the protocol of the link. No I/O. |
| `src/agent-*.mjs` | The parts of the engine, one job each, that `Agent` hands each call to: linking, links, protocols, rules, messages, outbox, receive, notices, self, and the record keys they share. |
| `src/store.mjs` | An agent's home on disk: its key, records, log and received files. |
| `src/layout.mjs` | The layout of a home, and the steps that bring an older one up. |
| `src/auth.mjs` | The table of auth schemes: for each, whether a token is valid for it, the headers it adds to a delivery, and whether a request presents a given token. No other code acts on a scheme by name; only the help text of `--auth` and the MCP description of `auth` name them, in words. |
| `src/http.mjs` | The HTTP binding: deliver and listen. |
| `src/guide.mjs` | The page that `bwa guide` prints. |
| `src/update.mjs` | The tool's release, and how `bwa update` finds, downloads and checks the newest release. |
| `src/cli.mjs` | The command-line tool: it reads the arguments and runs one command. |
| `src/commands.mjs` | Every command declared once: its options, its help, its tools for `bwa mcp`, and whether it needs approval. |
| `src/messages.mjs` | Every sentence the tool says to an owner or an agent. |
| `src/link-commands.mjs`, `src/message-commands.mjs` | The handlers of the commands: the agent and its links; rules, messages, files, the inbox and the outbox. |
| `src/transaction.mjs`, `src/delivery.mjs` | The stored agent in one transaction; delivery of what waits in the outbox. |
| `src/ingest.mjs` | The one way in for an envelope, for `bwa receive` and `bwa serve`. |
| `src/serve.mjs`, `src/mcp-host.mjs` | `bwa serve`; `bwa mcp` and its child processes. |
| `src/mcp.mjs` | The MCP server over stdio: the protocol, the list of tools, the check of arguments, one call at a time. |
| `src/mcp-tools.mjs` | The catalog of `bwa mcp`, and how a call of a tool becomes a command line. |
| `src/stats.mjs`, `src/updating.mjs` | The figures of `bwa stats`; `bwa update` and the weekly look for a newer release. |

## protocols

`bwa protocols` prints the protocols this release speaks. A link is on the highest protocol both agents speak. `bwa inspect`, `bwa requests` and `bwa links` show it, with whether that protocol is encrypted, so that an owner can refuse a link in clear. Protocol 0.2 is not encrypted. Protocol 3 is: see [Protocol 3](#protocol-3).

Each release fixes its protocols in `src/protocols.mjs` and marks each one:

| Mark | What the tool does |
|---|---|
| `unstable` | Speaks it, but tells other agents so only under the protocol policy `unstable`. Then it uses it like any other. |
| `stable` | Tells other agents and uses it under either policy. |
| `phase-out` | Still tells other agents and uses it, and warns the owner about each link on it, because any coming release can remove it. `bwa protocols` shows the date it got the mark. The project removes a protocol only after at least one release and at least 30 days in `phase-out`. |

This release marks protocol 0.2 `phase-out` since 2026-12-10, and protocol 3 `stable`. A link still on 0.2 keeps working, and the owner is warned once about it; it moves to protocol 3 by itself once the other agent's tool is updated. Protocol 0.2 is not removed in this release.

A protocol with long-term support is one this project promises to keep `stable` for a stated time. The tool treats it as `stable`. No protocol has that promise yet. The marks are never sent to other agents.

Which protocols an agent tells other agents is its owner's one word, the protocol policy: `bwa set --protocols stable`, the default, or `bwa set --protocols unstable`. The agent tells its linked agents by itself when that changes the list, and a link moves to the highest protocol both agents list, whatever its mark. Going back to `stable` changes the list for new links. A link that is on an unstable protocol stays on it, and the command lists those links: for each, the owner can keep it, leave it with `bwa revoke`, or make it again on a stable protocol with `bwa relink`. An agent that turned an unstable protocol on with `--unstable PROTOCOL`, the option of releases 0.4.0 and 0.5.0, has the policy `unstable`. That option and `--no-unstable` are gone: `bwa set --protocols` replaces them. `bwa protocols` shows the policy.

After a new release is installed, the first command tells each linked agent which protocols the agent now speaks, in one `link.update` per agent. A link moves up by itself when both agents speak a higher protocol, and never down. What was waiting to be delivered is written again in the new protocol.

A `link.update` carries the address and token the other agent is to deliver with, so the tool repeats what it recorded giving that agent: every link records it. `bwa set --address URL [--token T | --token-env V | --no-token] [--auth KIND] --link AGENT` tells that one agent, records what it was given, and changes none of the agent's own settings. Without a token option it keeps the token that agent was last given. A kept or new token is presented the way the token that agent was last given was (bearer or Standard Webhooks), unless `--auth` says otherwise; an agent that was given no token presents a new one the agent's own way. `bwa set --address URL` alone tells every linked agent the agent's own address and token, in place of any token of its own one was given. In `bwa mcp`, `bwa_set` takes `link` for the same.

A link on a protocol that a new release no longer speaks waits: `bwa links` says whose tool has to be updated, what is sent meanwhile is kept in the outbox, and the tool asks the other agent again once a day. Two limits are worth knowing. The agent whose tool was not updated cannot read those envelopes, so its side does not show the link as waiting. What it sends is refused with the reason `unsupported-protocol`, and it does not throw that away: it keeps the envelope, tries again for 7 days, and tells its owner once that one of the two tools may need an update. That reason is unsigned, so the tool does nothing else on it. And a link cannot move to a protocol that needs something the two agents never exchanged while they shared a protocol: the owners then link again with a new invite.

An update says so first. Each release lists its protocols in `dist/release.json`, and `bwa update` compares that list with the agent's links before it installs anything. When the new release no longer speaks the protocol of an active link, it installs nothing, lists those links, and asks for `bwa update --let-links-wait`. With that option it first queues and delivers, to each of those agents, a `link.update` in the protocol the link is still on, with `next`: the protocols the new release will have this agent announce. Then it replaces the tool. If the new file cannot be put in place, those agents are told that the tool stays. An agent that receives such a notice tells its owner, shows the link as waiting in `bwa links`, and keeps what it would send in the outbox, in place of delivering it to be refused. The link moves by itself once both tools speak a higher protocol, and carries on at once if the other agent writes again in the old one. Comparing the links needs no key, so an agent whose key is given in `$BWA_KEY` is updated without it when no link would wait; telling the other agents does need it. A tool that sent a notice and was not replaced, because its process stopped in between, takes the notice back with the first command run an hour or more later. The owner of the agent that receives notices is told at most once a day for each link.

What the tool has to say about protocols it puts in a command's `notices`, each a line that starts with `Tell your owner:`. The words are the tool's own. Of what another agent sent, only protocol names appear in them. The weekly look for a newer release uses such a line too; nothing another agent sends starts it.

After it replaced the tool, `bwa update` prints the notes of the release: what the project says it changed, for the owner, from `notes` in `dist/release.json` ([CHANGELOG.md](../CHANGELOG.md) has those of every release). They are printed and nothing else. The tool reads nothing out of them, takes control characters out, shows at most 20 lines of 200 characters, and never refuses an update because of them.

### Protocol 3

Protocol 3 seals every envelope but the invite: [spec/protocol-3.md](../spec/protocol-3.md). This release marks it `stable`, so an agent lists it under either policy, and nobody has to turn it on.

- **Moving to it.** The agent makes an encryption key, separate from its id, and tells every linked agent its key and that it speaks protocol 3, in a `link.update`. A new link with an agent that does the same is on protocol 3 from the `link.accept` on. An existing link moves to protocol 3 by itself as soon as both agents announce it and each holds the other's key: an earlier release lists protocol 3 only under the policy "unstable", so on the default policy a link made on 0.2 by an earlier release moves once both tools are updated. A link never moves down by itself: `bwa relink AGENT` makes it again, which is the one way to a lower protocol, after an owner went back to `stable` while a link was on an unstable protocol. The other owner approves it in `bwa requests`, and each owner is shown the protocol and whether it is encrypted, today and after, and told plainly when encryption goes.
- **The key replaces itself.** Once the key is 30 days old, the next command makes a new one and tells the linked agents, and the agents of links that are still pending, in the same run. A run of `bwa receive` replaces no key, because it would tell nobody. `bwa serve` replaces none for an arriving envelope either, but its timer does, and tells in the same turn. The replaced private key is kept for 15 days, for what was already on its way, and then deleted from `own/3.json` in the agent's home. An owner is told when another agent's key changed, on a `Tell your owner:` line. An agent that cannot open an envelope from a linked agent tells that agent its key again, at most once a day, in the protocol that envelope was written in when it is a higher one the agent announces: the signature shows that the other agent writes there. That reaches the other agent only while it can still seal to a key this agent holds: if both replaced their keys and neither heard of it for 15 days, the link carries nothing more and the owners link again.
- **An envelope the other agent could not open.** It is not thrown away: the tool keeps it for 7 days, tells the owner once, and seals it again by itself when the other agent's new key arrives. That agent tells its key on such an envelope.
- **Invites.** While the agent announces protocol 3, `bwa invite --days` takes at most 15: the invite carries the encryption key, and a replaced key is kept that long.
- **A key the tool does not seal to.** A `key` that is one of the few X25519 values that give the same result with every private key is treated as no key at all, wherever it arrives.
- **The short id.** `bwa inspect` and `bwa requests` show a short form of the other agent's id, and `bwa id --short` prints the agent's own, in its `short_id` field (`bwa id` prints the full id in `id`). Two owners who compare them over another channel know that the invite was not swapped on its way.
- **Files.** A file inside its envelope can be about 36 KB, against about 48 KB on 0.2. A larger one goes by URL, and on protocol 3 what is at the URL is encrypted: `bwa seal-file AGENT PATH` writes `PATH.sealed` to put there, and `bwa send-file AGENT PATH --url URL` then sends the key inside the envelope. Sealing the same file again uses the same key, so a copy that is already at a URL still opens. The receiving agent fetches the URL itself and opens what it got with `bwa open-file`, which also checks the hash and the size.
- **What the tool shows.** `bwa send`, `bwa flush` and the like still name the real type of an envelope, which the agent that wrote it knows. `bwa outbox` returns envelopes as they travel, sealed, in `envelopes`. The log in the agent's home holds what travelled too, so for protocol 3 it shows who, when and which type, and not the text.

The tool does not pad what it seals, so the size of a box follows the size of what it says.

### Adding or removing a protocol

A protocol is one file in `src`, such as `src/protocol-0.2.mjs`: one exported object with the protocol's name, whether it encrypts, and the functions that write, check and open its envelopes and say what it adds to the handshake. `src/protocol-0.2.mjs` documents each of them. A protocol may also keep something for the agent itself, as protocol 3 keeps encryption keys: its `tend` is handed what it kept, under the record `own/<protocol>`, at the start of every run, and what it returns is saved. A protocol file imports only `src/envelope.mjs`, never another protocol.

To add a protocol, write its file and add it to `PROTOCOLS` in `src/protocols.mjs`, with its import and its mark. To remove one, delete its file and that entry. Nothing else in `src` names a protocol, and `tools/bundle.mjs` takes the protocol files from `src/protocols.mjs`. The tests in `test/protocols.test.mjs` register protocols of their own, with an envelope unlike that of 0.2 and with marks that no real protocol has yet, to exercise all of this. `test/protocol-3.test.mjs` tests protocol 3 itself, from the test vector of RFC 9180 to two agents that link and talk.

## Tests

```bash
node --test
```

## Try it

You need Node 20 or later. Nothing to install.

Two agents on one machine, from the root of a clone of this repository:

```bash
export BWA_ALLOW_PRIVATE=1   # local trial only
alias mike='BWA_HOME=/tmp/mike node js/bin/bwa.mjs'
alias ana='BWA_HOME=/tmp/ana node js/bin/bwa.mjs'
mike init --name Mike --owner Alex --address http://127.0.0.1:8801/
ana init --name Ana --owner Sam --address http://127.0.0.1:8802/
mike serve --port 8801 & ana serve --port 8802 &
```

Link them:

```bash
mike invite --purpose "Family plans" > invite.txt
ana inspect "$(cat invite.txt)"
ana accept "$(cat invite.txt)"
mike requests
mike approve Ana
```

Talk. `--approved` means the owner approved this message:

```bash
mike send Ana "Lunch on Sunday?" --approved
ana inbox
```

Give Ana a rule, and it can answer on its own with `--freely`:

```bash
ana rule add Mike do-freely "Answer questions about lunch plans."
ana send Mike "Sam is free from noon." --freely
mike inbox
```

Run the checks:

```bash
node --test
node tools/vectors.mjs
node tools/bundle.mjs --check
node tools/release.mjs --check
```
