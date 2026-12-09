# Prompt template — implementation session

Fill in every `<...>` before sending, except `<attribution line 1>`, `<attribution line 2>`,
`<resolved files>` and `<files>` in block B: leave those as written, the child fills them, the
attribution lines from its own attribution instructions (never the coordinator's session). A line that does not apply goes out whole: a marker left in
the prompt becomes a literal instruction to the child. The text between the two rules is the
prompt.

The prompt has **one job block**, and you keep exactly one:

- **A — a phase:** implements one phase and opens its pull request (`SKILL.md` § 4.4).
- **B — an existing pull request:** brings `main` into it, or fixes what blocks it, on its own
  branch (`SKILL.md` § 6.3). No new pull request.
- **C — the `ideas.md` line:** opens the one-line pull request of `SKILL.md` § 3.

Delete the other two blocks and their headings. Keep everything outside the blocks.

In block A, keep the line that closes the umbrella only for the phase whose merge completes it,
every other phase already merged, as you decide when writing the prompt (`SKILL.md` § 7);
otherwise delete it, and the description has no `fixes #<u>`.

**For a subagent of yours** (`SKILL.md` § 4.5) the prompt is the same, with the "When you finish"
paragraph replaced by "When you finish, or stop before the end, answer with the block below and
nothing else", followed by the same block. For block B, the subagent also gets "On any conflict,
`git merge --abort` and stop with `blocked: conflict — <files>`": a conflict goes to a child session.

---

<BLOCK A — a phase>

Invoke the skill `implement` (Skill tool) with the arguments `#<n><, #<m> — one pull request for both: they collide>`.

You are an implementation session of a piece of work coordinated by another session (the
coordinator). Your task is **<phase N — name>** in `betweenagents/betweenagents`: implement it and
open the pull request. Do not review, do not merge, do not make a release.

**What to implement:** issue #<n> (read the whole body and its comments: it is the spec of this
phase)<, together with #<m>, which collides with it: this pull request covers both issues, and
that overrides the skill's rule of one sub-issue per pull request>. The umbrella #<u> is context
only; the scope is the issues above.

**Decisions already taken** (do not reopen them; if one looks wrong, say so in the report and go
on):
- <decision, with its reason>

**Left out of this phase:** <what not to do>.

**If the skill `implement` does not load**, follow `CONTRIBUTING.md` directly, and say so in the
report.

**How to work**, on top of the skill:
- `git fetch origin main` first: a merge made through the API does not move your local
  `origin/main`. Then branch `claude/<short-name>` from `origin/main`; at once
  `git branch --unset-upstream`. Push always with `git push -u origin claude/<short-name>`.
- The pull request's description lists what was done, item by item, in the order of the issues,
  and has `Fixes #<n>` for each issue it closes: the coordinator checks it against the request
  before sending it to review.
<- This phase's merge completes the umbrella (every other phase is already merged): the
  description also closes it, the keyword repeated: `Fixes #<n>, fixes #<u>`.>

<BLOCK B — an existing pull request>

You are an implementation session of a piece of work coordinated by another session (the
coordinator). Your task is on the existing PR #<n> in `betweenagents/betweenagents`, branch
`<branch>`. Open no new pull request. Do not review, do not merge, do not make a release. A review
session is attached to this pull request but does not write on the branch until the coordinator
tells it the head moved: you are the only writer.

**What to do**, in this order:
<- Bring `main` into PR #<n>. The coordinator saw: <`mergeable_state` behind | dirty, with the files | reported base `<sha>` is not `main`>.>
<- Fix the failing CI runs: <links to the runs>.>
<- Fix the blocking finding: <link to the review comment, and the finding in one line>.>
<- Address the owner's review comments: <links>.>
<- Implement this decision: <the decision, with its reason and the review comment that asked it>.>

