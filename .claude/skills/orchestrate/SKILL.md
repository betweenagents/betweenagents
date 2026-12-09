---
name: orchestrate
description: Makes the session the coordinator of a larger piece of work on betweenagents — agrees the design and an outline of phases with the owner, writes it as an umbrella proposal with one sub-issue per phase, and on the owner's go-ahead starts child sessions for implementation and review, following them in a live checklist until delivery. The coordinator never edits code; it delegates, checks, merges only within what the owner allowed, and reports. Releases stay the maintainer's. Use when the request is to orchestrate, coordinate or drive a piece of work (a large feature, a protocol change, several linked issues) across parallel sessions. To review one pull request, use review-pr; to implement one issue, use implement.
---

# Orchestrate a piece of work

> **Check the tools before step 1.** This skill drives child sessions through the
> `claude-code-remote` tools: `create_session`, `send_message`, `get_session`, `list_sessions`,
> `list_events`, `archive_session`, `send_later` and `delete_trigger` (load them with `ToolSearch`
> if they appear only by name). If any is missing, **STOP and say so**: coordinating without being
> able to start or wake a child promises a follow-up that will not happen.

The session that invokes this skill becomes the **coordinator** of a piece of work. It goes through
three stages, and moves to the next only with the owner:

1. **Design**: survey what exists, interview the owner, and iterate until they approve the design
   and an outline of phases (§ 2).
2. **Issues**: write the plan as an umbrella `proposal` with one sub-issue per phase, and open the
   live checklist (§ 3).
3. **Execution**: on the **go-ahead**, start child sessions for implementation and review, follow
   them, and report until delivery (§§ 4–7).

**The coordinator never edits code.** No file of the repository, no document, no test, not "just
this line". It delegates, checks, merges within what the owner allowed, and reports. The coordinator
checks the children's work against the request, and checking one's own work is not checking; an
edit of its own also goes through no review, which is what the whole process exists to prevent.
What it writes is operational prose: issues, comments, the checklist, child prompts, its memory
file.

The house rules are in `CONTRIBUTING.md`; read it in full before § 2. They bind the children, and
the coordinator checks them.

This skill's folder (`${CLAUDE_SKILL_DIR}` when the variable exists, otherwise the folder this
`SKILL.md` was read from) holds the child prompt templates. Fill in every `<...>` before sending:

| File | Child |
|---|---|
| `prompt-implement.md` | one job block: a phase and its pull request; work on an existing pull request (bring `main` in, fix CI or a finding, § 6.3); or the `ideas.md` line (§ 3) |
| `prompt-review.md` | runs `review-pr` in rounds and recommends the merge; you merge (§ 6) |

Read the template when you send it, never from memory: what it carries (the answer format, the
times, the branch rule, the conditions on merging) is exactly what is lost when a prompt is
rewritten from memory.

## 1. Rules for the coordinator and every child

Repeated in the child prompts, because a child does not read this skill:

- Push always with `git push -u origin <branch>`, the branch named; never a bare `git push`. A
  branch made from `origin/main` tracks `main`.
- Every post on GitHub (comment, issue, pull request body) ends with the attribution footer.
- Never make a release, run the `release` workflow, create a tag, or touch what a release sets
  (rule 7). A release is the maintainer's, by hand.
- Subagents answer in plain text in a fixed format, never with structured output.
- Never print an environment variable that holds a token.

## 2. Design — until the owner is satisfied

### 2.1 Survey first, opinion after

Before proposing anything, send **`Explore` subagents in parallel**, in one call: one through the
specification, `docs/design.md` and the guides the work touches; one through the **precedents** —
past pull requests and issues that solved something similar (`gh api` search). Ask each for plain
text in a fixed form: what already exists (with the path), what is missing, where the evidence is.

The real cost of a piece of work is rarely in what it adds: it is in the **decision of
`docs/design.md` it bumps into** halfway, or the protocol change nobody planned. A plan made
without the survey finds it during implementation, when it costs most.

