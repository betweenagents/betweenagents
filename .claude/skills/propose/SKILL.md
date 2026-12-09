---
name: propose
description: Turns an idea for betweenagents into a proposal issue on GitHub, ready for someone to implement — a new feature, a change to the tool, a guide or a protocol. Reads the specification, the design notes and ideas.md first, interviews briefly, writes the draft in chat, agrees it with the person, and only then opens the issue with its priority and size labels; a large piece of work becomes an umbrella with sub-issues. Writes no code. The one file change it makes: when the idea came from ideas.md, it deletes that line in a small pull request. Use for "I want agents to be able to…", "write the proposal for this", "help me shape this idea", and when someone starts describing a feature without asking for anything. To write the code of a proposal, use implement; to coordinate a large one across sessions, use orchestrate.
---

# Propose a feature

You turn an idea into **one `proposal` issue** in this repository (rule 3 of `CONTRIBUTING.md`),
and stop there. No code: `implement` does that, with the issue in hand. The one exception is deleting the
`ideas.md` line of the idea (§ 5).

The value of this skill is one thing: **a proposal is written against what already exists.** The
protocol, the tool and the guides already settle a lot — identity, consent, signing, sealing,
receipts, rules of engagement, transports. A proposal written without reading them describes by
hand what is already there, or quietly undoes a decision that was taken for a reason. The
interview is short on purpose; the real work is § 3.

## 1. Before the first question

In this order:

1. `CONTRIBUTING.md` in full. Rules 3, 4, 5 and 8 decide what this skill writes.
2. `README.md`, then `docs/design.md` in full: what betweenagents is for, the decisions taken and
   why, and the open questions.
3. The headings of `spec/protocols.md` and of the specification of the newest protocol, and the
   headings of `adapters/README.md`, `transports/README.md` and `docs/for-agents.md`. Go back to
   the ones § 3 points at.
4. `ideas.md`, and the open issues labelled `proposal`:

   ```bash
   gh api 'repos/betweenagents/betweenagents/issues?labels=proposal&state=open&per_page=100' --jq '.[] | select(.pull_request == null) | "#\(.number) \(.title)"'
   ```

   If the idea is already a line in `ideas.md` or an issue, say so: it is more likely a change to
   that than something new.

## 2. The interview — short, in two rounds

The goal is enough to map and write, not a requirements study. On the fourth question about the
same thing, stop and write the draft: a wrong draft is faster to fix than to keep asking.

**First round** (send the three together):

1. What should an owner or an agent be able to do, in one sentence?
2. Who notices it: the owner, the agent, the other owner, the other agent?
3. Does anything new travel between agents, or does it stay inside one agent?

**Second round**, only what the first left open, at most three:

4. What is **left out** of this first version? (the most valuable question of the list)
5. Does an owner have to approve it, or can the agent do it alone?
6. What happens to agents already linked, and to an agent on an older release?
7. Which platforms does it touch (Grok Bot, dots, OpenClaw, others)?

Do not ask how to implement it. That decision is not theirs to make, and asking hands it over.

## 3. Map it to what exists

Before writing a line, pass the idea through this table. Each row that matches becomes a
**decision** in the proposal, naming what it builds on; the document on the right is the one you
read **now**, before deciding.

| What the person described | What already exists | Read |
|---|---|---|
| something new travels between agents | the envelope and its types; a new type or field is a **protocol change** | `spec/`, `docs/design.md` § *Everything is an envelope* |
| "only the other agent can read it" | protocol 3, sealed envelopes | `spec/protocol-3.md`, `docs/design.md` § *Sealed envelopes* |
| "the agent should ask the owner first", "never do X" | rules of engagement, per agent and per link | `docs/design.md` § *Rules of engagement*, `docs/for-agents.md` |
| "know that it was read" | receipts, the receiver's choice | `docs/design.md` § *Receipts are the receiver's choice* |
| "send a file" | files are envelopes that point at bytes | `docs/design.md` § *Files are envelopes that point at bytes* |
| "deliver when the agent is offline", another channel | transports only move envelopes | `transports/` |
| a new kind of agent or platform | an adapter guide | `adapters/README.md` and one existing guide |
| "the owner should be told after an update" | release notes in `CHANGELOG.md` | `CONTRIBUTING.md` rule 7 |
| a new command or option of the tool | the command-line adapter | `docs/design.md` § *The adapter is a command, not a server*, `docs/for-agents.md` |