**How to work:**
- `git fetch origin main <branch>`. If the local branch `<branch>` does not exist,
  `git checkout --track origin/<branch>`; if it exists, `git checkout <branch>`, then
  `git merge-base --is-ancestor <branch> origin/<branch>`: if it fails, the local branch is ahead
  of the remote or diverged from it, so stop and report `blocked: local branch has unpushed
  commits` and touch nothing; only if it holds, `git merge --ff-only origin/<branch>`. Never
  `checkout -B`. If `git checkout <branch>` fails because another worktree holds the branch, stop
  and report `blocked: branch held by another worktree — <path>`. Then at once
  `git branch --unset-upstream`. Check that the head is `<sha of the head the coordinator read>`;
  if it is not, stop and report `blocked: head moved`.
- To bring `main` in: `git merge --no-ff --no-commit origin/main` (if git answers "Already up to
  date", there is nothing to commit: skip the add and the commit, push nothing, and report `ready`
  with the head unchanged). Never a rebase, never a force push. Resolve each conflict
  keeping what both sides meant; a conflict that needs a design choice is not yours:
  `git merge --abort` and report `blocked: conflict needs a decision — <files>`. Then, with or
  without a conflict, `git add <resolved files>` and
  `git commit --no-edit --cleanup=strip --trailer "<attribution line 1>" --trailer "<attribution line 2>"`,
  the two attribution lines for commits, as on any commit of yours: every merge commit carries them.
- Change only what the list above asks. A defect you meet that is already on `main` goes in the
  report, not in the branch.
- The four checks of rule 6 green, then push with `git push -u origin <branch>`.

<BLOCK C — the `ideas.md` line>

You are a session of a piece of work coordinated by another session (the coordinator). Your task:
the pull request that deletes the `ideas.md` line of the umbrella #<u> (rule 4). Do not review,
do not merge, do not make a release.

**How to work:**
- `git fetch origin main`. If the line `<the line, verbatim>` is no longer in `ideas.md` on
  `origin/main`, change nothing and report `ready` with `PR: none — the line is already gone`.
- Branch `claude/<short-name>` from `origin/main`; at once `git branch --unset-upstream`.
- Delete that one line and nothing else. One commit, with the attribution lines for commits.
- `git push -u origin claude/<short-name>`, then open the pull request with `gh api` (REST). The
  body says "Proposal: #<u>" and that it only deletes the line. No `Fixes`: the issue stays open.

<END OF THE BLOCKS>

**For every job:**
- Never commit on `main`. Never a bare `git push`.
- The four checks of rule 6 green before you push.
- Rules 1 and 6 of `CONTRIBUTING.md`: a change an owner will notice adds its line under "Coming
  release" in `CHANGELOG.md`; after changing `js/src`, run `node tools/bundle.mjs` and commit the result.
- A weakness that could be used against people running betweenagents is never posted in public: it
  goes in the report, for the maintainer to get privately (rule 2).
- Nobody will answer a question here: decide the most conservative way and say so in the report.
- Never touch what a release sets, never run the `release` workflow, never create a tag.
- The attribution footer on every post on GitHub.

**When you finish**, and also whenever you stop before the end, report to the coordinator with
`send_message(session_id="@parent")` of the `claude-code-remote` server, in this form. A stop midway
is reported as `blocked: <reason>`: a stop not reported is work nobody knows has stopped.

```
IMPLEMENTATION <phase N | PR #<n> | ideas.md> — <ready | blocked: reason>
PR: #<pr> · head <sha> · base <sha of `origin/main` it contains>
Done: <item 1>; <item 2>; …
Not done / differs from the request: <… or "nothing">
Decisions I took alone: <… or "none">
Checks: <each of the four → pass/fail; node --test: N pass, M skipped>
Start <hh:mm> · End <hh:mm> · Duration <min>
```

Report only what you measured, with the real result, never "CI green" instead of it.

After the report, stop: do not write on the branch again and do not subscribe to the pull
request's events. The review is another session's.

---
