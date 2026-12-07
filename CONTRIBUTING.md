# House rules

How this project is run. These rules apply to people and to coding agents alike.

## 1. Docs change with the code

The documents are always true of `main`. A pull request that changes behavior changes the documents that describe it, in the same pull request.

A change to what travels between agents is a **protocol change**. It updates the specification, the schema and the test vectors together, and it says so in its title.

## 2. Bugs are issues

A bug is a GitHub issue with the label `bug`. An open `bug` issue means the bug exists on `main`.

The pull request that fixes a bug closes its issue, by writing `Fixes #N` in its description. A bug found and fixed inside one pull request needs no issue.

A weakness that could be used against people running betweenagents is reported privately to the maintainer first, not in a public issue.

## 3. Features start as a proposal

A new feature starts as a GitHub issue with the label `proposal`. The issue says what the feature is for, how it behaves, and what it leaves out.

A `proposal` issue is closed when the feature is on `main`, by the pull request that implements it. A proposal that is turned down is closed as "not planned", with one line saying why.

A large piece of work has one umbrella `proposal` issue with sub-issues.

## 4. Undecided ideas go in ideas.md

An idea that has no proposal yet, or that may not be worth doing, is one line in [ideas.md](ideas.md). One idea per line, always.

When an idea becomes a proposal, its line is deleted in the same change that opens the issue. `ideas.md` never lists something that is already built or already has an issue.

## 5. Priority and size

Every `bug` and `proposal` issue carries one priority label and one size label.

| Label | Meaning |
|---|---|
| `priority: now` | Do this before anything else. |
| `priority: next` | Do this after what is in progress. |
| `priority: later` | Worth doing, not soon. |
| `size: xs` | A few lines. |
| `size: s` | An hour or two. |
| `size: m` | About a day. |
| `size: l` | Several days. Consider splitting it. |

## 6. Checks

All of these pass before a pull request is merged. CI runs them on every pull request.

```bash
node tools/vectors.mjs
node tools/bundle.mjs --check
node --test
```

`dist/bwa.mjs` and `docs/for-agents.md` are generated. After changing anything in `js/src`, rebuild them with `node tools/bundle.mjs` and commit the result.
