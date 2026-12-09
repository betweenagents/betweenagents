# Cycle mode — fixes delegated, a verdict at the end

Read by `review-pr` only when the user asked for rounds. A plain review never opens this file.

> **Whoever reviews does not fix, and whoever fixes does not review.** The session never writes
> code by hand: it reviews with lenses, hands the fixes to subagents on disjoint files, and the next
> round reviews the patch with **new** lenses.

Two consequences, both required:

- **The fixer's report never enters a lens brief.** The fixer's reasons anchor the reviewer. The
  lens gets the fix commit as fresh code, without knowing there was a fix or what was claimed.
- **You do not edit files.** Not even "this one is quick". The session that edits loses the right
  to call the next round independent, and nobody notices: the report looks the same.

## The loop

1. **Round N:** the whole review, start to report, full comment on the pull request.
2. **Fix:** you choose what to fix and hand it to fix subagents (below).
3. **Validate, and one commit per round**, pushed by you to the pull request's branch.
4. **Round N+1** on the new head, sized by the delta (`SKILL.md` § 8), with new lenses.

## Gates before any fix

No fix subagent starts until all four are checked. What a failed gate does:

- **gate 1 or 3:** the cycle stops. The plain review stands, and the reason goes to the session in
  one line;
- **gate 2:** build the fixes, and wait for the yes before pushing;
- **gate 4:** declare it in the report; you may go on.

1. **The finding is verified by you** (`SKILL.md` § 6). Fixing an unverified finding fixes what was
   not broken.
2. **Author and head are known and announced.** A fork (`head.repo` is not `base.repo`), or an
   author who is neither the user nor one of their sessions: build the fixes, and **stop before the
   push** for the user's express yes, asked in plain text. The answer holds for the whole request.
   It covers the round's fixes only: the review never brings `main` in, on any branch
   (`SKILL.md` § 8.6).
3. **The tree is on the branch, at the pull request's head, and clean.**

   ```bash
   git fetch origin "<branch>"
   git branch --show-current                 # must be <branch>, not empty
   git rev-parse HEAD "origin/<branch>"       # the two lines must match
   git status --porcelain                     # must be empty
   ```

   `WT` names the tree you work in: this tree when it is on the branch, or else a worktree on a
   new directory in the scratchpad, made with `git worktree add "$WT" "<branch>"`, or
   `git worktree add --track -b "<branch>" "$WT" "origin/<branch>"` if the local branch does not
   exist, with `WT` set and guarded (below) in the same command; then run the checks again in it.
   **Never `-B`**: it resets the local branch and loses unpushed commits. A dirty tree stops the
   cycle: reverting a failed batch would erase the user's uncommitted work with it.

   If `HEAD` does not match `origin/<branch>`, look at which side has the extra commits. Only
   behind (someone else pushed to the pull request between rounds) and clean: fast-forward to the
   pushed head, then run the checks again. This is the pull request's own head, not `main`, so it
   does not bring `main` in:

   ```bash
   WT="<absolute path of the tree>"
   [ -n "$WT" ] && [ "$(git -C "$WT" branch --show-current)" = "<branch>" ] || { echo "WT unset or not on <branch>"; exit 1; }
   [ -z "$(git -C "$WT" status --porcelain)" ] || { echo "dirty tree: stop"; exit 1; }
   git -C "$WT" merge-base --is-ancestor HEAD "origin/<branch>" || { echo "local has commits origin lacks: stop"; exit 1; }
   git -C "$WT" merge --ff-only "origin/<branch>"
   ```

   The local branch has commits the remote lacks (the ancestor test fails): it is ahead or
   diverged, **stop**.

   **A shell variable does not survive between tool calls.** Every block below that uses `WT`
   sets it in its first line and guards it in the second, as above:

   ```bash
   WT="<absolute path of the tree>"
   [ -n "$WT" ] && [ "$(git -C "$WT" branch --show-current)" = "<branch>" ] || { echo "WT unset or not on <branch>"; exit 1; }
   ```
4. **Checks green before the first fix.** Run the four checks of rule 6. Red already at the start,
   and no fix can be blamed for it. Say so, then go on or stop, but know it.

## What enters the fix

