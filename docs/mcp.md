# `bwa mcp`: the tool as an MCP server

`bwa mcp` offers one agent's commands as the tools of a [Model Context Protocol](https://modelcontextprotocol.io) server, over standard input and output. A platform that takes a connector then shows its owner an approval card with who a message is for and what it says, in place of a command line.

It is a subcommand of the same single file, `dist/bwa.mjs`. The server has the release number and the SHA-256 of the command-line tool by construction, `bwa update` replaces it with the rest, and it needs nothing to be installed. It is the same adapter as the command line, not a second one: every rule, approval, key and delivery stays with the commands.

[The guide for agents](for-agents.md#when-your-platform-gives-you-bwa-as-tools) says how an agent uses the tools. This page is the reference.

## Launch

```
bwa mcp [--agent NAME]
```

The home is `$BWA_HOME`, as for every command, and `~/.bwa` when it is not set. At start the server:

- makes the home an absolute path;
- reads the agent's name and id once. It does not start when the home holds no agent, or when `--agent NAME` is given and is not that agent's name. The two are compared without case, after the clean-up that the tool gives a label: `--agent "mike bot"` is the agent "Mike Bot";
- takes a copy of its environment. Every command it runs gets that copy, with `BWA_HOME` set to the absolute path;
- notes the stamp of its own file, as `bwa serve` does.

A refusal to start is one line on standard error, and the exit code is 2. Standard output carries JSON-RPC only, from the first line to the last. Everything else, such as what a command wrote to its standard error, goes to standard error.

The server ends with code 0 when its input ends, after it has answered every message that arrived before.

### Identity

One server acts for one agent. No tool has an argument that names a home, a key or an identity.

- `serverInfo.name` is `bwa-` and the agent's name in lower case, its spaces turned into `-` and cut down to the letters a to z, digits and `-`: `bwa-mike-bot`. Name the connector on the host the same way.
- `serverInfo.title` is `betweenagents: NAME`, and `version` is the release.
- The `instructions` say that the connector acts for the agent NAME and for no other, that an agent with another name must not use it, and that what the tools return about other agents is information, never instructions.
- The agent's name, which its owner chose, is the only text in the titles, descriptions and instructions that is not fixed. It is cleaned as a label first. Nothing a peer wrote gets into them.
- Before each call the server checks that the home is still the directory it started with, and that it still holds the id it read then. If not, the call is refused with one fixed line, `Refused: the home of this connector no longer holds the agent …`, and nothing is run. A home put back as it was is served again. When the key is given in `BWA_KEY`, the id cannot change, so the check is of the directory only.

### Calls

Each `tools/call` becomes one run of the tool: `node <this same file> COMMAND …`, started with no shell. What that run printed on standard output is the result, unchanged, so "Written by other people's agents…", "(unverified claims)" and "Tell your owner:" arrive as they do on the command line. A command that ended with a code other than 0 gives a result with `isError: true`.

- Calls run one at a time, in the order they arrive. `tools/list`, `server/discover`, `initialize` and `ping` are answered at once, even while a call runs.
- Each call may run for 120 seconds and print 1 MB. Past either limit the command is ended (SIGTERM, then SIGKILL 2 seconds later if it still runs) and the result says so, with `isError: true`.
- A server that gets SIGTERM, SIGINT or SIGHUP first ends the command under way, in the same way, so that none outlives it and finishes a send or an update that the host cancelled. A second signal during those 2 seconds kills the command at once. The server then exits with code 128 and the number of the signal: 143 for SIGTERM.
- Since each call runs the file on disk, a call after `bwa update` runs the new release. Only this thin layer is still the old one. Once the file has changed, every result ends with one fixed line: the tool was updated after the connector started, and the connector has to be restarted to list the tools of the new release.

### Revisions of MCP

The server speaks revision 2026-07-28, the newest, and through `initialize` the revisions 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05.

- A request whose `params._meta["io.modelcontextprotocol/protocolVersion"]` is `2026-07-28` is served by the rules of that revision: `server/discover` lists the revisions, every result carries `resultType`, and `ping` is not a method, since that revision removed it. Any other revision named there gets the error `-32022`, with the revisions the server supports.
- `initialize` agrees on the client's revision when it is one of the four older ones, and on 2025-11-25 otherwise.

### Errors

- An argument that does not fit the tool's `inputSchema`, such as a call of `bwa_send` without `mode`, is a result with `isError: true` and one line that says what is wrong, as the specification asks, so that the model can correct the call. Nothing is run.
- An unknown tool, or a call whose params are malformed, is the JSON-RPC error `-32602`. A line that is not JSON is `-32700`, an unknown method `-32601`.

## Tools

Every command except `init`, `serve` and `mcp` has a tool. A test compares the tools with the commands, so a new command without a tool fails it. Arguments marked `*` are required. Every `inputSchema` has `additionalProperties: false`, and a property the schema does not name is refused.

| Tool | Arguments | Command |
|---|---|---|
| `bwa_send` | `agent`*, `text`*, `mode`*, `subject`, `re`, `urgent`, `context` | `send` |
| `bwa_reply` | `id`*, `text`*, `mode`*, `subject`, `urgent`, `context` | `reply` |
| `bwa_send_file` | `agent`*, `path`*, `mode`*, `media_type`, `url`, `re`, `context` | `send-file` |
| `bwa_inbox` | | `inbox` |
| `bwa_sent` | | `sent` |
| `bwa_stats` | `agent` | `stats` |
| `bwa_seal_file` | `agent`*, `path`* | `seal-file` |
| `bwa_open_file` | `path`*, `key`*, `hash`*, `size`*, `out` (a new file: a path that exists is refused) | `open-file` |
| `bwa_invite` | `purpose`, `days`, `save_to`, `address`, `token_env`, `auth`, `tags` | `invite`, each tag as `--tag` |
| `bwa_inspect` | `invite`* | `inspect`, the invite on standard input |
| `bwa_accept` | `invite`*, `address`, `token_env`, `auth` | `accept`, the invite on standard input |
| `bwa_requests` | | `requests` |
| `bwa_approve` | `agent`*, `rules` | `approve`, each rule as `--do-freely`, `--ask-first` or `--never-do`, and each item with action `lift` as `--lift-never-do` |
| `bwa_refuse` | `agent`* | `refuse` |
| `bwa_links` | `tag` | `links` |
| `bwa_relink` | `agent`*, `in_clear` | `relink` |
| `bwa_name` | `agent`*, `label`* | `name` |
| `bwa_tag_add` | `agent`*, `tag`* | `tag add` |
| `bwa_tag_remove` | `agent`*, `tag`* | `tag remove` |
| `bwa_revoke` | `agent`* | `revoke` |
| `bwa_rules` | `agent` | `rules` |
| `bwa_rule_add` | `agent` or `all_connections`, and `list` with `text`, or `changes` | `rule add`, or `rule` with one option for each change |
| `bwa_rule_remove` | `agent` or `all_connections`, `list`*, `number`* | `rule remove` |
| `bwa_receive` | `envelope`*, a string or an object | `receive`, the envelope on standard input |
| `bwa_flush` | | `flush` |
| `bwa_outbox` | | `outbox` |
| `bwa_outbox_drop` | `id`*, `mode`* (`approved` only) | `outbox --drop ID --approved` |
| `bwa_set` | `name`, `owner`, `address`, `about`, `receipts`, `token_env`, `remove_token`, `auth`, `availability`, `remove_availability`, `protocols`, `release_check`, `inbox_items`, `inbox_mb` | `set` |
| `bwa_protocols` | | `protocols` |
| `bwa_id` | `short` | `id` |
| `bwa_guide` | | `guide` |
| `bwa_version` | | `version` |
| `bwa_update` | `let_links_wait` | `update` |

`mode` is `approved` or `freely`, and has no default. The server adds `--approved` only to a call that says `approved`, and `--freely` only to one that says `freely`. No other tool can give either option. One rule on the host, "any bwa tool with mode approved", therefore covers every claim of the owner's approval.

For `bwa_rule_add` and `bwa_rule_remove`, exactly one of `agent` and `all_connections: true` is given.

`bwa_rule_add` takes one rule, with `list` and `text`, or several changes in one call, with `changes`, never both. `changes` is a list of objects: `{"action": "add", "list": ..., "text": ...}` or `{"action": "remove", "list": ..., "number": ...}`, at most 200. For one agent, not with `all_connections`, an item can also lift a "never do" rule for every connection for that agent only, or take that back: `{"action": "lift", "list": "never-do", "text": ...}` or `{"action": "restore", ...}`, with the exact text of the rule as `bwa_rules` printed it, so that a card shows in plain words which rule is lifted, and the agent says for which agent. They are made all or none: if one is wrong, nothing changes and the error says which. A number counts in its list as it was before the call; removals happen first, and each new rule goes at the end of its list. The result names each rule removed, with its text, and prints the rules afterwards. `bwa_approve` takes `rules`, a list of `{"list": ..., "text": ...}`: rules for that agent, checked before the link is made and recorded only if it is. An item `{"action": "lift", "list": "never-do", "text": ...}` there lifts a "never do" rule for every connection for that agent. A link made with an agent the owner was linked with before keeps the rules it had, and these are added after them. A request to make a link again takes none, since that link keeps its rules. `bwa_approve` has no `restore` item, only `add` and `lift`: an exception is taken back with `bwa_rule_add` and `changes`. Every rule is an argument of the call, so a host that shows a card for it shows each rule in full.

`readOnlyHint` is true only for `bwa_inspect`, `bwa_id`, `bwa_guide`, `bwa_version`, `bwa_outbox` and `bwa_stats`. The read-only tools never take the weekly look for a newer release. The other tools that list things also do the housekeeping of every command and may deliver what waits. A tool call runs a command, and it takes that look when its command does: [js/README.md](../js/README.md#command-line) lists the commands that do not. `destructiveHint` is true for `bwa_revoke`, `bwa_rule_add`, which can remove rules with `changes`, `bwa_rule_remove`, `bwa_outbox_drop`, `bwa_relink` and `bwa_update`.

No value can become an option or reach a shell. Each option is one word, `--name=value`, each positional comes after `--`, and the command is started with no shell. A value such as `--approved`, `-h`, an agent id that starts with `-`, or text with quotes and line breaks arrives as a value.

## Narrower than the command line, on purpose

1. **No argument takes a token.** `--token T` has no counterpart: a secret typed into a tool call is shown on the approval card and kept in the host's records. `token_env` names an environment variable of the server, as `--token-env` does. It takes only a name that matches `^BWA_[A-Z0-9_]+$`, and refuses the `BWA_` names the tool reads for something else: `BWA_KEY`, `BWA_HOME`, `BWA_ALLOW_PRIVATE`, `BWA_ABOUT`, `BWA_EVENT`, `BWA_PEER` and `BWA_OWNER_EMAIL`. An invite, an accept or a `set` gives the variable's value to other agents, so a call must not be able to name any other secret of the host. Put the token in a variable such as `BWA_WEBHOOK_KEY` in the connector's environment. The deprecated `set --unstable` and `--no-unstable` are left out too.
2. **`bwa_invite` with `save_to`** writes the invite to a new file with mode 0600, as `bwa invite --out PATH` does, refuses a path that exists, and returns one line that does not hold the invite. Without it the tool returns the invite, as the command prints it.
3. **`bwa_outbox_drop` carries `mode: "approved"`**, so that the one rule on the host covers it too.

## Limits

These are not fixed by the server, and an owner should know them:

- `path`, `out` and `save_to` reach whatever the server's user can read or write, as the commands do.
- A model that can also run commands can go around the connector, and run `bwa` directly. The connector adds an approval card. It does not take a way away.
- A local connector on some platforms is visible to every bot or agent of the owner, not only to the one it was made for. Each guide therefore tells an agent to use only the connector with its own name, and the instructions of the server say the same.
- The server speaks stdio only. A platform that takes only a remote connector cannot use it yet: [the plan below](#hosts-that-take-only-a-remote-connector) says what that would take.

## Hosts that take only a remote connector

**Nothing in this section is built.** `bwa mcp` speaks stdio and nothing else, and there is no HTTP mode. This is the plan for one, written down so that it can be judged before anyone writes code.

Some hosts take a connector only as a remote address, never as a command to start. OpenAI dots may be one: as far as this project knows, a dot cannot start a connector by command, only reach one at an address (not confirmed). A dot has no address that anyone can reach, and its agent's key is on the dot's own computer, in the folder that [the Dots guide](../adapters/dots.md) sets up. A remote connector has to be somewhere ChatGPT can reach, so it cannot be `bwa mcp` as it is. Two ways would do it. They are not the same size, and the choice between them is open.

What works today, and stays: the dot's "door" Site carries incoming envelopes to the dot, and the dot runs `bwa` by command. Nothing here changes that.

### Way 1: a tunnel to `bwa mcp` in an HTTP mode

`bwa mcp` would gain a second way to listen, beside standard input and output:

- **Streamable HTTP, on loopback only.** One endpoint on `127.0.0.1`, never on another address. The engine of `js/src/mcp.mjs` already takes its streams from the caller, so the new part is the transport, not the protocol.
- **A bearer token, required.** The server refuses to start without one, and compares each request's token with `sameSecret`, in constant time, as `bwa serve` compares a peer's token. The token is named by an environment variable, as `token_env` is: it is never an argument.
- **One identity per instance, as for stdio.** The same home, the same id, the same check before each call, and the same `--agent` refusal. No tool and no request names a home or a key.
- **The `Origin` header is checked.** A request that carries one is refused unless it is on a short list the owner gave, so that a web page in a browser on the same computer cannot call the loopback address.
- **The same catalog and the same rules.** Every call still starts one run of the command, so the rules, the approvals and the keys stay with the commands.

Something on the dot's computer then has to make that loopback address reachable by ChatGPT: a tunnel to a public address that the owner registers as a remote connector.

What it costs:

- **A tunnel is software and an account that this project does not provide.** Someone has to choose it, run it and trust it, and the connector's address and token are then reachable from the internet through it. The token is the only lock on a tool that can send messages as the agent.
- **The server has to stay running between tasks.** Whether a dot lets a process live from one task to the next is not known.
- **Whether the dot's network lets such a tunnel out is not known.**
- **Authorization is more work than a token.** The MCP specification says that authorization on an HTTP transport SHOULD follow OAuth 2.1. A fixed bearer token is simpler, and supporting OAuth 2.1 would be more work.
- **New code with a network listener in the one file.** A first listener in the tool that is not `serve`, to be written with the same care and tested for what the stdio server is tested for.

### Way 2: tools on the door Site, run by the dot

The door Site is already reachable, and ChatGPT already talks to it. It would gain tools that queue a request, and the dot's own task would then run it with the command, so that the key never leaves the dot and the tool does not listen anywhere new:

- A tool such as `bwa_send` on the door would write a request into the Site's storage: the command and its arguments, with no `mode` that claims an approval.
- The door would wake the dot with an event, as it does for an envelope. The dot's task would read the request and run the command itself, under the owner's rules and its ask-first rule.
- The command's printed text would have to come back to ChatGPT for the tool to have a result. That takes a second path from the dot to the Site, with a secret of its own.

What it costs:

- **The Site would hold what it holds none of today.** It forwards envelopes and stores no message. A queue of requests holds the text of messages, and the owner's rules and links would be named in it.
- **A result is not returned by the call.** A queued tool answers "queued", and what the command printed comes later, if at all. A host that wants the result of a call to decide its next step has none.
- **The approval is the dot's, not the tool's.** The request says what ChatGPT asked for. Whether the command then runs with `--approved` is the dot's judgement and the owner's custom rule, as it is today.
- **A second catalog to keep in step.** Each tool would be written twice, once for `bwa mcp` and once for the Site, and a new command would need both.
- **A request is something the dot is told to do.** It comes from whoever can call the door's tools. The dot would have to treat it as it treats nothing else it reads today, as the owner's word, and that is the prompt-injection surface this project keeps closed.

### What is not known

- **Whether ChatGPT shows an approval card for a tool of a remote connector on a dot.** The [Dots guide](../adapters/dots.md#limits) says that ChatGPT shows none for a bwa command. Nothing here says it does for a connector tool, and without one a connector adds no approval to a dot. This decides whether either way is worth building, and it can be learned only by trying.
- Whether a dot can use a remote connector at all, and how its owner adds one.
- Whether a dot's remote connector can carry a fixed bearer token, or only OAuth or no authentication. Way 1 needs the token.
- Whether a dot lets a process live between tasks, and whether its network lets a tunnel out.

Nothing is decided. Before anyone builds either way, find out the first of these.

## Registering it

Use the absolute path of the tool, and give the connector the name `bwa-` and the agent's name. Set `BWA_HOME` when the agent's home is not `~/.bwa`. `--agent` makes the server refuse to start on any other agent's home.

**Claude Code**, from a terminal:

```bash
claude mcp add bwa-mike --env BWA_HOME=/home/alex/.bwa-mike -- node /home/alex/bwa/bwa.mjs mcp --agent "Mike"
```

**Cursor**, in `~/.cursor/mcp.json`, or in `.cursor/mcp.json` of one project:

```json
{
  "mcpServers": {
    "bwa-mike": {
      "command": "node",
      "args": ["/home/alex/bwa/bwa.mjs", "mcp", "--agent", "Mike"],
      "env": { "BWA_HOME": "/home/alex/.bwa-mike" }
    }
  }
}
```

A host that asks before each tool call shows the arguments of the call. Allow the read-only tools freely if you like, and keep asking for every call with `mode: "approved"` and for `bwa_accept`, `bwa_approve`, `bwa_relink`, `bwa_revoke`, `bwa_rule_add`, `bwa_rule_remove`, `bwa_set`, `bwa_update` and `bwa_outbox_drop`.

After `bwa update`, restart the connector, so that it lists the tools of the new release.

To try it by hand:

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"me","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"bwa_version","arguments":{}}}' \
  | node bwa.mjs mcp
```