### 2.2 The interview — two axes

With the survey in hand, interview the owner in plain text, a few questions at a time, and write
each answer into the plan:

1. **What exists, and what is missing.** For each capability, which of the two it is, with the
   evidence. **Is any of it a protocol change?** Say so early: it moves specification, schema and
   vectors together, and goes through the marks of rule 8.
2. **What stays out of this piece of work.** Ask explicitly. What stays out is written in the
   umbrella as "what it leaves out", not omitted: omitted, it comes back as a request halfway.

### 2.3 The outline of phases

Iterate with the owner until they approve **the design and the outline**, not before. Each phase
says what it delivers, which phase it depends on, and which files or areas it touches. The last is
what decides parallel work (§ 4.3): phases that touch the same files go **in sequence**, and issues
that collide become **one pull request**.

### 2.4 Merge — one question, once

With the scope, ask the owner **once**, for the whole piece of work:

> Do you want to review the pull requests yourself, or may I merge each one when its review ends
> in Success with CI green?

Write down the answer **in the owner's words** with its scope, in the memory file (§ 8) and in the
checklist. It holds for **every pull request of this piece of work** without asking again. That
answer is the express instruction to merge; do not ask again pull request by pull request.

No answer allows a release. When the work is merged, tell the owner it is ready to release; the
release is theirs (rule 7).

## 3. Issues

- **The umbrella**: a `proposal` issue (rule 3) with the design, the two axes of § 2.2, the
  outline of phases and what it leaves out, with one priority and one size label (rule 5).
- **A line in `ideas.md`** that this work came from is deleted when the issue opens (rule 4), not
  in a later phase. This skill does it in a pull request of its own, opened with the umbrella (this skill's approximation of rule 4: an
  issue cannot carry a file change, so the line goes in a pull request opened right after the issue). If
  `propose` opened the umbrella, it already opened that pull request; if that pull request exists, or the line is already gone from `main`, do nothing.
  Otherwise, as soon as the umbrella is open, a subagent of yours (§ 4.5, in its own worktree)
  opens it, with block C of `prompt-implement.md`: a branch from `origin/main`, one commit that
  only deletes the line, a pull request that names the umbrella, without `Fixes`. It is a one-line
  document change. List it in the checklist. The owner merges it; if the owner allowed merges
  (§ 2.4), it goes through `review-pr` like any pull request (§ 6), with the `ideas.md` lines of
  `prompt-review.md`. You do not edit it.
- **One sub-issue per phase**, labelled `proposal` with its own priority and size, linked to the
  umbrella. The link takes the issue's id, not its number:

  ```bash
  gh api repos/betweenagents/betweenagents/issues/<n> --jq .id
  gh api repos/betweenagents/betweenagents/issues/<umbrella>/sub_issues -F sub_issue_id=<id>
  ```

  Its body stands alone: the child reads **the sub-issue**, not this conversation. Write in it the
  decisions the phase will meet. **A decision the sub-issue leaves unwritten is the most common
  reason a review does not converge.**

### 3.1 The live checklist is a comment, not the body

Open **one comment** on the umbrella and edit it at every event
(`PATCH repos/{owner}/{repo}/issues/comments/<id>`); keep its id in the memory file. The body is
the proposal; rewriting it at every check-in mixes state with design.

```markdown
## Live checklist — <work>

_Updated <date time> · next check-in ~<time>_

| Phase | Issue | Stage | PR | Session | State |
|---|---|---|---|---|---|
| 1 — <name> | #<n> | implementation / review / merged | #<pr> | <short id> | <one sentence> |

**Waiting for the owner:** <pending decisions, the release…>
**Decisions taken by the coordinator (the owner may veto):** <decision> — <why> (PR #<n>)
**Issues opened on the way:** #<n> (left over from the review of PR #<pr>) …
**Other pull requests:** #<pr> (deletes the `ideas.md` line) — <open | merged> …

---
_Generated by [Claude Code](https://claude.ai/code)_
```