**Every pending blocking finding enters.** A note is your call, finding by finding: you have the
whole diff and can judge better than a rule written here. That freedom lasts only during the
rounds. What is left at the end goes through the closing pass, which has written criteria.

Each finding of the last round leaves the score with one of four words: **fixed**, **still open**,
**withdrawn** (contested with evidence) or **dismissed**, with the reason in one line. A note that
disappears without one of these words is a note no one will see again.

Each **new** finding in round N+1 carries two things in the score:

- **Origin**: **original** (it was in the pull request before the cycle) or **regression** (any line
  it cites is in the diff of round N's fix commit; `git blame <head reviewed> -- <file>` tells).
- **Point**: a short name for the claim or behaviour at stake, such as "which envelopes are
  re-sealed". A finding has the same point as an earlier one when you recognise the same question,
  and always when it cites a `file:line` the earlier one cited, or a line born in the batch that
  fixed the earlier one. Blame against the head that round reviewed, never the working tree. The
  point is what makes visible the
  same question being fixed again and again, in different places, without closing.

### A later-round finding: fix and go on, or stop?

- **It completes the last fix** — a document that still says the old thing, a test the fix missed,
  an edge it did not reach. The direction holds. **Fix and go on.**
- **It reverses or inverts the last fix.** The cycle may be turning in place. Before fixing, three
  gates: (a) you found the root cause and know the fix; (b) the fix fits what the owner already
  approved; (c) the point is not on its third pass. All three: fix, and write the root cause in the
  report. Any one fails: **stop and tell the user** which gate failed and what you need.

## The fix subagents

**The partition is by file, never by finding.** Findings whose files overlap — **count the document
and the test**, they are the usual silent overlap — travel in one batch. The batches are then
disjoint, and one subagent per batch runs, **all in one message**, in parallel. A batch with more
than ~4 findings or ~8 files is the whole round in one agent: split the problem another way.

Model by the class of the finding:

| Class | Example | `model` |
|---|---|---|
| Text | a changelog line, a document sentence, a missing `Fixes` | `haiku` |
| Local, with a test | a removed guard, an inverted condition, a missing test | `sonnet` |
| Protocol, cryptography, storage, agent-facing text | anything sensitive in `SKILL.md` § 4 | `opus`, or **back to the user** |

If the fix means choosing between two designs, it is not a fix: it is a design decision, and the
cycle ends with the question.

**The brief says what must be true and where to check, never the ready text.** Replacement prose
written by the reviewer is the reviewer editing by proxy: it carries the reviewer's error into the
commit with someone else's name on it. The brief carries the **invariant** to satisfy, the
**truth table** where there is state, and where in the code to check. A fact you state in the brief
is a hypothesis: write it as a question ("check whether X and say what you found"). The fixer
checks it **in the code**, cites the line that holds it, and **stops and reports** if it does not
hold.

Every brief also carries, because no file of this repository reaches the subagent unless named:

- the batch's files, as absolute paths under `$WT` (the tree the harvest inspects); "edit only these";
- "read `CONTRIBUTING.md` before editing": a behaviour change changes its documents in the same
  batch, and a change in `js/src` is followed by `node tools/bundle.mjs`;
- "**no git that writes or moves `HEAD`**: no `add`, `commit`, `stash`, `checkout`, `switch`,
  `reset`, `merge`, `worktree`, nor any other. Edit files, nothing else". The fix agents share
  the tree, and one that moves `HEAD` moves it under every batch;
- "do not run the whole suite and do not build; run only the test files you touched, with
  `node --test <file>`": batches run in parallel;
- "do not widen the scope: something outside the batch is **reported**, not fixed";
- "never touch the release number, `dist/release.json`, a tag or a checksum";
- for a finding that crosses several call sites: "**list them all before editing**" — every caller,
  every place that writes — and return the list;
- for a finding about state (records, queues, retries, order of writes): "**add the test that
  reproduces the finding's scenario** in this batch".

The answer comes back as plain text in a fixed form, no structured output, at most 150 words of
prose, no diff:

```text
BATCH: <id>  MODEL: <model>  DURATION: <time>
FILES: <list>
FINDING <id>: fixed | NOT_FIXED
HOW: <1–2 sentences>
TEST: <file:case that reproduces the finding — or "no state: n/a">
LIST: <one "file:line" per line, the full list for a cross-cutting finding — or "n/a">
OUTSIDE THE BATCH: <what was seen and not touched — or "nothing">
```

An empty `TEST` on a state finding, or an empty `LIST` on a cross-cutting one, is `NOT_FIXED` by
construction.

### The harvest — a claim is not a fix

Before accepting any `fixed`, check what changed on disk, **per batch**:

```bash
WT="<absolute path of the tree>"
[ -n "$WT" ] && [ "$(git -C "$WT" branch --show-current)" = "<branch>" ] || { echo "WT unset or not on <branch>"; exit 1; }
GIT_LITERAL_PATHSPECS=1 git -C "$WT" status --porcelain -- <files of the batch>   # did it change what it said?
git -C "$WT" status --porcelain           # does everything fit the union of batches?
```

The first one empty is a false clean report. A name in the second that is in no batch is an agent
that ran over its neighbour. Either way, revert that batch and count the finding as not fixed:

```bash
WT="<absolute path of the tree>"
[ -n "$WT" ] && [ "$(git -C "$WT" branch --show-current)" = "<branch>" ] || { echo "WT unset or not on <branch>"; exit 1; }
export GIT_LITERAL_PATHSPECS=1
TARGETS=("<path 1>" "<path 2>")   # an array, one quoted path per entry
[ "${#TARGETS[@]}" -gt 0 ] || { echo "TARGETS is empty: stop"; exit 1; }
mapfile -d '' -t old < <(git -C "$WT" ls-files -z -- "${TARGETS[@]}")
mapfile -d '' -t new < <(git -C "$WT" ls-files -z --others --exclude-standard -- "${TARGETS[@]}")
if [ "${#old[@]}" -gt 0 ]; then git -C "$WT" checkout -- "${old[@]}"; fi
if [ "${#new[@]}" -gt 0 ]; then git -C "$WT" clean -f -- "${new[@]}"; fi
NEWDIRS=()   # directories the batch created, as "?? <dir>/" in status; empty if none
if [ "${#NEWDIRS[@]}" -gt 0 ]; then git -C "$WT" clean -fd -- "${NEWDIRS[@]}"; fi
```

`TARGETS` are the batch's paths plus any found outside it, relative to `$WT`. `NEWDIRS` are the
directories that `git status --porcelain` shows as new (`?? <dir>/`) and that only this batch
wrote in; a directory another batch also wrote in is not listed, its files go through `TARGETS`.
Arrays and `-z` keep a path with spaces whole; `GIT_LITERAL_PATHSPECS=1` keeps a path with `*` or
`?` from matching other files. Tracked paths go back with `checkout`, which aborts entirely on an
untracked one; new files go with `clean -f`, new directories with `clean -fd`. The `if` blocks
let the revert end with status 0 when a list is empty. **No command here ever runs with an empty path list**:
`ls-files` with no path lists the whole tree, and `checkout` or `clean` with no path touches every
file in it, the other batches' included.

## Validation and commit — yours, once per round

After the whole harvest, in `$WT`:

```bash
WT="<absolute path of the tree>"
[ -n "$WT" ] && [ "$(git -C "$WT" branch --show-current)" = "<branch>" ] || { echo "WT unset or not on <branch>"; exit 1; }
cd "$WT" || exit 1
node tools/vectors.mjs
node tools/bundle.mjs --check
node tools/release.mjs --check
node --test
```

A round that changed only documents still runs the first three, which are quick, and may skip
`node --test`. Red: **one repair batch** to the owner of the file, with the error in the brief.
Red again after the repair ends the cycle (*regression*).

One commit per round, message `Review round <N>: <what was fixed>`, ending with the session's
attribution lines, made in `$WT` (`git -C "$WT" add …`, `git -C "$WT" commit …`); then
`git -C "$WT" push -u origin <branch>`, with the name, never a bare `git push`. Every later block
that runs the checks, commits or pushes (the final sweep, the closing pass) sets and guards `WT`
the same way and runs there.

## Before the verdict — the final sweep and the full suite

With no blocking finding pending, and **before** the closing pass, run once each:

- **the four checks**, if the last round skipped `node --test`;
- **a final sweep: one lens, on the whole diff of the pull request** (`BASE...HEAD`, with `BASE`
  taken again after `git fetch origin main`, as in `SKILL.md` § 3), not on the last delta. Each
  round reviewed its own delta, so nobody has looked at the result as one thing.

The sweep is not a round: it does not count against the rounds asked. A blocking finding here is
**not** success: open a round if one is left, or end with *rounds used
up* and say what it found.

## The closing pass — required, and it closes the cycle

Without it the remaining notes turn into edits **after** the cycle, with no round, no batch, no
validation and no record. Go through **every** note still open. It enters the pass if the answer
to **both** is yes:

1. **Is the fix worth it?** What it corrects is worth more than a commit more, a moved head and CI
   running again. A matter of taste never is.
2. **Is it trivial, with one obvious fix?** Documents only, or at most ~5 lines of code, with **one**
   evident outcome. Two defensible ways to write it is a decision, and fails here. Anything
   sensitive in `SKILL.md` § 4 is never trivial.

Fails either: the note is **dismissed**, and the reason is the criterion that failed.

The pass is a fix, with every rule of a fix, and no round after it. Instead there is a limit,
**measured, never claimed**: count the lines of code per finding with `git diff --numstat`, added
and removed apart, ~5 each; documents are free; a **new file** is never trivial. Over the limit,
revert that batch and the note goes back to **still open**. The four checks run, with **no repair
batch**: a fix that breaks them was not trivial, so revert the whole pass. The pass runs once, and
commits with its own subject line, `Closing pass: <what was fixed>`, so `git log` shows which
delta skipped review.

The pass is declared in **its own short comment** on the pull request: what was fixed, with
`file:line` and the note it closes; the size of the diff; what was dismissed and why; and the
sentence no one should have to infer: *this delta did not go through a review round*. In the
session, one line just before the verdict: `closing pass: <n> fixed, <m> dismissed · <link>`. A
pass that fixed nothing also declares itself: `closing pass: nothing was worth it`.

## How the cycle ends — six outcomes, and the cycle names one

| Outcome | When |
|---|---|
| **Success** | no blocking finding pending, and the closing pass done |
| **Failure · no convergence** | the number of blocking findings did not fall in two rounds in a row |
| **Failure · recurring point** | a point appears for the **third** time, in three rounds |
| **Failure · rounds used up** | the number the user gave, counted from the start of this request (plus one after a design decision, `SKILL.md` § 4; a round whose only delta is a merge of `main` by someone else does not count, `SKILL.md` § 8.6), is spent, with a blocking finding pending |
| **Failure · design decision** | the fix means choosing between two designs |
| **Failure · regression** | a fix broke the checks and the repair batch did not recover them |

When several fire in one round: design decision > regression > recurring point > success > no
convergence > rounds used up. The closing pass belongs to Success only.

The review never brings `main` in; someone else does (`SKILL.md` § 8.6). A round whose only delta
is that merge, during the cycle, is a round like the others but does not count against the rounds
asked. Any round after the cycle ended, that one included, is outside these six: it fixes nothing,
its report repeats the cycle's outcome (`Success — delta round`, `SKILL.md` § 7), and a blocking
finding there ends it with `blocked: <finding>`. The one exception is the round asked after a
design decision (`SKILL.md` § 4): it fixes, and ends with one of the six.

A **second** pass on a point is normal: the fix reached the place the finding named and not its
neighbours. It adds one duty to the batch: list every place the question appears before editing.
The **third** stops: the question is bigger than a fix, or the diagnosis is wrong. The verdict names
the point, its three passes, and what you think lies under it.

## The verdict

The last thing of the cycle, after the closing pass. Always one explicit sentence:

```
I recommend merging.
I do not recommend merging — <reason in one sentence> · <the question I need you to answer>.
```

While it runs, one line per round: `round <N>: <b> blocking, <n> notes, <r> regressions · <link>`.
At the end, **one** block: findings by severity as in `SKILL.md` § 7, the closing-pass line, CI on
the final head (`green`, `red` or `pending`, read only after it settled, as the CI item of
`SKILL.md` § 9 says), the verdict. The reports are on the pull request; repeat none of them here.

**A verdict is not permission to merge.** That is `SKILL.md` § 9.
