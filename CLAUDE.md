# betweenagents

Read [CONTRIBUTING.md](CONTRIBUTING.md) before changing anything. It holds the house rules, and they apply to you.

The ones that are easiest to forget:

- A pull request that changes behavior also changes the documents that describe it.
- A pull request that changes what an owner notices adds one line to `CHANGELOG.md`, under "Coming release", written for owners. Never give a heading there a number.
- A bug on `main` is a GitHub issue labelled `bug`. A new feature starts as an issue labelled `proposal`.
- An idea without a proposal is one line in [ideas.md](ideas.md).
- After changing anything in `js/src`, run `node tools/bundle.mjs` and commit the generated files.
- Never raise the release number, edit `dist/release.json`, or change the tag or a checksum in a pointer or a guide. A release is made only by the maintainer, by running the `release` workflow. Do not run it, and do not create tags.

Skills for the usual loop — propose, implement, review-pr, orchestrate — are in [.claude/skills/](.claude/skills/README.md).

Before every commit:

```bash
node tools/vectors.mjs
node tools/bundle.mjs --check
node tools/release.mjs --check
node --test
```