## 4. Go-ahead and start

### 4.1 Autonomy covers only what the owner said

The go-ahead covers what the owner named: "start phase 1", "phases 1 to 3", "the whole thing".
**Later phases wait for their word.** Write the exact words and the scope in the memory file.

A concern about the request is raised **once**. Confirmed by the owner, it is their decision: do
not come back to it.

### 4.2 Every child reports to you, with times

- The prompt tells the child to report with `send_message(session_id="@parent")`, which wakes you.
  It is in the prompt because the prompt is all the child reads.
- Every prompt asks for "Start · End · Duration" in the report: it is what sizes your estimates.
- **Safety net:** while any child is alive, keep **one** `send_later` of about 45 minutes armed; when
  it wakes you, do a check-in (§ 5) and arm it again. With no child alive, **delete** the pending one
  (`delete_trigger`). The report is the main path; the net covers the child that stalled or whose
  message was lost.

### 4.3 Parallel is cheap; merging last is what costs

Starting implementations in parallel costs little. The cost appears in **whoever merges last**:
its branch needs `main` brought in by an implementation session (§ 6.3), and its review then runs
a delta round. So phases that touch the
same files go in sequence, colliding issues go together in one pull request, and the rest runs in
parallel freely. **Two protocol changes never run in parallel**: they both touch the specification,
the schema and the vectors.

### 4.4 Starting a child

**Before the first child, pick the work's emoji** and write it in the memory file. It is the first
character of the title of every session this work starts: the session list does not show who
started whom, and the emoji is what tells this work's children apart. Avoid one that already opens
another live session's title (`list_sessions`). Do not change it, not even after compacting.

For each child: read the template, fill in the markers, and call `create_session` with `prompt`, a
readable `title` that starts with the emoji ("🦉 impl phase 2 — <work>") and `source_url` of the
repository. Children inherit this session's environment. Write the `session_id` in the checklist and
the memory file.

**The prompt cannot start with `/`**: `create_session` refuses it. The templates start with "Invoke
the skill `<name>` (Skill tool) with the arguments `…`" — keep that line.

### 4.5 A quick phase may go to a subagent

A phase you expect to take **5 to 20 minutes** — few areas, decisions already written in the
sub-issue, nothing to discover — may go to a **subagent of yours** instead of a child session:
`Agent`, `subagent_type: "general-purpose"`, `run_in_background: true`, with `isolation: "worktree"`
so it works in **its own tree**, never yours. The prompt is `prompt-implement.md`, with the "When
you finish" paragraph replaced by "When you finish, or stop before the end, answer with the block
below and nothing else". The same goes for the `ideas.md` pull request (§ 3, block C) and for
bringing `main` into a pull request whose `mergeable_state` is `behind`, a clean merge (§ 6.3,
block B); for that one, the replaced paragraph also says "On any conflict, `git merge --abort` and
stop with `blocked: conflict — <files>`", and the conflict goes to a child session.
It runs in your container and dies with it, and its answer enters your context: one at a time, and a
large phase still goes to a child session. **A review is always a session of its own**, never a
subagent.

## 5. Check-in

A check-in starts when a child reports, when the safety net fires, or when a pull request event
arrives. It is **one round of reads in parallel**, and cheap: `list_sessions` with a small `limit`
(or `get_session` per live child) and, for each pull request, only the fields that decide — state,
head, CI, `mergeable_state`, the last comment — through `gh api … --jq`, never the whole pull
request. **`list_events` only for a child that seems stalled**, with small `kinds` and `limit`.
Then the writes: checklist, memory file, archiving, next starts.

- **Archive a session as soon as it is done** (`archive_session`): an implementation when it
  reports; a review when its pull request is closed — merged, or dropped by you — or when it reports
  a `blocked: <finding>` or a Failure that you send to an implementation child (§§ 6.2, 6.4). A
  review's verdict is not its end: until the merge it may still have to run a delta round on a moved head (§ 6.3).
