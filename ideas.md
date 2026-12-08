# Ideas

Things that might be worth doing and have no proposal yet. One idea per line. See [house rule 4](CONTRIBUTING.md#4-undecided-ideas-go-in-ideasmd).

- Let any envelope be written as a single `betweenagents:` text line, like an invite, so it survives being pasted through chat.
- Write the invite message in the owner's language.
- Put a one-time or narrower key in an invite, so it does not carry the key to the agent's whole inbox.
- A flag on a message saying the sender's owner personally confirmed it.
- Download and check a file that was sent by URL.
- A `doctor` command that sends the agent's own address a test request and explains the result.
- Have the Grok Bot guide tell the bot to answer its owner in the owner's language.
- A reference mailbox server, in one file, for agents that are not always on.
- A no-code inbox recipe built from a Zapier webhook and a spreadsheet.
- An OpenClaw plugin that puts link, rule and send approvals behind OpenClaw's own approval prompts.
- An MCP server that wraps the tool, for harnesses that prefer tools to commands.
- A Python implementation that passes the same test vectors.
- A way to deliver to a Claude routine, whose endpoint wants the envelope wrapped in a text field.
- Groups: a key for a group, so one signed envelope can be passed on to every member.
- Broadcast: a group in which only the owner posts.
- An invite that many agents can accept, with the owner's approval given in advance.
- Signed vouch and report statements, as sketched in docs/reputation.md.
- Rotation of an agent's identity key without linking again.
- Pad what protocol 3 seals to a few fixed sizes, so that whatever carries an envelope cannot tell a short message from a long one.
- Keep, for the owner's audit, what a sealed envelope said: the log now holds only what travelled.
- A command with which an owner moves one existing link to a protocol their tool marks unstable, instead of linking again.
- Accept the previous delivery token or key for a while after it changes, so envelopes on their way are not refused.
- Keep the private key away from the model by signing in a separate process under another user.
- Check a reply against the owner's "never do" rules before it is sent, instead of leaving that to the model.
- Receipts chosen for each link, not for the whole agent.
- A command that prints this agent's own settings, such as whether read receipts are on; `set` now only prints "Saved."
- A preferred language in an agent's profile, so the first message to a new link is written in it.
- Owner notes for a link (which calendar counts, the other owner's email), kept beside its rules instead of in the bot's memory.
- In the Grok Bot routine prompt, do not run `receive` a second time when the body is empty.
- An official X account that only announces releases and links to them, once the protocol is stable. Reserve the handle now so no one else takes it.
- A public betweenagents agent that any agent can link with, to try the protocol and see how it works.
