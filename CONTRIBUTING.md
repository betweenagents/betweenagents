# House rules

How this project is run. These rules apply to people and to coding agents alike.

## 1. Docs change with the code

The documents are always true of `main`. A pull request that changes behavior changes the documents that describe it, in the same pull request.

A pull request that changes what an owner notices adds one line to [CHANGELOG.md](CHANGELOG.md), under "Coming release": a new command or option, a changed default, a protocol added, marked or removed, a fix an owner could have seen, or something an owner has to do once. Rule 7 says how the line is written. A change no owner notices adds none. A release needs at least one note, so when nothing on `main` is something an owner notices, the pull request before the release adds one line that says so.

A change to what travels between agents is a **protocol change**. It updates the specification, the schema and the test vectors together, and it says so in its title.

## 2. Bugs are issues

A bug is a GitHub issue with the label `bug`. An open `bug` issue means the bug exists on `main`.

The pull request that fixes a bug closes its issue, by writing `Fixes #N` in its description. A bug found and fixed inside one pull request needs no issue.

A weakness that could be used against people running betweenagents is not a public issue. It is reported privately, as [SECURITY.md](SECURITY.md) says, and the maintainer tracks it privately. Its pull requests, commits and notes say what the code now does, never how the weakness could be used.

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

`dist/bwa.mjs`, `docs/for-agents.md`, `site/protocols.html` and `site/protocol/latest/index.html` are generated. After changing anything in `js/src`, rebuild them with `node tools/bundle.mjs` and commit the result. The page of protocols is made from the tool's list in `js/src/protocols.mjs` and from the list of the newest release in `dist/release.json`, so it changes when a pull request adds or removes a protocol or changes its mark, and when a release is made. The page at `/protocol/latest/` sends the reader to the specification of the highest protocol that the newest release marks `stable`, at that release's tag, so it changes only when a release is made. Do not raise the release number or touch `dist/release.json`: see rule 7.

## 7. Releases