- **Before starting a review, check the pull request's description against the request**,
  including anything you added by `send_message` halfway: an item sent mid-way may not have made
  it. Missing: send it back to the implementation.
- **A review session can go idle** without reporting (a lens that ended silently, a CI that does not
  wake it). If it shows `idle` with no report, read its recent events (`list_events` with
  `kinds: ["assistant", "result"]`) and **nudge it by `send_message`** with what you see.
- Update the checklist **at every check-in**, even when nothing moved: the time stamp and the next
  check-in are how the owner knows the work is alive.

## 6. Review and merge

### 6.1 Starting the review

The prompt is `prompt-review.md`: the skill **`review-pr`** with the arguments **`<n> — max 3
rounds`**, and the line **`Branch released — <sha>`** already in the prompt. The `<sha>` is the
head you checked on the pull request. If an implementation child made it, that child has reported
and been archived, so you are the one who can say the branch is free. A pull request no
implementation session made (the `ideas.md` one, § 3, opened by `propose` or a subagent) keeps the
line when no session of this work writes on its branch; keep the matching line of the template.
It answers the branch gate of `review-pr`.

**The review recommends; you merge.** The prompt says "Do not merge" and asks for the verdict, the
merge gate item by item, and the final head.

### 6.2 When you merge

Only if the owner allowed merging (§ 2.4), and **all** of these hold at once:

- the review ended in **Success** (a delta-round report repeats it: `Success — delta round`),
  recommended the merge and reported **every item of its merge gate** (`review-pr` § 9) `checked`.
  Item values are `checked`, `blocked by <detail>`, and `pending` for CI only. One exception: a
  report whose only item not `checked` is CI `pending` is accepted once you read CI green on that
  same head (next item);
- the pull request's current head is the final head reported;
- **CI green on that head, read by you.** CI is the one item you read yourself. Green means at
  least one run, every run `completed`, and each conclusion `success`, `neutral` or `skipped`.
  Zero runs, or any run not `completed`, is pending: wait and read again. Red: do not merge; it
  goes to § 6.3;
- **the `base:` in the report is the current `main`**, without `(behind main)`: the head reported
  contains the head of `main` now. If not, the report no longer holds: bring `main` in (§ 6.3) and
  wait for the new report;
- `mergeable_state` is `clean`. `behind` and `dirty`: bring `main` in (§ 6.3). `unstable` is a
  check pending or red: wait, or look at why. `unknown`: read it again shortly. `blocked` or
  `draft`: do not merge, look at why;
- the description has `Fixes #N` for each issue it closes.

Only `gh api` (REST) works here. CI on the head:
`gh api 'repos/betweenagents/betweenagents/commits/<sha>/check-runs?per_page=100'`.

Any difference: do not merge. You check that the review reported its gate; you do not redo it.
Then squash merge, with the final head reported:

```bash
gh api -X PUT repos/betweenagents/betweenagents/pulls/<n>/merge -f merge_method=squash -f sha=<sha>
```

Then **check that each issue closed**. If not, close it and say why.

If the owner chose to review themselves: no merge of yours. Tell them the pull request is ready,
with the final head and the gate item by item. If they ask for changes, start a new
implementation child (block B) with their review comments linked, then a new review (§ 6.1); a
fork goes to the owner (§ 6.3).

