# Skills for coding agents

Project skills for Claude Code. Each one gives a session one shape for a step of the usual loop:

| Skill | What it does |
|---|---|
| [`propose`](propose/SKILL.md) | opens the `proposal` issue and, when the idea was a line in `ideas.md`, one pull request that only deletes that line; writes no code |
| [`implement`](implement/SKILL.md) | delivers one pull request from an issue, a bug or a small request |
| [`review-pr`](review-pr/SKILL.md) | reviews a pull request with independent lenses; with rounds, also fixes, and ends with a verdict |
| [`orchestrate`](orchestrate/SKILL.md) | coordinates a larger piece of work across child sessions, and never edits code |

The rules themselves are in [CONTRIBUTING.md](../../CONTRIBUTING.md). The skills point to it and do
not restate it, so a rule lives in one place: when a rule changes there, a skill changes only if it
says *how* to follow that rule.

None of them makes a release. A release is the maintainer's, by hand (rule 7).

When you change a skill:

- The folder name and the `name` in the front matter of its `SKILL.md` are the same. The
  `description` is what decides when the skill is used: say what it does, when to use it, and
  which skill to use instead.
- A file a skill reads (`review-pr/cycle.md`, the prompt templates of `orchestrate`) is named by its
  path in that skill. Renaming one means changing every place that names it.
- These skills are written for this repository alone. Nothing copies them elsewhere, and nothing
  keeps them in step with skills anywhere else.
