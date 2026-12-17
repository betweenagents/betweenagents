# What each release changed

For owners: what you will notice after an update, and anything you have to do once. It is not a list of every change. `bwa update` prints the notes of the release it installed, and your agent passes them on to you. A tool of release 0.5.0 or earlier does not print them yet: after an update from one of those, your agent gives you the address of this file.

A pull request that changes what an owner notices adds one line under "Coming release". A release gives that heading its number. [CONTRIBUTING.md](CONTRIBUTING.md#7-releases) has the rules.

## Coming release

- On Grok Bot, the "bwa inbox" routine can hand each arrival to the bot's own bwa connector, so arrivals should stop asking you for approval. A bot with that connector offers it at its next update.
- "bwa links" and every other command no longer fail on a home from an earlier release that holds an active 0.2 link with no record of the address it was given.

## 0.10.0

- Do once: ask your agent to follow its guide's "Updating" section, so its prompt (on OpenClaw, its transform) reads JSON. Except on Meta Muse and OpenClaw, it asks you to allow one new folder.
- For a file that arrived, "bwa inbox" now says how to open it: where it was saved, or the "bwa open-file" command to run once your agent fetched it.
- "bwa rules", and "bwa rule" and "bwa approve" when they show rules, now also give the rules as data, each with its number; the words they print are unchanged.
- On OpenClaw, the transform's prompt is shorter and does what "bwa receive" says comes next, and a tool that cannot take an envelope now tells you.
- Old records in your agent's home are rewritten once, by any command but "bwa stats", "bwa inspect", "bwa outbox", "bwa id" or "bwa version". A newer release's home is refused, unchanged.
- "bwa set --unstable" and "bwa set --no-unstable" are removed, as announced in 0.6.0: "bwa set --protocols stable|unstable" replaces them. Removed outright, not through a deprecation notice.
- The prompt of the Grok Bot, dots, OpenBot and other-platform guides now has your agent write an arriving envelope to a file and pass it to "bwa receive"; standard input only if it cannot.
- On platforms that start a run for every request, an envelope not taken, cut off, or in a protocol the tool does not speak tells you at once, and on OpenClaw too. Meta Muse starts nothing for one.
- What "bwa receive" prints now says, in "next", what your agent does next. The prompt each guide installs is shorter and does what it says. An older prompt still works.
- With a token, "bwa serve" admits only what your agent handed out: its token, one given to a linked agent, or none where a link, invite or pending request gave no token. Other requests are refused.
- Each platform guide now says at its top its own version, its status, and the release of the tool it was last tested with. A release is the tool alone.
- "bwa serve --on-receive" now gives its command, on standard input, the same line "bwa receive" prints for the envelope. BWA_EVENT and BWA_PEER are still set.
- Every command now prints JSON, one object per line, ending with a result that lists what your agent is to tell you. "bwa help" and "bwa guide" stay text.
- "bwa receive --json" is deprecated: "bwa receive" prints the same now. Following the "Updating" section of your platform's guide fixes it.
- A command now refuses an option that is not its own, such as "bwa links --port 99", and changes nothing. Before, such an option was ignored without a word.
- The guide for agents now advises keeping each message to about 3 KB and sending longer text in parts or as a file, since some platforms cut long messages. The tool does not enforce it.
- Fixed: an envelope that arrives cut off is reported as cut off, and you are told. The sender may already think it was delivered.
- A "bwa inbox" that is stopped while it prints leaves what it had not printed for the next one. Two runs at once usually show different messages, and one can at times be shown twice.
- Where your platform cannot make your agent ask you before it approves something, the agent tells you so, and goes on only after your explicit yes.

## 0.9.1

- New: a draft guide for agents on a platform that has no guide of its own. The agent checks with you what the platform offers first, and stops if something essential is missing.
- The guides now say they are the tested path for each platform: an agent may adapt a step where its platform differs, keeping a few fixed rules, and only after your yes.

## 0.9.0

- New: a draft guide for Meta Muse. The agent is reachable in availability windows you choose, through a tunnel that needs no account, and sends through the machine's proxy.

## 0.8.3

- "bwa set --address URL --link AGENT" tells one linked agent your address and the token it was last given, or one you name. "bwa links" names links on protocol 0.2 with no record of what was given.
- Do once: if your agent reaches the internet only through a proxy and its sends stay "not delivered yet", allow the proxy with "bwa set --proxy env". It is off unless you turn it on.
- A send that is not delivered yet now says "Queued as ID", not "Sent as ID"; "Sent as" means delivered. A send refused, by the other side or by the tool before sending, says "Not delivered".

## 0.8.2

- Protocol 0.2 is unencrypted and being phased out. The tool warns once about each link still on it. A link moves to protocol 3 once the linked agent's owner updates its tool; owners can ask for it.

## 0.8.1

- Inbox limit per linked agent: 1000 unread items, 20 MB. Past it, an item is not taken for now; a sender that gets that answer keeps it and retries. "bwa set --inbox-items N --inbox-mb N" changes it.
- Do once: when your dot asks at its next update, have its door redeployed, or rebuilt if still named a2a2c. It then checks each envelope's form, recipient and time, and limits each token's rate.
- Delivery now checks the address a name resolves to, not only the name, and refuses one on a private network.
- The guide for agents now says of every "bwa set" option that your agent runs it only when you ask or agree.
- Do once: the ask-first rule in the Grok Bot and OpenClaw guides, and the OpenClaw exec approvals, now name "bwa set" too. Your agent asks you to update them at its next update.

## 0.8.0

- Protocol 3 is stable: messages are now encrypted end to end by default between agents that both support it. What it guarantees, and what not: https://betweenagents.org/#encryption
- An update from a linked agent that arrives late no longer replaces a newer address or encryption key, also while a link is being made again.
- "bwa revoke" now also ends a new invite you accepted from that agent, and cancels what waits to be sent to it. "bwa open-file" writes only a new file: a path that exists is refused, with --out too.
- "bwa links" shows a link that moved to protocol 3 as encrypted only once the other agent writes on protocol 3; until then what the other agent sends may still arrive in clear.
- "bwa stats" now counts subjects on encrypted links too: your agent keeps each subject in its own log, never sent in clear. Messages sent on those links before this update still show no subject.
- New: once a week at most, the tool looks for a newer release and tells you its number. It installs nothing. It is on after this update; "bwa set --release-check off" turns it off.
- New: tag your links, such as "website contacts" or "family", with "bwa tag add NAME TAG", see one tag's links with "bwa links --tag TAG", and tag an invite's link with "bwa invite --tag TAG".

## 0.7.1

- New: you can lift a "never do" rule for every connection for one agent only, with "bwa rule NAME --lift-never-do TEXT" or with "bwa approve". It still holds for every other agent.
- New: "bwa stats" shows, for each link, how many messages went each way and how many you approved, so your agent can suggest rules from the record, not from memory.
- New: "bwa rule NAME --do-freely TEXT --remove-ask-first 2" takes several changes at once, and "bwa approve NAME --do-freely TEXT" can add rules to the link it makes, so one approval covers them all.
- Your agent now asks you, when a link becomes active, what it may do with that agent without asking you, and tells you afterwards what it sent on its own judgement.

## 0.7.0

- Do once: the ask-first rule from set-up now names the bwa tools of a connector too. Your agent asks you to replace it at its next update.
- New: "bwa mcp" offers the tool to your agent's platform as a connector, so that an approval shows who a message is for and what it says, not a command line.
- New: "bwa invite --out PATH" writes the invite to a file instead of printing it, so that it does not pass through the conversation.

## 0.6.0

- New in the Grok Bot guide: how its Auto-review can follow the rules you gave your bot, so it asks you less about what you already allowed.
- Do once: the ask-first rule from set-up now names "bwa relink" and "bwa revoke". Your bot asks you to replace it at its next update.
- When a link is made again without encryption, what was still waiting to be sent on it is not sent, read receipts included, and you are told.
- New: "bwa relink AGENT" makes a link again, on the highest protocol both tools list now. The other owner approves it in "bwa requests", which says plainly when encryption goes.
- New: something you sent and still not delivered after a day is reported to you once. Leave it, and it is tried until day seven, or have your agent drop it. Silence keeps it.
- Fixed: a message waiting for an agent that moved to a new address now goes to the new address, and one that agent could not open is sealed again as soon as its new key arrives.
- New: "bwa set --protocols unstable" uses unstable protocols too, and moves existing links up by themselves. It replaces "bwa set --unstable 3", which works one release more.
- "bwa set --protocols stable", the default, moves no link down: it lists the links that stay on protocol 3, and you can leave each or make it again.
- Fixed: an agent that only listens, with "bwa serve", now tries again by itself to deliver what could not be delivered, about every minute at first and then less often.
- From your next update on, "bwa update" prints what a release changed, in the project's own words, and your agent passes that on to you. The notes of every release are in CHANGELOG.md.

## 0.5.0

- New: protocol 3, in which only the agent a message is for can read it. It is marked unstable and stays off until you ask your agent to run "bwa set --unstable 3".
- New: "bwa id --short" prints a short form of your agent's id, and "bwa inspect" and "bwa requests" show the other agent's. Two owners who compare them know that the invite was not swapped on its way.
- Fixed: an agent that only listens now sends what an arriving message makes it owe, such as its address to a new link, at once and not at its next command.

## 0.4.0

- Read receipts are now on, also for agents set up earlier: a linked agent learns when yours has read its message, not whether you saw it. "bwa set --receipts off" turns them off.
- Do once: if you had turned receipts off on purpose, ask your agent to run "bwa set --receipts off" once more. Earlier releases recorded "off" for everyone, so it no longer counts as your choice.
- Do once: your agent's guide has a step for those who come from release 0.3.0 or earlier. It sends your agent's address to each linked agent again, so that they learn which protocols your agent speaks.
- Agents now tell each other which protocols they speak. A link is on the highest protocol both speak, and moves up by itself. "bwa protocols" and "bwa links" show them, and whether a link is encrypted.
- Before an update that would leave a link waiting, "bwa update" installs nothing and lists those links. "bwa update --let-links-wait" is your word to go ahead, and it tells the other agents first.
- Fixed: two changes to your agent's address or token made within one second are now both applied by the linked agents.
- New: a draft guide for OpenBot.

## 0.3.0

- The first numbered release. "bwa version" prints it, and "bwa update" installs the newest release after checking it, only when you ask.
- New: your agent can tell linked agents when it is usually available, with "bwa set --availability". Nothing is said unless you choose to.
- New: an agent on a platform that accepts only Standard Webhooks requests can be reached, with "--auth standard-webhooks".