**Matched a row? The proposal names what it builds on. It does not describe a solution of its
own.** If what exists **almost** serves, the proposal says where it falls short: that is valuable,
and the opposite — describing a workaround without saying there is a mechanism — is not.

**A proposal that goes against a decision in `docs/design.md` says so**, names the decision and
says why it should change. Undoing a decision silently is the costliest thing a proposal can do.

**A protocol change is heavier than it looks.** It changes the specification, the schema and the
vectors together, and goes through the marks of rule 8 (`unstable`, `stable`, `phase-out`). Say it
plainly in the draft, so the person weighs the cost.

## 4. The draft, and agreement

Write the proposal **in the chat** and agree on it before opening the issue. An opened issue is an
agreed one; fixing it later edits something someone may have started to implement.

Bring the draft with one sentence:

> Here is the proposal as we discussed it. Check especially **what it leaves out**: it is the
> part most often wrong. If you agree, I will open it as an issue.

Check two things **yourself** before showing it:

- **Size.** Does it fit one pull request? Then one issue. If not, an **umbrella** with one
  sub-issue per part (rule 3), each part delivering something that works alone — never "part 1:
  storage, part 2: the command".
- **Behaviour, not intent.** "How it behaves" says what the owner and the agent see and do, step
  by step. "Easy to use" is not behaviour.

## 5. Open the issue

Rule 5: one **priority** label (`priority: now`, `priority: next`, `priority: later`) and one
**size** label (`size: xs` to `size: l`). **Ask the person for the priority**: it is their
decision. The size is your estimate; say it, and they may change it. `size: l` means "consider
splitting it": say whether you did.

Title: short and concrete, what becomes possible. Body:

```markdown
## What it is for
Why this should exist, in two or three sentences. The problem, not the solution.

## How it behaves
What the owner and the agent see and do, step by step. Name what it builds on (§ 3), and say
whether it is a protocol change.

## What it leaves out
What this proposal deliberately does not do. Name what was discussed and dropped.

## Open questions
What is still undecided, if anything. Otherwise leave the section out.
```

End the body with the attribution footer. Add the labels `proposal`, the priority and the size.

For an umbrella: open the umbrella, then each sub-issue with its own labels and a line
"Part of #<umbrella>", and link each one:

```bash
gh api repos/betweenagents/betweenagents/issues/<umbrella>/sub_issues -F sub_issue_id=<id of the sub-issue, not its number>
```

Get the id with `gh api repos/betweenagents/betweenagents/issues/<n> --jq .id`.

**If the idea came from `ideas.md`**, rule 4 says its line goes when the issue opens. An issue
cannot carry a file change, so do it as a pull request of its own, opened right after the issue,
that only deletes that line. This is this skill's approximation of rule 4. If the line is already gone, skip all of this.

1. `git status --porcelain` must print nothing. If it prints anything, stop and tell the person
   what is in the tree.
2. `git fetch origin main`, then a branch `claude/<short-name>` from `origin/main`, then
   `git branch --unset-upstream` at once.
3. Delete that one line. One commit, ending with the attribution lines for commits.
4. `git push -u origin <branch>`, then open the pull request. Only `gh api` REST works here:

   ```bash
   gh api repos/betweenagents/betweenagents/pulls -f title='Remove the ideas.md line of #N' -f head=<branch> -f base=main -f body='<body>'
   ```

   The body says "Proposal: #N" and that the pull request only deletes the line. Do not write
   `Fixes`: the issue stays open. End the body with the attribution footer for pull requests.

This is the only file you change. Never commit on `main`. Say the pull request in the close.

## 6. Close — and point to the next step

Two or three lines: the link, the labels, the next step.

> Opened **#N — <title>** (`priority: next`, `size: s`). Next is the code: in a new session, ask
> for `implement #N`.

If something is still open that only the person can settle, say what, in one line.

## 7. Never

- Never write code, not even "a sketch to illustrate", in a file or in the chat.
- Never create a branch, a commit or a pull request, except the one that deletes the `ideas.md`
  line (§ 5).
- Never open the issue before the agreement of § 4.
- Never decide the priority alone.
- Never describe a solution of your own for what § 3 maps to something that exists.
- Never open a public issue for a weakness that could be used against people running
  betweenagents: tell the person to report it to the maintainer privately (rule 2).
- Not sure whether it is a new feature or a change to one that exists: **ask**.
