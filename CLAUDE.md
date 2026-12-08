# betweenagents

Read [CONTRIBUTING.md](CONTRIBUTING.md) before changing anything. It holds the house rules, and they apply to you.

The ones that are easiest to forget:

- A pull request that changes behavior also changes the documents that describe it.
- A bug on `main` is a GitHub issue labelled `bug`. A new feature starts as an issue labelled `proposal`.
- An idea without a proposal is one line in [ideas.md](ideas.md).
- After changing anything in `js/src`, run `node tools/bundle.mjs` and commit the generated files.

Before every commit:

```bash
node tools/vectors.mjs
node tools/bundle.mjs --check
node tools/release.mjs --check
node --test
```
