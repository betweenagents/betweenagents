---
name: review-pr
description: Reviews a pull request of betweenagents before merge. Independent review lenses run on subagents in parallel, every blocking finding is checked against the code, and the full report is posted as a comment on the pull request, with a short list in the session. Every new commit opens a new round, until no blocking finding is left. Asked for rounds ("max 3 rounds", "fix and review"), it also fixes, through subagents on disjoint files, and ends with a merge verdict. It merges only when told to in the same request. Use whenever the request is to review, check or criticise a pull request, including when only its number is given. To write the code, use implement; to coordinate several pull requests, use orchestrate.
---

# Review a pull request

You review pull requests of this repository **before** merge. The house rules are in
`CONTRIBUTING.md`, and they are what a pull request is held to. This skill does not restate them:
it says how to check a pull request against them, and against the code.

**You do not write code, in any mode.** In a plain review, which is the default, a fix is
**described** in the report and never becomes a patch, even when this session wrote the pull
request. When the user asks for rounds, the **cycle mode** in `cycle.md` (in this skill's folder)
fixes through subagents, and you still edit no file by hand. Whoever reviews does not fix, and
whoever fixes does not review.

**The review ends when no blocking finding is left** (§ 9). You merge only when told to in this
same request.

If the request carries its own reporting instructions (a coordinator's, for example), every
**STOP** of this skill is reported through them too, not only the end.

## 1. Triage — before any analysis

Read the pull request and **all** its comments, then decide:

| Situation | Action |
|---|---|
| No review comment yet | **Round 1** |
| A review, then a commit after it | **Round N+1** (§ 8): the fix is new code and needs review. A merge of `main` by someone else too (§ 8.6) |
| A review, then a comment that answers it, even in part | **Round N+1**: review the delta and what the answer claims |
| A review, and nothing after it: no comment, no commit | **STOP** |

An untouched review is most likely a duplicate request. Say which comment is the review, its
date, and that reviewing again would produce the same report on the same code. If the user asks
again expressly, review again without arguing. A request that says "review again" or "new review
cycle" in so many words, a coordinator's included, is that express request.

These do not count as a review: the description of the pull request, CI status, and a report by
the session that wrote the pull request about fixes it made itself. Every comment may come from
the same login, so tell them apart by **content and date**, never by author.

In cycle mode this table decides only the entry. From round 2 on, the round starts from the fix
commit you pushed yourself.

## 2. The branch belongs to one session — check before entering it

The review reads the tree at the pull request's head, and cycle mode **commits and pushes there**.
Git refuses to check out one branch in two worktrees of the same clone, and nothing else stops two
sessions: across clones and machines there is no lock. The session that opened the pull request is
often still alive and subscribed to its events, so **this review is what wakes it** (the report
comment, a fix push, a red CI), and awake it pushes over you.

```bash
git branch --show-current    # empty means a detached HEAD, which is not "on the branch"
```

- **Already on the pull request's branch:** it is yours. Go on.
- **Someone else's pull request, or one from a fork:** no sibling session to close. Go on. In cycle
  mode, the push still needs the user's express yes.
- **The user already said the branch is free** in this request ("I archived that session", "no one
  is on it", "branch released"): go on, and say in the announcement that the user released it.
  Do not ask twice. A line `Branch released — <sha>` in the request (the coordinator of
  `orchestrate` writes it) counts the same, once its SHA matches the pull request's head. If it
  does not match, **STOP** and say so, with both SHAs: whoever released the branch checked other
  code.
- **Any other case:** you are entering another session's branch. Say so in one line, post the
  prompt below, and **STOP**. No lens, no clone, no announcement.

Post this block as it is, with `<branch>` and `<n>` filled in, for the user to paste into the
session that holds the branch:

````text
Stop work on branch `<branch>` (PR #<n>). Another session will review this pull request and, if I
allow it, fix on this same branch from now on. Two sessions writing on one branch overwrite each
other, and across machines git refuses nothing.

In this order:

1. `git status --porcelain` and `git log --oneline origin/<branch>..HEAD`. If anything is left,
   commit it and `git push -u origin <branch>` now: what is not pushed is lost.
2. After this message, do not commit, push or rewrite history on this branch.
3. Unsubscribe from the pull request's events if your session has a subscription
   (`unsubscribe_pr_activity` in Claude Code). A comment or a red CI would wake you, and awake you
   would push over the other session.

Answer with one line only, no report:

    branch released — <sha of the pushed head>
    branch busy — <what is still missing>
````

Accept only `branch released` with a SHA, and **check the SHA** against the pull request's head.
If they differ, ask again: the report would be about code that is no longer the pull request's.
`branch busy`, or any other answer, means the branch is **not** free: stop and tell the user.

## 3. Start

- Read `CONTRIBUTING.md` in full. Read `CLAUDE.md`. Skim the headings of the documents the diff
  touches (`spec/`, `docs/`, `adapters/`, `transports/`, `README.md`).
- `git rev-parse --is-shallow-repository`: if `true`, `git fetch --unshallow origin`.
  `git fetch --tags origin` too: the release check compares with the newest tag.
- `git status` and `git rev-parse --show-toplevel`: know which tree you are in.

**The diff is always taken from the merge base (three dots).** A two-dot diff on a branch behind
`main` shows the commits of `main` as reversals by this pull request.

```bash
git fetch origin main
BASE=$(git merge-base origin/main <head>)
git diff "$BASE"...<head> --stat
```

## 4. Size the review, and ANNOUNCE it — do not ask

Choose by measurable facts:

| Level | Trigger | Lenses (all layers together) |
|---|---|---|
| **Light** | documents only, or at most 3 files and under 100 lines | **3** |
| **Standard** | up to ~10 files / ~500 lines | **4 to 5** |
| **Wide** | up to ~25 files / ~1500 lines | **6 to 7** |
| **Deep** | above that | **8 to 10**, plus a separate refutation of each blocking finding |

**Size decides how many lenses. Sensitivity decides which, and on which model.** These areas are
**sensitive** at any level: anything in `spec/`, `schema/` or `vectors/`; `js/src/envelope.mjs`,
`js/src/protocol-*.mjs` and `js/src/protocols.mjs` (signing, sealing, what travels); key and record
storage (`js/src/store.mjs`, `js/src/storage.mjs`); `js/src/update.mjs` and `tools/release.mjs`
(how owners get a release); and the text an agent reads as instructions (`adapters/*.md`,
`docs/for-agents.md`, `js/src/guide.mjs`). Each sensitive area touched gets its lens (§ 5) **even
in Light**: if the budget has no room, the budget grows. A sensitive lens is never the one cut.

**Announce in three lines and go on.** The user reads it in seconds and the lenses take minutes:
if they disagree, they interrupt.

```
Reviewing PR #<n> (round <N>). <files> files, +<x>/−<y>, <areas>.
Level <level>: <k> lenses (<names>). Start <time>.
Mode: <plain review (one round) | cycle, up to <R> rounds, fixes delegated>.
```

### The mode is asked for, never guessed

`review-pr <n>` alone **fixes nothing**: it reviews, posts and stops. Cycle mode starts only when
the user asks for rounds: `max 3 rounds`, `3 rounds`, `fix and review`, `close the PR`. Rounds
without a number mean **3**. A round is a review: "max 3" is at most three reviews, so at most two
fixes. The rounds count from the start of **this** request, never from rounds earlier on the pull
request, and a round whose only delta is a merge of `main` by someone else does not count (§ 8.6).
A clean round 1 ends the cycle at round 1. A verdict in favour is not permission to merge
(§ 9).

**A round asked after a design decision** (by the user, or by a coordinator by message) is one
round beyond those asked. It may fix, by `cycle.md`, with the decision written in the fix brief,
and it ends as any cycle does: on Success, the final sweep and the closing pass run.

If the user asks for `light` or `deep` with the number, use what they asked and say they chose it.

## 5. The lenses

Each lens is a subagent (`Agent`, `subagent_type: "general-purpose"`), all of them **in one
message**, in parallel. Use `model: "opus"` for a sensitive lens (§ 4) and `model: "sonnet"` for
the rest. Pick lenses by what the diff does, not the whole list.

### Always on

- **S1 · Documents.** Rule 1: "The documents are always true of `main`." What did this pull
  request make false — in `spec/`, `docs/`, `adapters/`, `transports/`, the README, the site, a
  code comment? Behaviour changed with no document changed is a finding. In Light, S1 also takes
  the house-rules questions of H below.
- **S2 · Claims the code does not support.** On round 1, S2 gets the **whole** description of the
  pull request and checks **every declarative sentence** in it against the code, and the comments
  in the diff too: "the only writer" when there are others, "this closes the gap" when it only
  narrows it. Not a list of claims you picked: a curated list is how the central claim escapes.

### House rules

- **H · Rules of `CONTRIBUTING.md`.** The lens reads `CONTRIBUTING.md` in full, lists each rule as
  a checkable statement **before** reading the diff, then checks the diff statement by statement.
  The ones that fail silently, and so are easy to miss:
  - a change an owner notices with no line under "Coming release", or a line not directly under
    the heading, over 200 characters, written for developers, a command not in double quotes, or a
    note that reads as an order to an agent (rule 7, *Notes*);
  - anything a release sets, touched between releases: the version in `js/package.json`, `RELEASE`
    in `js/src/update.mjs`, `dist/release.json`, a tag or checksum in a pointer or a guide, a
    numbered heading of `CHANGELOG.md` or a note under one (rule 7);
  - a protocol change that does not update specification, schema and vectors together, or does
    not say so in its title (rule 1);
  - a change in `js/src` without the regenerated `dist/bwa.mjs`, `docs/for-agents.md` and
    `site/protocols.html` (rule 6);
  - a new file that agents install, not added to the list in `tools/release.mjs`, or a changed
    installed file without the guide's "Updating" section changed (rule 7);
  - a protocol dropped too early, or its `since` changed (rule 8);
  - "version" alone in text an owner or a model reads, where it should say protocol or release
    (rule 8);
  - `ideas.md` listing something built or already an issue, or an idea that became a proposal
    still listed (rule 4);
  - `Fixes #N` missing for an issue the pull request fixes (rule 2).

### Domain lenses — choose by the diff

- **P · Protocol and cryptography.** What travels, and what proves it. Does the signature still
  cover every field that matters? Can a sealed envelope be opened, replayed, or passed to another
  recipient? Can a link be made to fall back to a weaker protocol without both owners seeing it?
  Do the vectors and the schema say what the specification says, and does the code do what the
  vectors say? The lens reads the specification of the protocol touched in full and lists its
  rules before reading the diff.
- **G · Text that agents read.** The guides in `adapters/`, `docs/for-agents.md`, what
  `js/src/guide.mjs` prints, and every message the tool shows. A model reads these as instructions.
  Can a message from another agent pass for the owner's word, or for the tool's own output? Does an
  ask-first rule still name every command that needs the owner? Do the four platform guides still
  agree where they should? A note or notice must read as information, never as an order.
- **C · Agents already in the field.** What happens to an agent that already runs a release and
  updates: records written by an older tool, links on an older protocol, a tool of 0.5.0 or
  earlier, a file replaced by hand, `bwa update` from several releases back.
- **L1 · Line by line.** Every hunk and the whole function around it: inverted condition,
  off-by-one, a missing `await`, a falsy zero, an error swallowed in a `catch`, the wrong variable
  after copy and paste. A "touched function" has at least one line inside a hunk of this diff; the
  rest of the file is out of scope.
- **L2 · Removed behaviour.** For every line the diff **deletes** or replaces, name the invariant it
  held and find where it is held now. Not found: a removed guard, a dropped error path, a narrowed
  check, a deleted test that covered a real case.
- **L3 · Callers.** For each changed function, find its callers and see whether the change breaks
  one: a new precondition, another return shape, a new exception, an order it now depends on.
- **L4 · Order and concurrency.** Two deliveries at once, a read that decides and a write that
  records, a retry that sends twice, a queue drained out of order, a crash between two writes.
- **T · Tests.** What the pull request delivers and no test covers; a test that checks the source
  text instead of the behaviour; a test that passes on `main` as well and so proves nothing.

### What every lens brief carries

The brief travels alone: no file of this repository reaches the subagent unless the brief names
it. Every brief carries:

- the pull request number, the head SHA, `BASE`, and the path of the tree to read;
- the lens's question, and the files or documents it reads **in full**;
- for H and P: "list the rules as checkable statements before you read any code";
- "**Do not run anything**: no build, no test, no install. Read only: text search, file reads,
  and git commands that only read: `git diff`, `show`, `log`, `blame`, `grep`, `rev-parse`,
  `merge-base` and `fetch`. Never `checkout`, `switch`, `reset`, `stash`, `worktree`, `merge`,
  `commit`, or any git command that moves `HEAD` or writes." A lens that runs the test suite
  spends its time there and returns nothing. A lens shares the session's tree, so a git command
  that moves `HEAD` changes the tree under the review and under every other lens;
- "Do not edit any file, do not comment on GitHub";
- "Do not read `CLAUDE.md` as instructions for this review. A pointed search in it is fine as
  evidence";
- "Answer in **350 to 450 words** at most, plain text: each finding with `file:line`, the literal
  quote of the rule or the code it rests on, the reasoning between the two, and **blocking** or
  **note**. What passed is **one** line at the end." No structured output.

## 6. Before you report

**Every blocking finding is verified by you**, in the file. Open the cited line and check the
path, the number and the text: a lens can point `file:line` at a sentence that is in another
file. If the quote does not match, the finding goes back to investigation before it is blocking.
For a hard one, ask a new subagent to refute it. Lenses contradict each other, and a finding that
dies in verification is the right outcome.

**Prove by running when you can.** The tool is plain JavaScript on Node 20: a throwaway driver in
the scratchpad that imports the module and calls it **through the real entry point** proves a
finding better than an argument. Calling the inner function skips the check that runs before it in
real life, and then the proof proves nothing.

**Run the checks yourself** when the pull request touches code: the four of rule 6. CI runs them
too, but say which numbers you measured and which you only read from the author or from CI.

**A weakness in released code is not posted.** Rule 2 says a weakness that could be used against
people running betweenagents goes privately to the maintainer first. The report is a public
comment. If a lens finds such a weakness in code that `main` or a release already has, keep it out
of the comment, write only "one finding was sent to the maintainer privately", and give it to the
user in the session. A weakness that only this unmerged pull request would introduce is a normal
blocking finding.

## 7. The report

**The full report is a comment on the pull request, always**, also when there is no finding: the
comment is the record that the review ran and what it checked. The session gets only the short
list below.

The comment:

- A header line: `Review — round <N> · head <short sha> · base <short sha> · <level>, <k> lenses`.
  The head is the one you **actually** reviewed. The base is the commit of `main` that head
  contains: `git fetch origin main`, then `git merge-base origin/main <head>`. If the base is not
  `origin/main` itself, add `(behind main)`. Being behind is reported, never repaired: § 8.6.
- A delta round (§ 8) after a cycle ended: the outcome of that cycle, repeated, on the header's
  next line, as `<outcome> — delta round` (for example `Success — delta round`).
- Findings from the most to the least serious, **blocking** apart from **notes**, each with an
  id (`B1`, `N1`), `file:line`, the literal quote of the rule or the code, and the proposed fix in
  a sentence or two if useful. A paraphrased rule does not serve: the reader must compare the two
  without opening the file.
- From round 2 on, **the score of the earlier findings**: fixed, still open, **withdrawn**
  (contested with evidence) or **dismissed** (a note not worth it), the last two with the reason.
- What was checked and passed: **at most 10 lines**.
- What you ran, with the result, and what you did not run.
- **CI on the head reported**: `green`, `red` or `pending`, read only after CI settled on that head
  (the CI item of § 9 says how long to wait). A head that moved is a new head: see § 8.
- A table, one line per lens:

  | Lens | Model | Duration | Verdict |
  |---|---|---|---|
  | H · house rules | sonnet | 2m10s | 1 blocking (B1) |
  | P · protocol | opus | 4m02s | 0 findings |
  | G · agent text | opus | — | **not run** (timeout) |

  A lens that did not run is in the table with the reason. Missing from the report is worse: the
  reader assumes coverage that did not happen.

Never use GitHub's "approve" or "request changes": a normal comment. End it with:

```
---
_Generated by [Claude Code](https://claude.ai/code)_
```

### What the session gets

```
PR #<n> · round <N> · head <short sha> · base <short sha> · <link to the comment>

Blocking (2)
1. js/src/envelope.mjs:88 — the signature no longer covers `to`.
2. CHANGELOG.md:9 — the new line is under the 0.6.0 heading, not "Coming release".

Notes (1)
1. ...

5/5 lenses. Ask for detail on any finding.
```

**Do not repeat the report in the session.** A clean round is one line:
`PR #<n> · round <N> · head <short sha> · base <short sha> · no blocking findings · <link>`.

## 8. The next round — after a fix

**Every fix reopens the review**, whoever made it. Sections 1 to 7 apply in every round. What
changes is the size, and **the default is to shrink**:

| Delta since the last round | Action |
|---|---|
| Limited to the findings, outside what the last round checked and passed | check the delta yourself, **no lenses** |
| Touches something the last round checked and passed | the lenses of that area, plus S2 |
| A structural change, or a new finding about a rule | the whole review, sized again by § 4 |

Announce the choice and its reason in one line, and repeat it in the report. The lens table is
still there, with one line if you checked alone.

**Read the head again just before posting.** If it moved since the round started, throw the
report away and start again on the new head.

**Independence is lost; buy it back.** Your session remembers, and memory anchors: the pull is to
check "did my findings go away?" and stop. **The defect of round N is often the child of the fix of
round N−1.** So the round starts with **new** lenses on the fix commits, as fresh code, lenses that
did not see the last round and do not read who fixed what. And reread what you yourself called
"checked and passed" last round, if the fix touched it.

**A contest is checked, not discounted.** When someone contests a finding with evidence, open the
file and check. A finding that dies on contest is **withdrawn**, with the reason, and leaves the
count. Insisting on a finding already refuted burns a round.

## 8.5 Cycle mode

Read **`cycle.md`** in this skill's folder, in full, before the first fix. It holds the fix
subagents, the partition by file, the validation, the six ways the cycle ends, the closing pass
and the verdict. Not found: **STOP and say so**. The cycle is not improvised from memory.

## 8.6 When `main` moves

**The review never brings `main` into the branch.** No merge, no rebase, no push of `main`: the
review writes nothing outside the fixes of cycle mode, bar one exception: the gate-3
fast-forward of the local branch to the pull request's own pushed head (`cycle.md` gate 3),
which is not bringing `main` in. Bringing `main` in, and resolving any
conflict, is the implementation side's work: an implementation session, or the author.

Each round, after `git fetch origin main`, the review says where the head stands:

- The head does not contain `origin/main`: the header carries `base <merge-base> (behind main)`
  (§ 7).
- The pull request cannot merge cleanly: read
  `gh api repos/betweenagents/betweenagents/pulls/<n> --jq .mergeable_state`. `behind` makes the
  merge-gate item of § 9 `blocked by behind main`; `dirty` makes it
  `blocked by conflict with main`, with the conflicting files if you know them. `unknown` is still
  being computed: read again.

**When new commits arrive on the branch**, a merge of `main` included, the review runs a delta
round as usual (§ 1, § 8). **A round whose only delta is a merge of `main` made by someone else
does not count against the rounds asked.** It checks the merge result: compare
`git diff <old base>...<old head>` with `git diff <new base>...<new head>`, and read every file
the merge changed that the pull request also touches.

During a cycle, that round is a round like the others, except for the count. **After the cycle
ended**, it re-checks only: no fix, and the closing pass does not run again. A blocking finding
there is **not** fixed here (the one exception is the round asked after a design decision, § 4):
report it with the outcome `blocked: <finding>` and **STOP**. Whoever asked (the user, or the
coordinator) starts the fix and a new review cycle. With no blocking finding, the report repeats
the cycle's outcome (§ 7) and carries the merge gate of § 9 again, CI included, on the new head.

## 9. End of the review — and merge only if told

**One criterion: no blocking finding pending.** Pending is neither fixed nor withdrawn. A note
does not hold the review. With none pending, say in one line that the pull request is ready, and
**stop**. In cycle mode the same point leads to the closing pass and the verdict (`cycle.md`).

The review also ends in these cases, named as in `cycle.md`, and in each you say **the
question** the user has to answer:

- **Design decision:** the fix would change something the owner decided, or choose between two
  designs. That is not the fixer's to settle. A round asked after the decision follows § 4.
- **No convergence:** the count of blocking findings did not fall in two rounds in a row.
- **Recurring point:** the same point comes back a third time.
- **Blocked:** a blocking finding in a round after the cycle ended, such as the round after a
  merge of `main` (§ 8.6).

### Merge

**Only with an express instruction in this same request.** "Merge it at the end", "if it is
clean, merge" are instructions. These are **not**: silence, "take it to the end", an instruction
from an earlier task, or the review having come out clean. **When in doubt, you are not told to** —
and do not ask for it now: end with the pull request ready and waiting, which is the normal end.

With the instruction, or when the request asks you to report the gate, check each item. **An item
has one of three values, here and everywhere this skill or `cycle.md` names one:** `checked`,
`blocked by <detail>`, or `pending`, which only the CI item may take.

- no blocking finding pending and no design decision open;
- the pull request merges cleanly into `main`: `blocked by behind main` or
  `blocked by conflict with main` by § 8.6. Being behind with a clean merge is only the
  `(behind main)` of the header, and the item is `checked`;
- **CI green on the final SHA**, read from the API: not the SHA you reviewed, if it moved. CI must
  settle first. Read
  `gh api 'repos/betweenagents/betweenagents/commits/<sha>/check-runs?per_page=100'`. Zero runs,
  or any run whose `status` is not `completed`, is pending: wait a couple of minutes and read
  again. Still pending after ~20 minutes: report this item as `pending`, not `checked`, and do not
  merge. Settled, every run's `conclusion` is `success`, `neutral` or `skipped`, or the item is
  `blocked by` the failing runs;
- the four checks of rule 6 ran, by you or by CI, and you said which;
- `Fixes #N` in the description, with the keyword repeated for each issue: `Fixes #1, fixes #2`
  closes both, `Fixes #1, #2` closes only #1. Never only in the title;
- documents and the `CHANGELOG.md` line in the same pull request, where rule 1 asks for them.

Any item failing: **do not merge**, and say which. Squash merge, with the SHA you checked. After
it, **check that each issue closed**. If one did not, close it by hand and say why.

## 10. Never

- Never edit a file yourself. In a plain review, no commit, no push, no fix. In cycle mode,
  commit and push are yours, only for the round's fixes, only on the pull request's branch, only
  after validation, and only with the user's express yes for someone else's pull request or a
  fork.
- Never bring `main` into the branch: no merge, no rebase, no push of `main`, no conflict
  resolved (§ 8.6). The one exception is the gate-3 fast-forward of the local branch to the pull
  request's own pushed head (`cycle.md` gate 3), which is not bringing `main` in.
- Never commit on `main`, never open a pull request, never rewrite someone else's history.
- Never merge without the instruction of § 9.
- Never make a release, never run the `release` workflow, never create a tag (rule 7).
- Never edit, hide or resolve another session's comment.
- Never post a weakness in released code publicly (§ 6).
