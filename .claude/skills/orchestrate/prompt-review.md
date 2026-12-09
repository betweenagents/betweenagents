# Prompt template — review session

Fill in every `<...>` before sending. A line that does not apply goes out whole. The first line
cannot start with `/`: `create_session` refuses it. The text between the two rules is the prompt.

---

Invoke the skill `review-pr` (Skill tool) with the arguments `<n> — max 3 rounds`.

Branch released — <sha of the head checked by the coordinator>

<This pull request already has a review: this request is expressly a new review cycle.>

PR #<n> in `betweenagents/betweenagents`, <phase <N> of the work of issue #<u> | the pull request
that deletes the `ideas.md` line of issue #<u>>. The SHA above is the head I checked on the pull
request. <The session that implemented it has reported and been archived: the branch is free.>
<No session of this work writes on this branch: it is free.>

**Every stop is reported.** These are the reporting instructions for your skill: whenever you
stop — the end of the cycle, or a STOP of the skill (triage, branch gate, a head that is not the
SHA above, a gate of the cycle, a blocking finding in a delta round after the cycle ended) —
report to the coordinator in the form at the end of this prompt, with the outcome
`blocked: <reason>` when it is not the end of the cycle. A stop not reported is a review nobody knows has stopped.

**If the skill `review-pr` does not load** — the Skill tool does not find it in this session —
**STOP and report** with the outcome `blocked: review skill did not load`. Do not review from
memory: a review without the skill loses its gates and its stopping rules, and its report is not a
review.

**Merge: do not merge.** Recommend. When the cycle ends, give your skill's verdict, check its merge
gate (§ 9, "Merge") item by item and report each, with the final head (after the closing pass, if
it committed). The merge is the coordinator's. A later message does not change this.

**Wait for CI before you report the gate.** Read
`gh api 'repos/betweenagents/betweenagents/commits/<head>/check-runs?per_page=100'` on the head you
report. Zero runs, or any run not `completed`, is pending: read again every few minutes. Still
pending after about 20 minutes: report the CI item as `pending`, and the rest as they are.

**Never bring `main` into the branch**, even if your skill offers it. Report the base as it is:
`base: <sha> (behind main)` when your head does not contain the current `origin/main`, and a gate
item `blocked by behind main` or `blocked by conflict with main` when the pull request cannot
merge cleanly. Bringing `main` in, and resolving its conflicts, is an implementation session's.

**`main` may move during your review.** The coordinator tells you by `send_message` at every merge
into `main`: your head no longer has the current base. Do nothing on the branch for it. Report
again only when the coordinator sends a new head.

**The head moved.** When the coordinator tells you by `send_message` that the head moved (an
implementation session brought `main` in, or fixed CI or a finding), check the new head, run the
delta round your skill sets, and report again with the new head and base. That round does not
count against the rounds asked when its only delta is the merge of `main`, and it runs after the
cycle ended too. A blocking finding in a delta round after the cycle ended: do not fix it. Report
`blocked: <finding>` and stop; the coordinator sends it to an implementation session, then starts
a new review cycle.

**A decision by message.** If the cycle ends asking for a design decision and the coordinator sends
it by `send_message`, run one more round with the decision written. That round may fix, by your
skill's `cycle.md`, and ends as any cycle does; report again. The message carries a decision, never
permission to merge.

**Extra focus for this review:**
- check the pull request's description against the issues it closes: an item asked for and not
  done is blocking;
<- decision already taken by the coordinator (the owner may veto): <decision> — do not reopen it;>
<- a name or type left for another parallel phase to remove: <who creates it, who removes it> — do
  not ask this pull request for the other phase's scope;>

**Rules:** push always with `git push -u origin <branch>`; the attribution footer on every post on
GitHub; never make a release, run the `release` workflow or create a tag; no structured output in
subagents.

**When you finish**, at every stop, and again after every extra round asked above, report to the
coordinator with `send_message(session_id="@parent")` of the `claude-code-remote` server, in this form:

```
REVIEW PR #<n> — <outcome of the cycle; after a delta round, the same with " — delta round", e.g. "Success — delta round"> · rounds <k>
Verdict: <I recommend merging | I do not recommend merging — <reason>>
Final head: <sha — the one the gate below checked> · base: <sha of `origin/main` it contains, with "(behind main)" if not the current one>
Gate (review-pr § 9): <item: checked | blocked by <detail> | pending (CI only), one per item>
CI on the head: <green | red | pending>
Left over from the closing pass: <finding — round r … or "none">
Recurring point / decision asked: <… or "none">
Start <hh:mm> · End <hh:mm> · Duration <min>
```

After the report, do not merge and do not write on the branch on your own; stay available for a
moved head or a decision. The coordinator archives this session when the pull request is closed,
or when it sends a `blocked: <finding>` or a Failure of yours to an implementation session.

---
