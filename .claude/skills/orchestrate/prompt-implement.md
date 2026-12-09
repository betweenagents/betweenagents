# Prompt template — implementation session

Fill in every `<...>` before sending. A line that does not apply goes out whole: a marker left in
the prompt becomes a literal instruction to the child. The text between the two rules is the
prompt.

**For a subagent of yours** (`SKILL.md` § 4.5) the prompt is the same, with the "When you finish"
paragraph replaced by "When you finish, or stop before the end, answer with the block below and
nothing else", followed by the same block.

---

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
  `git branch --unset-upstream`. Push
  always with `git push -u origin claude/<short-name>`. Never commit on `main`.
- The four checks of rule 6 green before you push.
- The pull request's description lists what was done, item by item, in the order of the issues,
  and has `Fixes #<n>` for each issue it closes: the coordinator checks it against the request
  before sending it to review.
- Nobody will answer a question here: decide the most conservative way and say so in the report.
- Never touch what a release sets, never run the `release` workflow, never create a tag.

**When you finish**, and also whenever you stop before the end, report to the coordinator with
`send_message(session_id="@parent")` of the `claude-code-remote` server, in this form. A stop midway
is reported as `blocked: <reason>`: a stop not reported is work nobody knows has stopped.

```
IMPLEMENTATION <phase N> — <ready | blocked: reason>
PR: #<pr> · head <sha>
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
