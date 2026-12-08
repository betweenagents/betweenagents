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
node tools/release.mjs --check
node --test
```

`dist/bwa.mjs` and `docs/for-agents.md` are generated. After changing anything in `js/src`, rebuild them with `node tools/bundle.mjs` and commit the result.

## 7. Releases

A release of the tool is a number, a git tag and a published SHA-256. Releases are numbered with three numbers, such as `1.2.3`, and are separate from protocol versions. The number is the `version` in `js/package.json` and `RELEASE` in `js/src/update.mjs`, which are always the same.

`dist/release.json` on `main` names the newest release and the SHA-256 of its `dist/bwa.mjs`. `bwa update` reads it, and the guides carry the same tag and checksum in their download steps. `node tools/release.mjs --check` keeps all of this true: the published checksum is the checksum of `dist/bwa.mjs`, every guide names the newest release, and, once the release's tag exists, the published checksum is that of the file at the tag.

A released file never changes. Once a release is tagged, the first pull request that changes `dist/bwa.mjs` raises the number in both places, and `node tools/release.mjs` refuses to record a tagged number again. The check compares with a tag only where it can see it: CI fetches the tags, and a clone needs `git fetch --tags`. Between releases, `main` carries the next number, which is not published yet. A copy of `dist/bwa.mjs` taken from `main` then is not a release, and `bwa update` replaces it with the release of that number once there is one.

To cut a release:

1. In a pull request, run `node tools/release.mjs`. It writes the number and the SHA-256 of `dist/bwa.mjs` to `dist/release.json` and into the guides.
2. Merge it.
3. Straight away, run the `release` workflow on `main`, from the Actions tab. It refuses any other branch. It goes to the commit of `main` that last changed `dist/release.json`, runs the checks there and creates the tag, `v` followed by the number, on that commit, even if `main` has moved on since. Until the tag exists, the guides and `bwa update` point at a file that is not there yet. `bwa update` then changes nothing, and a guide's download fails.

There is no release-signing key. The [README](README.md#releases) says what the checksum does and does not cover.