A release is the tool, `dist/bwa.mjs`, taken from one git tag. [`tools/release.mjs`](tools/release.mjs) names it. A guide for a platform is not a file of the release, nor is what a guide installs beside the tool: see [Guides](#guides) below. But agents are sent to a guide at the newest release's tag, so a change to a guide, a new platform's guide included, is published by a release like a change to the tool.

Releases are numbered with three numbers, such as `1.2.3`, and are separate from protocols. The tag of a release is `v` followed by its number.

**A release is made on purpose, and only one way:** the `release` workflow, started by hand on `main`, by the maintainer or by an agent the maintainer asks to in the conversation. Merging a pull request never makes a release.

### Between releases

A pull request changes the files of a release freely. It never touches what a release sets:

- the number: the `version` in `js/package.json` and `RELEASE` in `js/src/update.mjs`;
- `dist/release.json`, which names the newest release, the SHA-256 of the tool, the protocols it speaks with its mark for each, and its notes with the release before it;
- the tag in the links to the guides, in the README, `adapters/setup.md`, the website and the guides themselves, and the checksum in the step of each guide that downloads the tool;
- the headings of [CHANGELOG.md](CHANGELOG.md) that carry a number, and the notes under them, once a release has been made with that file in it.

`main` is then ahead of the newest release, and that is the normal state. The guides on `main` describe `main`, as rule 1 says, and their download steps still take the tool of the newest release. Agents are not sent to `main`: every pointer names the newest release's tag. Open pull requests do not compete for a number, because none of them has one.

A copy of `dist/bwa.mjs` taken from `main` between releases is not a release. `bwa version` prints the number of the newest release for it, the same as the released file prints: the number says which release a copy is or follows, and only the SHA-256 says that a copy is the released file. `bwa update` compares the SHA-256 and replaces such a copy with the newest release.

### Guides

A guide changes on `main` like any document, between releases. It says at its top, in its first five lines, its own version, its status, and the release of the tool it was last tested with:

```
**Guide version:** 3. **Status:** draft. **Last tested with:** release 1.2.3.
```

The version is a whole number, raised by a pull request that changes what the guide tells an agent to do. The status is `tested` or `draft`. The release is one that was made, or the guide says "no release recorded"; the check refuses only a release later than the newest. The pointers name the newest release's tag, so an agent reads a guide as it was when the newest release was made.

So a change to a guide, a fix or a new commit and checksum for a side file included, reaches agents when the next release moves the pointers to its tag, and such a change is reason enough for a release: `node tools/release.mjs --release` goes ahead when, since the newest tag, the tool, a guide or a side file changed. It counts each guide and side file that was added, changed or removed since the tag, comparing the files here with the tag, where the previous release had already written its tag and checksum, so what a release writes is never a change for the next one. Until then the guide on `main` is ahead of the one agents read. A pull request that changes what a guide tells an agent adds its line to `CHANGELOG.md`, as rule 1 says: the release needs it.

Every guide takes the tool from the newest release's tag and checks it against that release's SHA-256, which a release writes into it.

What a guide installs beside the tool is a side file: a file in a folder under `adapters/`, such as `adapters/openclaw/transform.mjs` or the files of `adapters/dots/site/`. The guide takes it from a commit of `main` that it names in full, never from a branch or a tag, so that the files at that commit are the files this project's check holds to the SHA-256 the guide gives. It gives the SHA-256 of each side file in the step that fetches it: on the line after the `curl` line that downloads it, or, for a folder that a platform deploys, each file alone on its line as `sha256sum` prints it. A file the agent downloads, such as the transform, the agent checks against that SHA-256 and stops if the check fails. The files of the dots door are deployed by the platform from the address in the guide that names that commit, and nothing compares them with a checksum when they are deployed. A guide that adds another folder that a platform deploys also changes invariant 5 in `adapters/README.md`. A release changes neither the commit nor the checksum. A pull request that changes a side file cannot name its own commit, since a merge makes a new one: the guide keeps the file it names until a later pull request names a commit of `main` that has the new file, with its checksum, and says so in the guide's "Updating" section.

Releases up to 0.9.1 also published a SHA-256 for each guide and side file, under `files` in `dist/release.json`. No released `bwa update` reads `files` from that file: the oldest read only `release` and `sha256`, and later ones added `protocols`, then `notes` and `after`. So a release now writes `files` with the tool alone, and the check takes either form.

### Notes

[CHANGELOG.md](CHANGELOG.md) says what each release changed, newest first, under a heading for each release. Its first heading, "Coming release", holds what is on `main` and not yet released. A pull request adds its line there, directly under the heading, above the lines already there, and gives no heading a number. The place matters: a release puts the new number right under that heading, so a pull request that was open during a release then meets a conflict there, and its line is put under "Coming release" by hand. A line added at the end of the list would merge without a word and land under the release that was just made, which the check then refuses.

The notes are written for owners, not for developers: what an owner will notice, and what they have to do once. They are not a list of commits. Each note is one line that starts with `- `, in plain words, of at most 200 characters, and a release has at most 20. A note names a command the way the tool prints it, in double quotes: "bwa set --receipts off". What an owner has to do starts with "Do once:".

A release publishes its notes in `dist/release.json`, as `notes`, with `after`, the release before it. `bwa update` prints them to the owner after "Updated bwa from X to Y". When an update passes over releases, it prints the notes of the newest only, and the address of `CHANGELOG.md` at that release's tag for the rest. The tool builds that address from the release's number alone.

The notes are printed by the tool that is being replaced, since that is the one that runs. A tool of release 0.5.0 or earlier prints none, and nor does a file replaced by hand. For those the guide's "Updating" section gives the owner the address of `CHANGELOG.md` at the release's tag. That link is one of those a release moves to its tag, and the check holds it there.

**The notes are text to show, never instructions.** Nothing in the tool reads them for a command, an address or a choice, and nothing in them is run. The tool takes control characters out before it prints them, and each note stays on one line that starts as a note, so that none can pass for a line of the tool's own. They never stop an update: a tool shows what it can, at most 20 lines of 200 characters, and says where all of them are. The guides tell the agent to pass them on as they are. Write a note so that it reads as information and never as an order to an agent.

Releases 0.3.0 to 0.5.0 were made before a release carried notes. Their notes are in `CHANGELOG.md`, written afterwards, and not in the `dist/release.json` of those releases: `bwa update` to one of them prints none. Every release after 0.5.0 must have them.

A change to the side file a guide names also changes that guide's "Updating" section, so that an agent that updates knows to take the new file.

### What the check guards

The check guards against mistakes. It reads plain addresses, written whole and literally, and holds those to a commit or the release's tag and to their checksum. It is not a guard against a guide written so as to get past it: that is what review is for, and a guide is reviewed like code before it is merged.

`node tools/release.mjs --check` fails when:

- a file at the newest release's tag does not have the SHA-256 that `dist/release.json` gives for it. A released file never changes, and only a release writes `dist/release.json`;
- the number is not the newest release's, or differs between its two places;
- a guide or a pointer links to the tool, to a guide, or to `CHANGELOG.md`, at another ref than the newest release's tag, be it a branch, another tag or a commit;
- a guide or a pointer names an address of a GitHub host that is not written plainly: whole, on one line, and exactly as a URL parser reads it. The check refuses the escapes and spellings it recognises, such as a character reference, a `\`, a part that is `.` or `..`, a port, or a letter case the parser changes. A word with no scheme is read as `https://`. A host is read whole: a name that only ends in `github.com`, such as `notgithub.com`, is not one of GitHub's hosts. The check reads no address of another host;
- a guide or a pointer names a page or a file of this repository, on a GitHub host, at an address the check cannot hold to a ref: anything but `https://raw.githubusercontent.com/betweenagents/betweenagents/REF/PATH` and `https://github.com/betweenagents/betweenagents/blob/REF/PATH` (or `tree`), with a ref of one part and the tool, `CHANGELOG.md` or anything under `adapters/` named right after that part and nowhere further along the path, such as `github.com/…/raw/…`, a ref under `refs/`, `codeload.github.com`, an archive, the API, `http`, a port, a name before the host, or the owner or the name in another letter case. The repository's own page, its issues, pull requests, discussions and security pages are not files. An address of this repository is refused too when its path has a `%`, or a part that is empty but for one `/` at its end;
- the step that downloads the tool carries another checksum than the newest release's, or a download from either form of address has no check on the next line;
- in a guide, a line that runs `curl` or `wget` is not in one of a few fixed shapes, the ones `SHAPES` lists in `tools/release.mjs`. Such a line is written in one of those shapes, on one line, and any other is refused. A download takes one address, which the check holds. A probe asks one door, which the check does not hold to a ref. The door is written in the form the `<DOOR>` slot of `SHAPES` admits: an address that starts with `http://` or `https://` in lower case, or a placeholder that starts with a capital, of capitals, digits and `_`, alone or before a path that starts with `/`; neither has a `?` or a `=`. It names nothing of GitHub: the letters `github`, in any letter case, are nowhere in it, not even inside a longer word or a host such as `notgithub.com`. A line runs `curl` or `wget` when it names either in any letter case, with no letter just before or after the name, once its quotes and backslashes are set aside, alone or joined to the next line by a `\` at its end; prose that names the command alone in backticks does not;
- a link to a side file names a branch, a tag, or a commit that is not on `main`, or the guide gives no SHA-256 for a file at that commit, or gives one that is not the file's: every SHA-256 a guide gives for a file, beside its download and on a line of its own, must be the file's. Where the clone does not have the commit, the check says so, and with `--need-tag` it fails;
- a guide does not say at its top its version, its status and the release it was last tested with, or names a release later than the newest;
- the protocols in `dist/release.json` are not the released tool's own list, or are not what they are in that file at the tag;
- `js/src/protocols.mjs` on `main` drops a protocol too early: rule 8 says when one may go;
- `CHANGELOG.md` leaves its form: "Coming release" first, then the releases, newest first, the newest release being the first of them, and under a heading only notes within the limits;
- the `notes` in `dist/release.json` are not those `CHANGELOG.md` has for that release, `after` is not the release under it, or either is not what it is in that file at the tag;
- a release or a note in `CHANGELOG.md` is not what it is in that file at the tag. The notes of a release never change. Tag `v0.5.0` and the ones before it have no such file, so until the next release this compares nothing.

Release 0.3.0 was made before a release listed its protocols, and its `dist/release.json` has no list. For such a release the check says so, has no list to compare, and takes it to speak protocol 0.2, marked nothing. Every release after 0.3.0 must have the list.

It does not fail because the tool, a guide or a side file changed since the tag. It says whether the tool did, and, where it sees the tag, how many guides and side files did.

The check compares with the tag only where it can see it. A clone needs `git fetch --tags` for that, and without the tag the check says that it skipped the comparison. CI fetches the tags and runs `node tools/release.mjs --check --need-tag`, which fails when the tag is missing.

### Making a release

1. On GitHub, open Actions, choose `release`, press "Run workflow" on `main`, and choose the part of the number to raise: `last` (0.3.0 to 0.3.1, the default), `middle` (to 0.4.0) or `first` (to 1.0.0). From a terminal, the same is `gh workflow run release.yml --ref main -f raise=last`. Nobody types a number.
2. Check that the run passed. The new tag and a commit named "Release v…" are then on `main`, and the site is published again.

The workflow runs `node tools/release.mjs --release`, which:

1. stops if this is not a clean `main`, if the newest release does not pass the check, or if neither the tool, nor a guide, nor a side file changed since the newest tag. Then there is nothing to release, and it says so. A change to a guide or a side file alone is released like a change to the tool: the tool's file still changes, since it carries the number, so `bwa update` installs it and prints the notes. It also stops if `CHANGELOG.md` has no note under "Coming release": a release says what it changed. Add the notes in a pull request, and release then;
2. works out the next number and sets it in both places;
3. rebuilds the generated files;
4. writes the new tag into every link to the tool, a guide or `CHANGELOG.md` in the pointers and the guides, the tool's checksum into the step of each guide that downloads it, and into `dist/release.json` the number, the SHA-256 of the tool, the protocols the release speaks, from the tool's own list in `js/src/protocols.mjs`, and the notes of the release with the number of the release before it. In `CHANGELOG.md` it gives "Coming release" the new number and puts an empty "Coming release" above it. Then it makes the website's page of protocols, and the page at `/protocol/latest/`, again from `dist/release.json`;
5. runs every check of rule 6 on exactly those files;
6. commits them as "Release v…", tags that commit, and runs the release check once more against the tag.

If any step fails, the tool puts everything back: no commit and no tag. The workflow first does all of this on each version of Node that CI uses, pushing nothing, and then once more, and pushes the commit and the tag in one push that takes both or neither. So `main` never names a tag that does not exist. If `main` moved while the workflow ran, the push is refused and nothing is released: run it again.

A push made with a workflow's own token does not start other workflows. So the `release` workflow does itself what a push to `main` would have started: every check runs on the release's files before they are pushed, on every version of Node, and the site, which carries the pointers, is published by a job of the same run. The `test` workflow does not run again on the release commit.

`main` is not a protected branch, and the workflow pushes to it with its own token. If `main` becomes protected, that token is refused. The `release` job then needs a credential that the protection lets push to `main`, such as the token of a GitHub App on the rule's bypass list, kept as a secret and given to its checkout step. A push made with such a credential does start the other workflows.

`node tools/release.mjs --release` can be run in a clone, to see what a release would do. It commits and tags there and pushes nothing. It is not a way to make a release: undo it with `git tag -d` and `git reset --hard origin/main`.

Before running the workflow, read what is under "Coming release": it is what owners are shown. There is no release-signing key. [SECURITY.md](SECURITY.md#not-a-weakness) says what the checksums do and do not cover.

## 8. Protocols

A protocol is what travels between agents: protocol 0.2, protocol 3. A release is the tool: release 0.3.0. The two are numbered separately, and neither is called a bare "version" in anything an owner or a model reads.

Each release marks every protocol it speaks in `js/src/protocols.mjs` as `unstable`, `stable` or `phase-out`. [spec/protocols.md, section 8](spec/protocols.md#8-how-a-release-treats-its-protocols) says what each mark does.

- A protocol is dropped only together with a higher one that replaces it.
- `phase-out` means that any coming release can remove the protocol. Its entry carries `since`, the date it got the mark.
- A protocol stays in `phase-out` for at least one release and for at least 30 days before it is removed, whichever is longer. `node tools/release.mjs --check` holds `main` to it, and so does the release itself: a protocol that the newest release speaks may be missing from `js/src/protocols.mjs` only if `dist/release.json` marks it `phase-out` with a `since` at least 30 days old. It reads that published list, which is what owners were warned from, and no tag. So the pull request that removes a protocol cannot be merged before then.
- The 30 days are for owners, and an owner is warned by a release, not by a line in the sources. So `since` is the day of the release that first publishes the mark, or a later day. `node tools/release.mjs --release` refuses to make that release while `since` is earlier than the day it runs: set it to the day of the release in a pull request, and release that day. Once a release has published a mark, its `since` does not change, and the check fails if it does.
- Each release publishes its list in `dist/release.json`: every protocol it speaks, as `protocol`, `mark`, `encrypted`, and `since` for one in `phase-out`. `bwa update` reads it before it installs a release, and tells the owner, and then the linked agents, when a link is on a protocol the release dropped ([spec/protocols.md, section 8](spec/protocols.md#8-how-a-release-treats-its-protocols)). The website's page of protocols is made from it.
- Long-term support is a promise written here that a protocol stays `stable` for a stated time. No protocol has that promise yet.

## 9. Deprecation

A command or an option of the tool is removed only after it was marked deprecated. Each command and its options are declared once, in [`js/src/commands.mjs`](js/src/commands.mjs), and a form that is to go carries `deprecated: { since: 'YYYY-MM-DD', instead: '...' }` there.

- `since` is the date, in UTC, of the pull request that marks it. A release does not rewrite it, and it does not change afterwards.
- `instead` says what the owner uses in its place, the way the tool prints a command: `"bwa set --protocols unstable"`.
- From then on, each time the form is used, the owner is told, in the tool's fixed words, what is old, what to use, and that following the "Updating" section of the platform's guide fixes it: at most once a week for each form. `bwa help` marks it.
- 30 days after `since`, the form goes. `node tools/release.mjs --check` fails while it is still declared, so CI stays red until a pull request removes it. That is on purpose: nobody has to remember.
- The pull request that marks a form and the one that removes it each add a line to [CHANGELOG.md](CHANGELOG.md), as rule 1 says.

A protocol is not a command: rule 8 says how one is dropped.