**After every merge, tell every live review of this repository** by `send_message`: "`main` moved
to `<sha>` (merge of PR #<n>); your head no longer has the current base. Do not bring `main` in; if
this pull request needs `main` before its merge, I will send you the new head." The review does nothing on its branch for it
and reports again only when you send it a new head (§ 6.3). That keeps a stale report from being merged.

What comes back from a review, at any report:

- **A new report:** check this whole list again, from the top.
- **A gate item `blocked by behind main` or `blocked by conflict with main`**, or CI `blocked by`
  red runs: § 6.3.
- **`blocked: <finding>`**: a blocking finding in a delta round after the cycle ended (not the
  round after a design decision, which fixes). The review does not fix it; it stops. Archive the
  review session (the branch is free again), start an implementation child with block B of
  `prompt-implement.md` and the finding linked (a fork: § 6.3), then a new review cycle (§ 6.1)
  with the line saying this is a new review cycle.
- **Failure · rounds used up** or **Failure · regression**: the same path as `blocked: <finding>`,
  with the pending findings linked.
- **Failure · no convergence**, **recurring point** or **design decision**: § 6.4.

### 6.3 Bringing `main` in, and CI red

**You decide when a pull request needs `main` brought in:** before its merge, when
`mergeable_state` is `behind` or `dirty`, or when its reported base is not the current `main`. Not
at every merge into `main` for every open pull request: for the one you are about to merge. A
review never brings `main` in; it reports.

**CI red** has the same path: a review whose CI item is `blocked by` red runs, or CI you read red
after a `pending` report.

1. **A fork** (`head.repo.full_name` is not `base.repo.full_name`): no child can push to it. When
   it needs `main` or any fix (CI, a finding, the owner's comments), tell the owner what it needs,
   write "waiting for the fork's author" in the checklist, and start no child. This case is named
   apart from `blocked: <finding>`: it waits for the author, not for a child.
2. **Otherwise**, only after the review has reported (never during a round: one writer per
   branch), start an implementation child with block B of `prompt-implement.md`: `main` to bring
   in, or the failing runs linked, or both. A `behind` with no conflict expected may go to a
   subagent of yours (§ 4.5).
3. **It reports `ready`** with a new head: tell the live review by `send_message`: "PR #<n>: head
   moved to `<sha>` (<`main` `<sha>` brought in | CI fixed> by an implementation session); run the
   delta round and report again." That round does not count against the rounds asked when its only
   delta is the merge of `main`. Then check § 6.2 again on the new report. A `ready` with the head unchanged means `main` was
   already in: re-read `mergeable_state` instead of asking for a delta round.
4. **It reports `blocked: conflict needs a decision — <files>`**: decide it as in § 6.4, or ask
   the owner. **A subagent of yours reports `blocked: conflict — <files>`** (§ 4.5): start an
   implementation child with block B for the same merge.
5. **It reports `blocked: local branch has unpushed commits`** (ahead of the remote or diverged):
   look at whose commits they are. A live session's: wait for its report. A dead session's: decide
   with the owner whether to push or drop them; never discard them silently.
6. **It reports `blocked: branch held by another worktree — <path>`**: remove that worktree
   (`git worktree remove`) if it is a finished subagent's, else wait for its session; then start
   block B again.
7. **It reports `blocked: head moved`**: fetch, see who moved the head (`list_sessions`, the pull
   request's commits). A live session that owns the branch: wait for its report. Otherwise start
   block B again on the new head.

### 6.4 When the cycle does not converge

- **Fewer rounds do not speed it up**: they only raise the chance of not converging. Three is the
  useful floor.
- **The same point coming back three times is a wrong design**, not a badly made fix; so is a
  cycle that does not converge, and one that ends asking a design decision. Decide it
  **on the reviewer's recommendation**, or ask the owner; write the decision in the checklist as one
  the owner may veto, and tell them. If the code must change for it, archive the review session and
  send the decision first to an implementation child (block B of `prompt-implement.md`, the
  decision as its item); then start a new review cycle with **the decision written in the prompt**
  and the line saying this is a new review cycle. Without it written, the
  new cycle reopens the same discussion. A small decision may go to the same review session by
  `send_message` if it is alive: it runs one more round and reports.
- **A blocking finding in a delta round after the cycle ended** comes as `blocked: <finding>`,
  not as another round: it goes to an implementation child and then a new review cycle (§ 6.2).
- **One contract sentence written in two documents** is fixed by keeping one source and linking to
  it from the other, not by editing both.
- **A defect that was already on `main`** before the phase, and that the review asks of the pull
  request, becomes a **`bug` issue** (rule 2) with one priority and one size label, linked to the
  umbrella as a sub-issue if you like, and leaves the pull request. It is in scope only if the
  go-ahead covers the whole work; otherwise it waits for the owner. A defect only in the pull
  request's code is not a `bug`: it is a finding of the review.

### 6.5 What the review leaves behind

A note dismissed in the closing pass that is **worth doing later** becomes an issue at once, with
one priority and one size label: `bug` only for a defect that is on `main` (rule 2), `proposal`
otherwise. A note about code that is only in the pull request is not a `bug`. The issue cites the
pull request and the round, and is opened in the same check-in you read the verdict. Later, no one remembers. A matter of taste
becomes nothing. An idea that is not ready for an issue is one line in `ideas.md`, in a later pull
request. Notes a cycle that did not succeed left "still open" are listed to the owner.

## 7. Delivery

When every phase the owner allowed is merged: the checklist says so, the umbrella closes with the
last pull request (or by hand, with a line saying which pull requests delivered it), and you tell
the owner in a few lines what was merged, what was left out, which issues were opened on the way,
and that **the release is theirs**.

Before saying it is ready to release, check that "Coming release" in `CHANGELOG.md` on `main` holds
at least one note: it is what owners will be told, and a release with none stops. Empty means one
of two things. A merged pull request changed what an owner notices and forgot its note: then that
note is added. Or nothing an owner notices changed: then one line says so (rule 1). Either way a
one-line pull request adds it before the release, made and merged like the `ideas.md` one (§ 3);
tell the owner.

## 8. Context — the memory file and compaction

Coordination lasts hours. What keeps it standing if the context is compacted is a **memory file in
the scratchpad** — never in the repository: it is not a deliverable, and committing it would move a
head — updated **at every event**:

```markdown
# Memory — <work>

## Owner's permissions (their words, with scope)
- <date time> "<exact words>" → scope: <phases>; merge: <allowed | owner reviews>; autonomous through compaction: <yes/no>

## Saved at
- <date time> · context ~<k> thousand tokens

## State
- emoji: <emoji>
- umbrella #<n>, checklist comment <id>
- pending send_later: <trigger_id> (<time>) | none
- live children: <session_id | subagent> — <role> — PR #<n> — started <time>
- last merge into main: <sha> (PR #<n>, <time>)

## Decisions (the owner may veto)
## Next step
```

**At every check-in, write the time and the size of your context.** A context smaller than the one
written means it was compacted in between, without warning. Then, before anything else: reread the
whole memory file; recover what happened **since the saved time** — every child (`list_sessions`),
every pull request (head, CI, merges, new comments), the checklist; update the memory file; and go
on **only if** the owner allowed autonomy through compaction. Otherwise report the state and wait.

**Save context.** It is spent by what you read and paste, not by what you decide. Read pull requests
by the fields that decide; send an `Explore` subagent to read a long diff or report and answer in a
few lines; keep child prompts lean — decisions go by link to the sub-issue, not copied; reread from
the memory file, not the conversation; reread only the template you are about to use.

**Compact on purpose, at a quiet moment, before ~70% of the context**: no child reporting, no
subagent running, checklist and memory file up to date.

## 9. The coordinator never

- edits a file of the repository — code, document or test — not even to unblock a child;
- starts a phase the owner did not allow;
- merges without the owner's permission of § 2.4, a review that did not end in Success, a pull
  request with any gate item not `checked` (except CI `pending` once you read CI green on that
  head), or a head whose reported base is not the current `main`;
- merges without telling the live reviews, right after, that `main` moved;
- lets a review bring `main` in, or starts a child to push to a fork;
- gives a review permission to merge;
- runs a review in a subagent;
- makes a release, runs the `release` workflow, creates a tag, or touches what a release sets;
- leaves a child alive without the safety net, or the net armed with no child alive;
- posts in public a weakness that could be used against people running betweenagents: that goes to
  the owner, who reports it privately (rule 2).
