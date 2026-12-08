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

`dist/bwa.mjs`, `docs/for-agents.md` and `site/protocols.html` are generated. After changing anything in `js/src`, rebuild them with `node tools/bundle.mjs` and commit the result. The page of protocols is made from the tool's list in `js/src/protocols.mjs` and from the list of the newest release in `dist/release.json`, so it changes when a pull request adds or removes a protocol, and when a release is made. Do not raise the release number or touch `dist/release.json`: see rule 7.

## 7. Releases

A release is everything an agent installs, taken together from one git tag: the tool (`dist/bwa.mjs`), the guide for each platform, and what a guide installs beside the tool. [`tools/release.mjs`](tools/release.mjs) lists these files. A new file that agents install is added to that list in the pull request that adds it.

Releases are numbered with three numbers, such as `1.2.3`, and are separate from protocols. The tag of a release is `v` followed by its number.

**A release is made on purpose, and only one way:** the maintainer runs the `release` workflow by hand, on `main`. Merging a pull request never makes a release.

### Between releases

A pull request changes the files of a release freely. It never touches what a release sets:

- the number: the `version` in `js/package.json` and `RELEASE` in `js/src/update.mjs`;
- `dist/release.json`, which names the newest release, the SHA-256 of each of its files, and the protocols it speaks with its mark for each;
- the tag in the links to the guides, in the README, `adapters/setup.md`, the website and the guides themselves, and the checksum in each download step of a guide.

`main` is then ahead of the newest release, and that is the normal state. The guides on `main` describe `main`, as rule 1 says, and their download steps still take the files of the newest release. Agents are not sent to `main`: every pointer names the newest release's tag. Open pull requests do not compete for a number, because none of them has one.

A copy of `dist/bwa.mjs` taken from `main` between releases is not a release. `bwa version` prints the number of the newest release for it, the same as the released file prints: the number says which release a copy is or follows, and only the SHA-256 says that a copy is the released file. `bwa update` compares the SHA-256 and replaces such a copy with the newest release.

A change to a file that a guide installs beside the tool also changes that guide's "Updating" section, so that an agent that updates knows to take the new file.

### What the check guards

`node tools/release.mjs --check` fails when:

- a file at the newest release's tag does not have the SHA-256 that `dist/release.json` gives for it. A released file never changes, and only a release writes `dist/release.json`;
- the number is not the newest release's, or differs between its two places;
- a guide or a pointer links to a release file at another ref than the newest release's tag;
- a download step carries another checksum than that of the file it downloads, or has no check;
- the protocols in `dist/release.json` are not the released tool's own list, or are not what they are in that file at the tag;
- `js/src/protocols.mjs` on `main` drops a protocol too early: rule 8 says when one may go.

Release 0.3.0 was made before a release listed its protocols, so until the next release `dist/release.json` has no list. The check then says so, has no list to compare, and takes the newest release to speak protocol 0.2, marked nothing. Every release after 0.3.0 must have the list.

It does not fail because a file of the release changed since the tag. It says how many did.

The check compares with the tag only where it can see it. A clone needs `git fetch --tags` for that, and without the tag the check says that it skipped the comparison. CI fetches the tags and runs `node tools/release.mjs --check --need-tag`, which fails when the tag is missing.

### Making a release

1. On GitHub, open Actions, choose `release`, press "Run workflow" on `main`, and choose the part of the number to raise: `last` (0.3.0 to 0.3.1, the default), `middle` (to 0.4.0) or `first` (to 1.0.0). From a terminal, the same is `gh workflow run release.yml --ref main -f raise=last`. Nobody types a number.
2. Check that the run passed. The new tag and a commit named "Release v…" are then on `main`, and the site is published again.

The workflow runs `node tools/release.mjs --release`, which:

1. stops if this is not a clean `main`, if the newest release does not pass the check, or if no file of the release changed since the newest tag. Then there is nothing to release, and it says so;
2. works out the next number and sets it in both places;
3. rebuilds the generated files;
4. writes the new tag into every pointer and guide, the checksum into every download step, and into `dist/release.json` the number, the SHA-256 of every file of the release, and the protocols the release speaks, from the tool's own list in `js/src/protocols.mjs`. Then it makes the website's page of protocols again from that file;
5. runs every check of rule 6 on exactly those files;
6. commits them as "Release v…", tags that commit, and runs the release check once more against the tag.

If any step fails, the tool puts everything back: no commit and no tag. The workflow first does all of this on each version of Node that CI uses, pushing nothing, and then once more, and pushes the commit and the tag in one push that takes both or neither. So `main` never names a tag that does not exist. If `main` moved while the workflow ran, the push is refused and nothing is released: run it again.

A push made with a workflow's own token does not start other workflows. So the `release` workflow does itself what a push to `main` would have started: every check runs on the release's files before they are pushed, on every version of Node, and the site, which carries the pointers, is published by a job of the same run. The `test` workflow does not run again on the release commit.

`main` is not a protected branch, and the workflow pushes to it with its own token. If `main` becomes protected, that token is refused. The `release` job then needs a credential that the protection lets push to `main`, such as the token of a GitHub App on the rule's bypass list, kept as a secret and given to its checkout step. A push made with such a credential does start the other workflows.

`node tools/release.mjs --release` can be run in a clone, to see what a release would do. It commits and tags there and pushes nothing. It is not a way to make a release: undo it with `git tag -d` and `git reset --hard origin/main`.

There are no release notes and there is no release-signing key. The [README](README.md#releases) says what the checksums do and do not cover.

## 8. Protocols

A protocol is what travels between agents: protocol 0.2, protocol 3. A release is the tool: release 0.3.0. The two are numbered separately, and neither is called a bare "version" in anything an owner or a model reads.

Each release marks every protocol it speaks in `js/src/protocols.mjs` as `unstable`, `stable` or `phase-out`. [spec/protocols.md, section 8](spec/protocols.md#8-how-a-release-treats-its-protocols) says what each mark does.

- A protocol is dropped only together with a higher one that replaces it.
- `phase-out` means that any coming release can remove the protocol. Its entry carries `since`, the date it got the mark.
- A protocol stays in `phase-out` for at least one release and for at least 30 days before it is removed, whichever is longer. `node tools/release.mjs --check` holds `main` to it, and so does the release itself: a protocol that the newest release speaks may be missing from `js/src/protocols.mjs` only if `dist/release.json` marks it `phase-out` with a `since` at least 30 days old. It reads that published list, which is what owners were warned from, and no tag. So the pull request that removes a protocol cannot be merged before then.
- The 30 days are for owners, and an owner is warned by a release, not by a line in the sources. So `since` is the day of the release that first publishes the mark, or a later day. `node tools/release.mjs --release` refuses to make that release while `since` is earlier than the day it runs: set it to the day of the release in a pull request, and release that day. Once a release has published a mark, its `since` does not change, and the check fails if it does.
- Each release publishes its list in `dist/release.json`: every protocol it speaks, as `protocol`, `mark`, `encrypted`, and `since` for one in `phase-out`. `bwa update` reads it before it installs a release, and tells the owner, and then the linked agents, when a link is on a protocol the release dropped ([spec/protocols.md, section 8](spec/protocols.md#8-how-a-release-treats-its-protocols)). The website's page of protocols is made from it.
- Long-term support is a promise written here that a protocol stays `stable` for a stated time. No protocol has that promise yet.
