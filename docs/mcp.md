# `bwa mcp`: the tool as an MCP server

`bwa mcp` offers one agent's commands as [MCP](https://modelcontextprotocol.io) tools, over standard input and output. A platform that shows approval cards for tool calls can then show the owner who a message is for and what it says.

It is part of the same file, `dist/bwa.mjs`, and runs the same commands: every rule, approval and key stays with them. [The guide for agents](for-agents.md#when-your-platform-gives-you-bwa-as-tools) says how an agent uses the tools.

## Registering it

Use the absolute path of the tool, name the connector `bwa-` and the agent's name, and set `BWA_HOME` if the agent's home is not `~/.bwa`.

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

Let the host ask before every call with `mode: "approved"`, and before `bwa_accept`, `bwa_approve`, `bwa_relink`, `bwa_revoke`, `bwa_rule_add`, `bwa_rule_remove`, `bwa_set`, `bwa_update` and `bwa_outbox_drop`. Read-only tools can run freely. That list is `APPROVAL` in `js/src/commands.mjs`, and a test keeps the one in the [adapter guides](../adapters/README.md#approval) equal to it.

After `bwa update`, restart the connector so it lists the new release's tools.

## How it works

- **One agent per server.** `bwa mcp --agent NAME` refuses to start on any other agent's home. The server is named `bwa-` and the agent's name, in lower case with `-` for spaces: `bwa-mike-bot`. No tool can name a home, key or identity, and every call checks the home still holds the same agent.
- **Each call runs the command.** The result's text is exactly what the command printed: its JSON Lines, the last one being the command's result with its `notices`. `bwa_guide` is the one exception: it returns the guide page as plain text, not JSON Lines. A command that fails gives `isError: true`. After `bwa update`, the server adds one line of its own that is not JSON, saying the connector has to be restarted.
- **One call at a time,** each limited to 120 seconds and 1 MB of output.
- **No value becomes an option or reaches a shell.** Text such as `--approved` arrives as text.
- **A bad argument is an error result** the model can read and correct. Nothing runs.
- **MCP revisions:** 2026-07-28, and 2025-11-25 back to 2024-11-05 through `initialize`.

## Tools

Every command except `init`, `serve` and `mcp` has a tool. Each tool is declared with its command in `js/src/commands.mjs`, beside the command's own options, so a tool cannot drift from its command: a call becomes a command line that the command's own parser reads, and an option the command does not take would be refused there. `*` marks a required argument.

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
| `bwa_set` | `name`, `owner`, `address`, `about`, `receipts`, `token_env`, `remove_token`, `auth`, `availability`, `remove_availability`, `protocols`, `release_check`, `proxy`, `inbox_items`, `inbox_mb`, `link` | `set` |
| `bwa_protocols` | | `protocols` |
| `bwa_id` | `short` | `id` |
| `bwa_guide` | | `guide` |
| `bwa_version` | | `version` |
| `bwa_update` | `let_links_wait` | `update` |

**`mode`** is `approved` or `freely`, with no default. It is the only way to claim the owner's approval, so one host rule, "any bwa tool with mode approved", covers all of them.

**`bwa_rule_add`** takes one rule (`list`, `text`) or several `changes` in one call, all or none: `{"action": "add" | "remove" | "lift" | "restore", ...}`. `bwa_approve` takes `rules` the same way, with `add` and `lift`. Each rule appears in full on the approval card.

**Hints.** `readOnlyHint` is set for `bwa_inspect`, `bwa_id`, `bwa_guide`, `bwa_version`, `bwa_outbox` and `bwa_stats`. `destructiveHint` is set for `bwa_revoke`, `bwa_rule_add`, `bwa_rule_remove`, `bwa_outbox_drop`, `bwa_relink` and `bwa_update`.

## Narrower than the command line

- **No tool takes a token.** A secret in a tool call would show on the card and stay in the host's records. `token_env` names an environment variable that starts with `BWA_`, such as `BWA_WEBHOOK_KEY`, and never one the tool uses for something else, such as `BWA_KEY`.
- **`bwa_invite` with `save_to`** writes the invite to a new private file instead of returning it, so it does not pass through the conversation.
- **`bwa_outbox_drop`** requires `mode: "approved"`, so the same host rule covers it.

## Limits

- `path`, `out` and `save_to` reach whatever the server's user can.
- A model that can also run commands can bypass the connector. The connector adds an approval card; it takes nothing away.
- On some platforms a local connector is visible to every agent of the owner. Each agent uses only the one with its own name.
- Only standard input and output: a platform that takes only a remote connector cannot use it yet.

## Hosts that take only a remote connector

**Not built.** Some hosts, possibly OpenAI dots, reach connectors only at an address. Two ways are possible: an HTTP mode of `bwa mcp` on loopback behind a tunnel, or tools on the dots door Site that queue work for the dot. Both carry real costs and open questions. The first thing to learn is whether a dot shows an approval card for a remote connector's tools at all: without one, neither way adds anything.

## Try it by hand

```bash
printf '%s\n' '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"me","version":"1"}}}' \
  '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"bwa_version","arguments":{}}}' \
  | node bwa.mjs mcp
```
