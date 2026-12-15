#!/usr/bin/env node
// Makes a release, and keeps the published release true.
//
// A release is the tool, dist/bwa.mjs, taken from one git tag. dist/release.json names the
// newest release and the SHA-256 of the tool. "bwa update" reads it. The guides, and the pages
// that send an agent to a guide, name the same tag, and the step of each guide that downloads the
// tool carries its checksum.
//
// A guide is not part of a release. It says at its top its own version, its status and the
// release it was last tested with, and it changes on main without a release. What a guide
// installs beside the tool, a side file such as adapters/openclaw/transform.mjs, is fetched from a
// commit that the guide names, never from a branch or a tag, and the guide gives its SHA-256. The
// check holds that checksum to the file at that commit.
//
// dist/release.json also lists the protocols the release speaks, each with its mark, taken from
// the tool's own list in js/src/protocols.mjs when the release is made. "bwa update" compares
// that list with an agent's links before it installs anything, and the website's page of
// protocols is made from it. The check keeps the published list equal to the released tool's
// own, and refuses a list on main that drops a protocol too early. A release refuses to be the
// first to publish a phase-out mark with a date before its own day. See "Protocols" in
// CONTRIBUTING.md.
//
// A command or an option that js/src/commands.mjs marks deprecated is removed 30 days after its
// "since". The check fails while one older than that is still declared, so that CI is red until a
// pull request removes it. See "Deprecation" in CONTRIBUTING.md.
//
// CHANGELOG.md says what each release changed, in a few lines written for owners. Pull requests
// add their line under its heading for the coming release. A release gives that heading its
// number and writes the lines into dist/release.json as "notes", with "after", the release
// before it. "bwa update" prints them. A release with no notes is refused. The check keeps the
// file in its form and the published notes equal to the file's.
//
//   node tools/release.mjs --check             fail if any of that is untrue
//   node tools/release.mjs --check --need-tag  the same, and fail if the release's tag is not
//                                              in this clone. CI runs this one.
//   node tools/release.mjs --release [part]    make the next release in this clone: a commit
//                                              and a tag, neither of them pushed
//
// "part" is the part of the number to raise: last (0.3.0 to 0.3.1, the default), middle (to
// 0.4.0) or first (to 1.0.0). Nobody types a number.
//
// Between releases the number and dist/release.json stay as the last release left them, while
// the tool's sources and the guides change freely on main. Only --release changes them, and only the
// "release" workflow, started by hand on main, pushes what it made.
//
// See "Releases" in CONTRIBUTING.md.

import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { COMMANDS, deprecatedForms } from '../js/src/commands.mjs';
import { FIRST_PROTOCOL } from '../js/src/envelope.mjs';
import { MARKS, publishedProtocols, readPublishedProtocols } from '../js/src/protocols.mjs';
import { MAX_NOTES, MAX_NOTE_LENGTH, compareReleases, isReleaseNumber, sha256Hex } from '../js/src/update.mjs';

const root = new URL('..', import.meta.url);
const here = fileURLToPath(root);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

const TOOL = 'dist/bwa.mjs';
// One guide per platform. README.md and setup.md in that folder are not guides: see POINTERS.
const GUIDES = readdirSync(new URL('adapters/', root))
  .filter((name) => name.endsWith('.md') && !['README.md', 'setup.md'].includes(name))
  .map((name) => `adapters/${name}`);
/** What a guide installs beside the tool: a file in a folder under adapters/. Not part of a release. */
export const isSideFile = (path) => /^adapters\/[^/]+\/./.test(path);
/** The release: the tool. */
export const RELEASE_FILES = [TOOL];
// Pages read from main that send a person or an agent to the release. They name its tag and are
// not part of it.
const POINTERS = ['README.md', 'js/README.md', 'adapters/README.md', 'adapters/setup.md', 'site/index.html'];
const NAMING_THE_TAG = [...POINTERS, ...GUIDES];
const PUBLISHED = 'dist/release.json';
// Made from dist/release.json by tools/bundle.mjs, so a release writes them again.
const PAGES = ['site/protocols.html', 'site/protocol/latest/index.html'];
// The last release made before a release published its protocols. Every later one has the list.
const LAST_WITHOUT_PROTOCOLS = '0.3.0';
// What each release changed, for owners. Not a file of the release: nothing installs it.
const NOTES = 'CHANGELOG.md';
// Its heading for what is on main and not yet released.
const COMING = 'Coming release';
// The last release made before a release carried notes. Every later one has them.
const LAST_WITHOUT_NOTES = '0.5.0';
// How long a protocol stays in phase-out, at the least, before a release may remove it.
const PHASE_OUT_DAYS = 30;
// How long a deprecated command or option stays declared, at the most, after its "since".
const DEPRECATED_DAYS = 30;
// Where the number lives, besides dist/release.json and the files generated from these two.
const NUMBER_IN = {
  'js/package.json': /("version":\s*")([^"]*)(")/,
  'js/src/update.mjs': /(export const RELEASE = ')([^']*)(')/,
};
const numberIn = (path) => NUMBER_IN[path].exec(read(path))?.[2];
const PARTS = ['first', 'middle', 'last'];

const PROJECT = 'betweenagents\\/betweenagents';
// LINK, SIDE_LINK and FETCH read an address of this repository in its one plain spelling, the way
// a client reads it. addressProblems refuses every other spelling of an address of a GitHub host,
// so what they read is what a client fetches.
// A host starts where a word, a host name or a path does not go on: after "//", a space, a quote or
// a bracket, never inside a longer name such as one that only ends in github.com.
const HOST_START = '(?<![\\w.-])';
const AT_GITHUB = `${HOST_START}(?:raw\\.githubusercontent\\.com\\/${PROJECT}|github\\.com\\/${PROJECT}\\/(?:blob|tree))\\/`;
// Where a path in a link ends: at a space, or at what closes the link or the code around it.
const PATH = '[^\\s)"\'<>*`]*';
// A link to the tool, to a guide, or to the notes as they were in a release, at any ref: a branch,
// a tag or a commit. The ref must be the release's tag. The path is caught too, so that a link to
// a side file is left to SIDE_LINK.
const LINK = new RegExp(`(${AT_GITHUB})([^/\\s]+)(?=\\/(adapters\\/${PATH}|dist\\/bwa\\.mjs|CHANGELOG\\.md))`, 'g');
// A link to a side file, or to a folder of them: the ref, and the path.
const SIDE_LINK = new RegExp(`${AT_GITHUB}([^/\\s]+)\\/(adapters\\/[^/\\s]+\\/${PATH})`, 'g');
// Every token of a page that names a GitHub host is read with a URL parser, new URL, which reads a
// "\", a dot segment, a port, a trailing dot, a letter case and an escape the way browsers, fetch()
// and download tools do. A token whose text is not exactly what the parser makes of it is refused,
// whatever host it names, and so is one the parser cannot read: LINK, SIDE_LINK and FETCH, which read
// the text, then see what a client would fetch. An address of this repository is then held to the
// forms below, on its parsed form.
//
// The page is first read as its readers read it (see readAsReaders): a token is taken from that
// reading, and its text is the page's own text for it. A token whose reading is not its text, such
// as one with a character reference, a "\" escape, or a "\" and a line end inside it, is refused
// when it names a GitHub host.
//
// A token is a run of characters up to a space, a quote, a bracket, a backtick or a "*", without
// the punctuation that ends a sentence after it. It names a GitHub host when its reading, in any
// letter case, with its %-escapes read and in its compatibility form, has github.com or
// githubusercontent.com in it, or when the parser reads its host as one of GitHub's hosts.
const TOKEN = /[^\s"'<>`()[\]{}*|]+/g;
// GitHub's hosts: github.com, githubusercontent.com and any name under them, whatever characters
// its labels have, empty ones too, with or without the dot that ends a name. A name that only ends
// in github.com, such as notgithub.com, is another host.
const GITHUB_HOST = /^(?:[^.]*\.)*(?:github|githubusercontent)\.com\.?$/;
const MENTIONS_GITHUB = /(?:github|githubusercontent)\.com/;
// Where an address starts in a token: at its scheme, as in --url=https://…, or else at the token's
// start, for an address written without one, which the check reads as https.
const SCHEME = /[a-z][a-z0-9+.-]*:[/\\]/i;
const PROJECT_PATH = '/betweenagents/betweenagents';
// A page of the repository that is not a file: the repository itself, its issues, pull requests,
// discussions and security pages. Read on what follows the owner and the name.
const NOT_A_FILE = /^(?:\/?(?:[#?]\S*)?|\/(?:issues|pulls?|discussions|security)(?:[/#?]\S*)?)$/;
// The forms of an address of a file that LINK and SIDE_LINK read: one ref of one part, then a path.
// A ref such as refs/heads/main is not one of them.
const FILE_FORM = { 'raw.githubusercontent.com': /^\/(?!refs\/)[^/]+\/./, 'github.com': /^\/(?:blob|tree)\/(?!refs\/)[^/]+\/./ };
// Where the ref ends in such an address: after its first part on raw.githubusercontent.com, after
// blob or tree and the ref's first part on github.com. GitHub reads a ref of several parts when a
// branch has that name, so a file the check holds (the tool, CHANGELOG.md, anything under
// adapters/) is named right after a ref of one part, and nowhere further along the path.
const REF_PARTS = { 'raw.githubusercontent.com': 2, 'github.com': 3 };
const heldFurtherOn = (parts) => parts.some((part, at) => at > 0 && (part === 'adapters' || part === 'CHANGELOG.md' || (part === 'dist' && parts[at + 1] === 'bwa.mjs')));

// The character references a browser or a Markdown renderer reads, by name, that make a character
// an address can hold, or one a URL parser reads as such or drops from a host: the ASCII
// punctuation, the letter-like signs, and the invisible ones.
const NAMED = {
  Tab: '\t', NewLine: '\n', excl: '!', quot: '"', QUOT: '"', num: '#', dollar: '$', percnt: '%', amp: '&', AMP: '&',
  apos: "'", lpar: '(', rpar: ')', ast: '*', midast: '*', plus: '+', comma: ',', period: '.', sol: '/', colon: ':',
  semi: ';', lt: '<', LT: '<', equals: '=', gt: '>', GT: '>', quest: '?', commat: '@', lsqb: '[', lbrack: '[',
  bsol: '\\', rsqb: ']', rbrack: ']', Hat: '^', lowbar: '_', UnderBar: '_', grave: '`', DiacriticalGrave: '`',
  lcub: '{', lbrace: '{', verbar: '|', vert: '|', VerticalLine: '|', rcub: '}', rbrace: '}', nbsp: '\u00a0',
  NonBreakingSpace: '\u00a0', ell: 'l', planckh: 'h', ii: 'i', ee: 'e', dd: 'd', DD: 'D', shy: '\u00ad',
  ZeroWidthSpace: '\u200b', zwnj: '\u200c', zwj: '\u200d', lrm: '\u200e', rlm: '\u200f', NoBreak: '\u2060',
  af: '\u2061', ApplyFunction: '\u2061', it: '\u2062', InvisibleTimes: '\u2062', ic: '\u2063', InvisibleComma: '\u2063',
};
const REFERENCE = /^&(?:#(\d{1,8})|#[xX]([0-9a-fA-F]{1,7})|([A-Za-z][A-Za-z0-9]{0,31}));/;
const named = (name) => NAMED[name] ?? /^([A-Za-z])(?:opf|scr|fr)$/.exec(name)?.[1];
const ASCII_PUNCTUATION = /[!-/:-@[-`{-~]/;
// An HTML tag, up to its ">" or to where it stops, with every quoted value in it. A tag stops at a
// "<" or a ">" outside quotes, so the search goes on after it and reads each character once.
const TAG = /<[A-Za-z][^<>"']*(?:(?:"[^"]*"|'[^']*')[^<>"']*)*/g;
const QUOTED = /"[^"]*"|'[^']*'/g;

/**
 * The spans of `text` inside a Markdown code span or a fenced block, between a run of backticks
 * that no "\" comes before and the next run of as many, as [start, end) pairs, in order.
 */
function codeSpans(text) {
  const runs = [...text.matchAll(/`+/g)].map(({ 0: run, index }) => ({ start: index, length: run.length }));
  // For each run, the next run of the same length.
  const next = new Array(runs.length).fill(-1);
  const seen = new Map();
  for (let at = runs.length - 1; at >= 0; at -= 1) {
    next[at] = seen.get(runs[at].length) ?? -1;
    seen.set(runs[at].length, at);
  }
  const spans = [];
  for (let at = 0; at < runs.length;) {
    const close = text[runs[at].start - 1] === '\\' ? -1 : next[at];
    if (close === -1) {
      at += 1;
      continue;
    }
    spans.push([runs[at].start + runs[at].length, runs[close].start]);
    at = close + 1;
  }
  return spans;
}

/**
 * `text` as its readers read it, with where each character of the reading was written: `from` and
 * `to`, for each, the span of `text` it comes from. A shell joins a line that ends in "\" to the
 * next; outside a code span or a fenced block, Markdown reads a "\" before a punctuation mark as
 * that mark, and a browser and Markdown read a character reference, by number or by name; and a
 * browser drops a tab or a line end from every quoted value in a tag.
 */
function readAsReaders(text) {
  let read = '';
  let from = [];
  let to = [];
  const put = (characters, start, end) => {
    read += characters;
    for (let unit = 0; unit < characters.length; unit += 1) {
      from.push(start);
      to.push(end);
    }
  };
  const code = codeSpans(text);
  let span = 0;
  for (let at = 0; at < text.length;) {
    const next = text[at + 1];
    while (span < code.length && code[span][1] <= at) span += 1;
    const inCode = span < code.length && code[span][0] <= at;
    if (text[at] === '\\' && (next === '\n' || (next === '\r' && text[at + 2] === '\n'))) {
      at += next === '\n' ? 2 : 3;
    } else if (inCode) {
      put(text[at], at, at + 1);
      at += 1;
    } else if (text[at] === '\\' && next !== undefined && ASCII_PUNCTUATION.test(next)) {
      put(next, at, at + 2);
      at += 2;
    } else {
      const reference = text[at] === '&' ? REFERENCE.exec(text.slice(at, at + 40)) : null;
      const number = reference && (reference[1] !== undefined ? Number(reference[1]) : reference[2] !== undefined ? parseInt(reference[2], 16) : null);
      const character = !reference ? null
        : number === null ? named(reference[3]) ?? null
          : number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff) ? String.fromCodePoint(number) : '\ufffd';
      if (character === null) {
        put(text[at], at, at + 1);
        at += 1;
      } else {
        put(character, at, at + reference[0].length);
        at += reference[0].length;
      }
    }
  }
  const dropped = new Set();
  for (const tag of read.matchAll(TAG)) {
    for (const value of tag[0].matchAll(QUOTED)) {
      const start = tag.index + value.index;
      for (let at = start; at < start + value[0].length; at += 1) if (/[\t\n\r]/.test(read[at])) dropped.add(at);
    }
  }
  if (dropped.size) {
    let joined = '';
    const keptFrom = [];
    const keptTo = [];
    for (let at = 0; at < read.length; at += 1) {
      if (dropped.has(at)) continue;
      joined += read[at];
      keptFrom.push(from[at]);
      keptTo.push(to[at]);
    }
    [read, from, to] = [joined, keptFrom, keptTo];
  }
  return { read, from, to };
}

/** `text` with its %-escapes read where they make UTF-8, else as written, in lower case. */
const loosely = (text) => {
  let read = text;
  try {
    read = decodeURIComponent(text);
  } catch {
    read = text.replace(/%([0-9a-f]{2})/gi, (escape, hex) => String.fromCharCode(parseInt(hex, 16)));
  }
  return read.toLowerCase();
};

// An escape in the text of a word: a "&" before a "#" or a letter, a "\", or a character outside
// printable ASCII. Some reader may read each such escape as another character, or as none: the
// check does not need to know which, as a word with one is refused whenever it could name a
// GitHub host once its escapes are read (see mayNameGitHub).
const ESCAPE = /&[#A-Za-z]|\\|[^\x20-\x7e]/;
// How many characters an escape the check does not read may stand for, beside its own letters.
const WIDE = 4;
const NUMERIC = /&#(?:[xX]([0-9a-fA-F]+)|(\d+));?/y;
const BY_NAME = /&([A-Za-z][A-Za-z0-9]*)(;?)/y;
const BACKSLASHED = /\\(?:\r?\n|([0-9A-Za-z]*))/y;
const GITHUB_NAMES = ['github.com', 'githubusercontent.com'];

/**
 * Whether `text`, a word as written, could name github.com or githubusercontent.com once its
 * escapes are read, whatever a reader reads them as. A character reference by number is its
 * character; one by name, with its ";", that tools/release.mjs lists, is its character; any other
 * reference by name, and a "\" with the letters and digits after it, is any text of at most WIDE
 * characters more than it has letters and digits; a "\" with a line end is nothing; a "\" before
 * another character is any text of at most two characters; and another character outside
 * printable ASCII is what its compatibility form is, in lower case, with the invisible ones
 * dropped, each character still outside printable ASCII being any text of at most two.
 */
function mayNameGitHub(text) {
  // Each item is one character, or a number: any text of at most that many characters.
  const items = [];
  const plain = (characters) => {
    for (const character of characters.normalize('NFKC').toLowerCase().replace(/\p{Default_Ignorable_Code_Point}/gu, '')) {
      items.push(/[\x20-\x7e]/.test(character) ? character : 2);
    }
  };
  const at = (pattern, from) => {
    pattern.lastIndex = from;
    return pattern.exec(text);
  };
  for (let from = 0; from < text.length;) {
    let found;
    if ((found = at(NUMERIC, from))) {
      const number = found[1] !== undefined ? parseInt(found[1], 16) : Number(found[2]);
      if (number >= 0x80 && number <= 0x9f) items.push(WIDE);
      else plain(number > 0 && number <= 0x10ffff && !(number >= 0xd800 && number <= 0xdfff) ? String.fromCodePoint(number) : '�');
    } else if ((found = at(BY_NAME, from))) {
      const character = found[2] ? named(found[1]) : undefined;
      if (character !== undefined) plain(character);
      else items.push(WIDE + found[1].length);
    } else if ((found = at(BACKSLASHED, from))) {
      if (found[1] !== undefined) items.push(found[1] ? WIDE + found[1].length : 2);
    } else {
      found = [text[from]];
      plain(text[from]);
    }
    from += found[0].length;
  }
  return GITHUB_NAMES.some((name) => {
    // The numbers of characters of the name that a reading of the items so far can end with.
    let ends = new Set([0]);
    for (const item of items) {
      const next = new Set([0]);
      for (const end of ends) {
        if (end === name.length) return true;
        if (typeof item === 'string') {
          if (name[end] === item) next.add(end + 1);
        } else {
          for (let more = 0; more <= item && end + more <= name.length; more += 1) next.add(end + more);
        }
      }
      ends = next;
    }
    return ends.has(name.length);
  });
}

/** What the parser makes of `address`, or null when it cannot read it. */
const parse = (address) => {
  try {
    return new URL(address);
  } catch {
    return null;
  }
};

/**
 * The addresses of GitHub hosts in `text` that the check cannot hold to a commit and a checksum, one
 * line each: any such address that the URL parser cannot read, or whose text is not exactly what the
 * parser makes of it; and any address of this repository, page or file, whose parsed form is not
 * https on github.com or raw.githubusercontent.com, with no name, password or port, the owner and
 * the name in lower case, a path with no % and no empty part but for one "/" at its end, and a
 * page that is not a file or a file in a form that LINK and SIDE_LINK read: such as
 * github.com/…/raw/…, a ref under refs/, codeload.github.com, an archive or the API.
 */
export function addressProblems(path, text) {
  const found = [];
  const refuse = (address, why) => found.push(`${path} names ${address}, an address of a GitHub host in a form the check cannot hold to a commit and a checksum: ${why}. Name a file as raw.githubusercontent.com/betweenagents/betweenagents/REF/PATH or github.com/betweenagents/betweenagents/blob/REF/PATH, at the release's tag, or at a commit for a side file, written as it is read`);
  const { read: reading, from, to } = readAsReaders(text);
  for (const { 0: token, index } of reading.matchAll(TOKEN)) {
    // The punctuation that ends a sentence, and at most one dot, are not part of the address.
    const trimmed = token.replace(/[,:;!?]+$/, '').replace(/\.$/, '');
    const start = trimmed.search(SCHEME);
    const address = start === -1 ? trimmed : trimmed.slice(start);
    if (!address) continue;
    const first = index + (start === -1 ? 0 : start);
    const asWritten = text.slice(from[first], to[first + address.length - 1]);
    const written = start === -1 ? `https://${address}` : address;
    const url = parse(written);
    const host = url?.hostname.toLowerCase() ?? '';
    const escaped = ESCAPE.test(asWritten);
    if (!GITHUB_HOST.test(host) && !MENTIONS_GITHUB.test(loosely(address).normalize('NFKC').replace(/\p{Default_Ignorable_Code_Point}/gu, '')) && !(escaped && mayNameGitHub(asWritten))) continue;
    if (escaped && asWritten === address) {
      const client = url?.href;
      refuse(JSON.stringify(asWritten), `it holds an escape, which a reader may read as a part of the address${client && client !== written ? `, and a client reads it as ${client}` : ''}`);
      continue;
    }
    if (asWritten !== address) {
      // Said as a client reads the text itself too, where it reads it otherwise.
      const plainly = start === -1 ? `https://${asWritten}` : asWritten;
      const client = parse(plainly)?.href;
      refuse(JSON.stringify(asWritten), client && client !== plainly ? `a client reads it as ${client}, and a reader as ${address}` : `a reader reads it as ${address}`);
      continue;
    }
    if (!url) {
      refuse(address, 'it cannot be read as an address');
      continue;
    }
    // A parser adds a "/" to an address that has no path: that one is written as it is read.
    const read = url.href;
    if (written !== read && !(url.pathname === '/' && !url.search && !url.hash && `${written}/` === read)) {
      refuse(address, `a client reads it as ${read}`);
      continue;
    }
    // An address of this repository, read as a client reads it: one whose path names it, as its
    // owner or its name, in any letter case.
    if (!GITHUB_HOST.test(host) || !loosely(url.pathname).split('/').includes('betweenagents')) continue;
    const rest = url.pathname.startsWith(PROJECT_PATH) ? url.pathname.slice(PROJECT_PATH.length) : null;
    if (!(host in FILE_FORM) || url.protocol !== 'https:' || url.username || url.password || url.port || rest === null || !(rest === '' || rest.startsWith('/'))) {
      refuse(address, 'only https://github.com/betweenagents/betweenagents and https://raw.githubusercontent.com/betweenagents/betweenagents, as written here, are held');
      continue;
    }
    if (rest.includes('%') || !rest.replace(/\/$/, '').split('/').slice(1).every((part) => part !== '')) {
      refuse(address, 'its path has a % or an empty part');
      continue;
    }
    const after = `${rest}${url.search}${url.hash}`;
    if (host === 'github.com' && NOT_A_FILE.test(after)) continue;
    if (FILE_FORM[host]?.test(rest) && !heldFurtherOn(rest.split('/').slice(REF_PARTS[host]))) continue;
    refuse(address, 'it is not a page of the repository, nor a file at one ref of one part');
  }
  return found;
}

// A commit, named in full: what was checked is then what is fetched.
const COMMIT = /^[0-9a-f]{40}$/;
// A download step: a curl line, then the line that checks what it downloaded.
//   curl ... https://raw.githubusercontent.com/betweenagents/betweenagents/v1.2.3/dist/bwa.mjs
//   echo "<64 hex>  path/to/bwa.mjs.new" | sha256sum -c - ...
// Any line that downloads with curl or wget from either form of address counts as a download, the
// command followed by a space or a tab, and the line going on after a "\\" at its end.
const FETCH = `(?:curl|wget)[ \\t](?:\\\\\\n|[^\\n])*${AT_GITHUB}([^/\\s]+)\\/(\\S+)`;
const DOWNLOAD = new RegExp(`(${FETCH}\\n\\s*echo ")([0-9a-f]{64})`, 'g');
const FETCHES = new RegExp(FETCH, 'g');
// The name of a command that downloads: "curl" or "wget", in any letter case, with no letter
// just before or just after it; a digit, a path or a sign may touch it. Quotes and backslashes are
// taken out of the text before it is looked for, so that "c'url'" or "\\wget" is found too. A
// shell's expansions are not followed. Only prose that names the command alone, in backticks, as
// in "the `curl` line of step 1", is not counted.
const DOWNLOADER = /(?<![a-z])(?:curl|wget)(?![a-z])/gi;
const NAMED_IN_PROSE = /`(?:curl|wget)`/g;
const downloaders = (text) => text.replace(NAMED_IN_PROSE, '').replace(/['"\\]/g, '').match(DOWNLOADER)?.length ?? 0;
// The command of a download line, written plainly: curl or wget, alone, followed by a space or a tab.
const PLAIN_COMMAND = /(?<![\w./\\'"$`{}-])(?:curl|wget)[ \t]/g;
// The options a door check may carry, and the argument each takes. Nothing else stands on it but
// its one address.
const DOOR_OPTIONS = new Map([
  ['-o', (arg) => arg === '/dev/null'],
  ['-X', (arg) => arg === 'POST'],
  // A format read from a file, "@file", could write a file: it is refused with "%output".
  ['-w', (arg) => !/%output/i.test(arg) && !arg.replace(/['"]/g, '').startsWith('@')],
  ['-H', () => true],
  ['-d', () => true],
]);
const DOOR_FLAGS = /^-[sSfL]+$/;
// The one address a download line may hold: a file of this repository, written whole and
// literally, in a form the check holds to a ref and a checksum.
const PLAIN_DOWNLOAD = new RegExp(`^https:\\/\\/(?:raw\\.githubusercontent\\.com\\/${PROJECT}|github\\.com\\/${PROJECT}\\/(?:blob|tree))\\/[^/\\s]+\\/[^\\s]+$`);
// What never stands inside a plain address on a download line.
const NOT_PLAIN = /['"\\{}[\]$`]/;
// The options of curl and of wget, on a download line, that take the next word as their value,
// unless the value is joined to them. Any other option is taken to stand alone, so that a word
// after it that could be an address counts as one. Also, the options that name where the output
// goes, a long one by the start of its name: a download line has one at most.
const OPTIONS = {
  curl: {
    short: 'oHdwXA',
    long: ['--output', '--header', '--data', '--write-out', '--request', '--user-agent'],
    output: { short: 'oO', long: ['--output', '--remote-name'] },
  },
  wget: {
    short: 'OoaUP',
    long: ['--output-document', '--output-file', '--append-output', '--user-agent', '--header', '--directory-prefix'],
    output: { short: 'O', long: ['--output-document'] },
  },
};
// Where a command on the line ends: a word that holds a separator or a redirection.
const COMMAND_END = /[;&|<>()]/;

/**
 * Whether `word` could be read as an address: it has a scheme or names GitHub, or its first part,
 * up to a "/", "?" or "#" and after a name and an "@", has a letter or a digit and is a dotted
 * name or an IP, has a ":" or a bracket, is "localhost", is a number, or is followed by a path.
 * A file name such as "~/bwa/bwa.mjs.new" or "/dev/null" starts with no such part, and a value
 * an option takes, such as the file after "-o", is not asked about. When in doubt, it could.
 */
function mayBeAnAddress(word) {
  if (word.includes('://') || /github/i.test(word)) return true;
  const [first] = word.split(/[/?#]/);
  const host = first.slice(first.lastIndexOf('@') + 1);
  if (!/[a-z0-9]/i.test(host)) return false;
  return host.includes('.') || /[:[\]]/.test(host) || /^localhost$/i.test(host) || /^(?:\d+|0x[0-9a-f]+)$/i.test(host) || word.length > first.length;
}

/**
 * The words of the download line `rest` that could be read as addresses, and the number of
 * options on it that name where the output goes. Options of the line's curl or wget, and the
 * value each takes, are no address; nor is an option of another command on the line.
 */
function downloadWords(rest) {
  const words = rest.split(/\s+/).filter(Boolean);
  const at = words.findIndex((word) => /(?:^|[^\w./\\'"$`{}-])(?:curl|wget)$/.test(word));
  const tool = at < 0 ? null : words[at].slice(-4);
  const addresses = [];
  let outputs = 0;
  let options = tool !== null;
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (index === at) continue;
    if (index > at && options && COMMAND_END.test(word)) options = false;
    if (index > at && options && word === '--') {
      options = false;
      continue;
    }
    if (word.startsWith('-') && word.length > 1) {
      if (index < at || !options) continue;
      const { short, long, output } = OPTIONS[tool];
      if (word.startsWith('--')) {
        if (output.long.some((name) => word.startsWith(name))) outputs += 1;
        if (long.includes(word)) index += 1;
        continue;
      }
      // Short options run together, up to the first that takes a value: the rest of the word is
      // that value, or else the next word is.
      const letters = word.slice(1);
      const valueAt = [...letters].findIndex((letter) => short.includes(letter));
      const flags = valueAt < 0 ? letters : letters.slice(0, valueAt + 1);
      outputs += [...flags].filter((letter) => output.short.includes(letter)).length;
      if (valueAt === letters.length - 1) index += 1;
      continue;
    }
    if (mayBeAnAddress(word)) addresses.push(word);
  }
  return { addresses, outputs };
}

/**
 * `text` with each quoted part, its quotes included, and each character after a backslash written
 * as "_", so that what is not "_" is what a shell reads outside quotes. Null when a quote is not
 * closed.
 */
function outsideQuotes(text) {
  let out = '';
  for (let at = 0; at < text.length; at += 1) {
    const char = text[at];
    let end = at;
    if (char === "'") end = text.indexOf("'", at + 1);
    else if (char === '"') {
      for (end = at + 1; end < text.length && text[end] !== '"'; end += text[end] === '\\' ? 2 : 1);
      if (end >= text.length) end = -1;
    } else if (char === '\\') end = Math.min(at + 1, text.length - 1);
    if (end < 0) return null;
    out += char === '\\' ? `\\${'_'.repeat(end - at)}` : end > at || char === "'" || char === '"' ? '_'.repeat(end - at + 1) : char;
    at = end;
  }
  return out;
}

/**
 * Whether the command `text` only checks a door, `masked` being `text` as outsideQuotes gives it:
 * curl, written plainly, with one address that names nothing of GitHub, the options of
 * DOOR_OPTIONS and DOOR_FLAGS alone, and what it gets thrown away with "-o /dev/null" or sent to
 * the terminal by a POST. Nothing outside quotes takes its output or runs anything: no pipe, no
 * redirection, no "$", no parenthesis or brace, and no command substitution even within quotes.
 */
function onlyChecksADoor(text, masked) {
  if (/github/i.test(text) || /`|\$\(/.test(text) || /[^\w\s./:@=%,+-]/.test(masked)) return false;
  const words = [...masked.matchAll(/\S+/g)].map((word) => text.slice(word.index, word.index + word[0].length));
  if (words[0] !== 'curl') return false;
  let addresses = 0;
  let thrownAway = false;
  for (let at = 1; at < words.length; at += 1) {
    const word = words[at];
    if (DOOR_FLAGS.test(word)) continue;
    if (DOOR_OPTIONS.has(word)) {
      at += 1;
      if (at >= words.length || !DOOR_OPTIONS.get(word)(words[at])) return false;
      if (word === '-o' || word === '-X') thrownAway = true;
    } else if (word.startsWith('-')) return false;
    else addresses += 1;
  }
  return addresses === 1 && thrownAway;
}

/**
 * The guide `text` as a shell reads it, one command line each: a line that ends in a "\" goes on
 * with the next. Each comes with the lines of the guide it was written on.
 */
function commandLines(text) {
  const found = [];
  let lines = [];
  for (const line of text.split('\n')) {
    lines.push(line);
    if (/\\[ \t]*$/.test(line)) continue;
    found.push({ line: lines.map((one) => one.replace(/\\[ \t]*$/, '')).join(''), lines });
    lines = [];
  }
  if (lines.length) found.push({ line: lines.join('\n'), lines });
  return found;
}

/**
 * What is wrong with the lines of the guide `text`, at `path`, that download, one line each. A
 * line, joined to the next after a "\" at its end, downloads when it names curl or wget, in any
 * letter case, once quotes and backslashes are set aside, unless each command on it that does
 * only checks a door: such commands are set aside, and the rest of the line, if it still names
 * curl or wget, is a download line. A download line is written on one line of the guide, names
 * curl or wget once, plainly as its command, names where its output goes once at most, and holds
 * exactly one word that could be read as an address (see mayBeAnAddress), with no quote,
 * backslash, brace, bracket, "$" or backtick in it, and that address is a file of this repository
 * in a form the check holds.
 * To find curl or wget and what a door check keeps, this reads shell commands as far as quotes, a
 * "\" at a line's end, "&&", "||", ";", "&", redirections and curl's and wget's options; it reads
 * no grammar of addresses, and follows none of a shell's expansions. The check guards against
 * mistakes, and a guide written to deceive is for review to find.
 */
export function downloadLineProblems(path, text) {
  const found = [];
  for (const { line, lines } of commandLines(text)) {
    if (!downloaders(line)) continue;
    // Each command on the line, between "&&", "||", ";" and "&" outside quotes, that only checks
    // a door is set aside. An "&" that leads or follows a redirection, as in "&>", "&>>" or
    // "2>&1", ends no command: the redirection stays in it, and refuses it the exemption.
    let rest = line;
    const masked = outsideQuotes(line);
    if (masked !== null) {
      const kept = [];
      let start = 0;
      for (const end of [...[...masked.matchAll(/&&|\|\||;|(?<![<>])&(?!>)/g)].map((separator) => separator.index), masked.length]) {
        const command = line.slice(start, end);
        const exempt = downloaders(command) && onlyChecksADoor(command, masked.slice(start, end));
        const next = end + (masked.startsWith('&&', end) || masked.startsWith('||', end) ? 2 : 1);
        kept.push(exempt ? ' '.repeat(end - start) : command, line.slice(end, next));
        start = next;
      }
      rest = kept.join('');
    }
    if (!downloaders(rest)) continue;
    const written = lines.map((one) => one.trim()).join(' ');
    const refuse = (why) => found.push(`${path} has a download line that ${why}: ${written}. Write it on one line, with one address, written whole and literally: raw.githubusercontent.com/betweenagents/betweenagents/REF/PATH at the release's tag, or at a commit for a side file`);
    if (lines.length > 1 || /\\\s*$/.test(rest)) {
      refuse('goes on to the next line');
      continue;
    }
    if (downloaders(rest) !== 1 || (rest.match(PLAIN_COMMAND)?.length ?? 0) !== 1) {
      refuse('does not name curl or wget once, written plainly as its command');
      continue;
    }
    const { addresses, outputs } = downloadWords(rest);
    if (addresses.length !== 1) refuse(`holds ${addresses.length} addresses, not one`);
    else if (outputs > 1) refuse('names where its output goes more than once');
    else if (NOT_PLAIN.test(addresses[0])) refuse('has a quote, a backslash, a brace, a bracket, a "$" or a backtick in its address');
    else if (!PLAIN_DOWNLOAD.test(addresses[0]) || addressProblems(path, addresses[0]).length) refuse('downloads from an address the check does not hold');
  }
  return found;
}
// The checksum of a side file that is not downloaded by a curl line, such as each file of a
// folder that a platform deploys, as sha256sum prints it, alone on its line:
//   <64 hex>  adapters/dots/site/worker/index.js
const LISTED = /^([0-9a-f]{64}) {2}(adapters\/[^/\s]+\/\S+)$/gm;
// The top of a guide, within its first lines: its own version, its status, and the release of
// the tool it was last tested with.
//   **Guide version:** 3. **Status:** draft. **Last tested with:** release 1.2.3.
const GUIDE_TOP = /^\*\*Guide version:\*\* (\d+)\. \*\*Status:\*\* (tested|draft)\. \*\*Last tested with:\*\* (release (\d+\.\d+\.\d+)|no release recorded)\.(?: |$)/m;
const GUIDE_TOP_LINES = 5;

/** Runs git here. Returns its output, or null when it fails or there is no git. */
function git(args, options = {}) {
  try {
    return execFileSync('git', args, { cwd: here, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16_777_216, ...options });
  } catch {
    return null;
  }
}

const hasTag = (release) => git(['rev-parse', '--quiet', '--verify', `refs/tags/v${release}^{commit}`]) !== null;

/** The SHA-256 of each of `paths` at a release's tag, or null when this clone has no such tag. */
function atTag(release, paths) {
  if (!hasTag(release)) return null;
  return Object.fromEntries(paths.map((path) => {
    const file = git(['show', `refs/tags/v${release}:${path}`]);
    return [path, file === null ? 'not in the tag' : sha256Hex(file)];
  }));
}

/** True when origin has the release's tag. False when it has not, or cannot be asked. */
function isTaggedOnOrigin(release) {
  const remote = git(['ls-remote', '--tags', 'origin', `refs/tags/v${release}`], { timeout: 15_000 });
  return remote !== null && remote.length > 0;
}

/** The SHA-256 of the one file of a release, the tool, as it is in this folder now, under its path. */
const current = () => Object.fromEntries(RELEASE_FILES.map((path) => [path, sha256Hex(readFileSync(new URL(path, root)))]));

/** Whether the tool here is another file than the newest release's. */
const toolChanged = (published) => current()[TOOL] !== published.sha256;

/** What is untrue of the published release, one line each. With `needTag`, a tag that cannot be seen is one of them. */
function problems({ needTag = false } = {}) {
  const found = [];
  const packageRelease = numberIn('js/package.json');
  if (!isReleaseNumber(packageRelease)) return [`js/package.json: "version" is "${packageRelease}", which is not three numbers, like 1.2.3`];
  if (numberIn('js/src/update.mjs') !== packageRelease) found.push(`js/src/update.mjs says release ${numberIn('js/src/update.mjs')} and js/package.json says ${packageRelease}. They are always the same`);

  let published;
  try {
    published = JSON.parse(read(PUBLISHED));
  } catch {
    return [...found, `${PUBLISHED} is missing or is not JSON. Restore it: only a release writes it`];
  }
  const isChecksum = (text) => typeof text === 'string' && /^[0-9a-f]{64}$/.test(text);
  const { release, sha256, files } = published;
  if (!isReleaseNumber(release) || !isChecksum(sha256) || !files || !Object.values(files).every(isChecksum) || files[TOOL] !== sha256) {
    return [...found, `${PUBLISHED} needs "release", like 1.2.3, "files", with the SHA-256 of each file of the release, and "sha256", the one of ${TOOL}. Restore it: only a release writes it`];
  }

  // The protocols the release speaks. Releases up to 0.3.0 published none.
  const listed = published.protocols === undefined ? undefined : readPublishedProtocols(published.protocols);
  const own = publishedProtocols();
  if (listed === null || listed?.some(({ mark }) => !MARKS.includes(mark)) || (listed === undefined && compareReleases(release, LAST_WITHOUT_PROTOCOLS) > 0)) {
    return [...found, `${PUBLISHED} needs "protocols": the protocols release ${release} speaks, each as { "protocol", "mark", "encrypted" }, with "since" for one in phase-out. Restore it: only a release writes it`];
  }
  // The same list as the released tool's own. Where the tool here is the released file, its
  // sources are here too: tools/bundle.mjs --check ties dist/bwa.mjs to js/src.
  if (listed && sha256Hex(readFileSync(new URL(TOOL, root))) === sha256 && JSON.stringify(listed) !== JSON.stringify(readPublishedProtocols(own))) {
    found.push(`${PUBLISHED} lists the protocols ${JSON.stringify(listed)}, and the released tool's own list in js/src/protocols.mjs is ${JSON.stringify(own)}. They are always the same: only a release writes ${PUBLISHED}, so restore it`);
  }
  // What main would release next may not drop a protocol too early.
  found.push(...removedTooEarly(listed, own), ...phaseOutDates(listed, own));
  // A deprecated form is removed in time, with nobody having to remember it.
  found.push(...deprecatedTooLong(COMMANDS));

  // What each release changed, and what the newest release published of it.
  found.push(...notesProblems(published));

  // The number is that of the newest release until the next release is made.
  if (packageRelease !== release) {
    found.push(`js/package.json says ${packageRelease}, and the newest release is ${release}. Nobody raises the number by hand: put ${release} back, then run: node tools/bundle.mjs. The release workflow sets the next number`);
  }

  // The files that dist/release.json lists are as they were at the tag: the tool, and up to 0.9.1 the guides too. So is the list of protocols.
  const tagged = atTag(release, Object.keys(files));
  if (tagged) {
    const then = git(['show', `refs/tags/v${release}:${PUBLISHED}`]);
    let thenListed = null;
    let thenNotes = null;
    try {
      const { protocols, notes, after } = JSON.parse(then);
      thenListed = protocols;
      thenNotes = [notes, after];
    } catch {
      // No such file at the tag, or not JSON: reported as a list and as notes that differ.
    }
    if (then === null || JSON.stringify(thenListed) !== JSON.stringify(published.protocols)) {
      found.push(`"protocols" in ${PUBLISHED} is not what it is at the tag v${release}. A release's list never changes, and only a release writes ${PUBLISHED}: restore it`);
    }
    if (then === null || JSON.stringify(thenNotes) !== JSON.stringify([published.notes, published.after])) {
      found.push(`"notes" or "after" in ${PUBLISHED} is not what it is at the tag v${release}. A release's notes never change, and only a release writes ${PUBLISHED}: restore it`);
    }
    // What the file said of each release when this one was made, it says still. A tag from
    // before the file has nothing to compare.
    const numbered = (text) => JSON.stringify(readChangelog(text).sections.filter((section) => section.release !== null));
    const loggedThen = git(['show', `refs/tags/v${release}:${NOTES}`])?.toString('utf8');
    let loggedNow = null;
    try {
      loggedNow = read(NOTES);
    } catch {
      // Missing: said above.
    }
    if (loggedThen != null && loggedNow !== null && numbered(loggedThen) !== numbered(loggedNow)) {
      found.push(`${NOTES} does not say of the releases what it says at the tag v${release}. The notes of a release never change, and only a release gives a heading its number: restore them, and put what is new under "## ${COMING}"`);
    }
    for (const path of Object.keys(files)) {
      if (tagged[path] !== files[path]) {
        found.push(`${path} at the tag v${release} is not the file ${PUBLISHED} gives for it. A released file never changes, and only a release writes ${PUBLISHED}: restore it`);
      }
    }
  } else if (needTag) {
    found.push(`${PUBLISHED} names release ${release}, and this clone has no tag v${release} to compare it with. Run: git fetch --tags. If there is no such tag, restore ${PUBLISHED}: only a release writes it`);
  }

  sideLinksNotCompared = 0;
  for (const path of NAMING_THE_TAG) {
    const text = read(path);
    for (const [link, , ref, target] of text.matchAll(LINK)) {
      if (!isSideFile(target) && ref !== `v${release}`) found.push(`${path} links to ${link}, and the newest release is v${release}`);
    }
    const checked = [...text.matchAll(DOWNLOAD)];
    for (const [, , , file, checksum] of checked) {
      if (file === TOOL) {
        if (checksum !== sha256) found.push(`${path} checks its download of ${file} against ${checksum}, and release ${release} has ${sha256}`);
      } else if (!isSideFile(file)) {
        found.push(`${path} downloads ${file}, which is neither the tool nor a file a guide installs beside it, in a folder under adapters/`);
      }
    }
    found.push(...addressProblems(path, text));
    if (GUIDES.includes(path)) found.push(...downloadLineProblems(path, text));
    const unchecked = [...text.matchAll(FETCHES)].length - checked.length;
    if (unchecked) found.push(`${path} has ${unchecked} download(s) with no SHA-256 check on the next line`);
    const side = sideFileProblems(path, text, { needTag });
    found.push(...side.found);
    sideLinksNotCompared += side.notCompared;
  }
  found.push(...guideTopProblems(release));
  return found;
}

// Links to side files that name a commit this clone does not have, in the last check.
let sideLinksNotCompared = 0;

/** The line of history a side file's commit must be on: origin's main where this clone has it, else this branch. */
const mainline = () => (git(['rev-parse', '--quiet', '--verify', 'refs/remotes/origin/main^{commit}']) === null ? 'HEAD' : 'refs/remotes/origin/main');

/**
 * What is untrue of the side files that `text`, the page at `path`, links to, one line each, as
 * { found, notCompared }. Each link to a side file, or to a folder of them, names a commit in full,
 * on main, and the page gives the SHA-256 of every file it fetches from there: on the line after
 * the curl line that downloads it, or alone on a line as sha256sum prints it. The file at that
 * commit has that checksum. A commit this clone does not have is counted in `notCompared`, or is a
 * problem with `needTag`, since CI has the whole history.
 */
function sideFileProblems(path, text, { needTag }) {
  const found = [];
  let notCompared = 0;
  // Every SHA-256 the page gives for each file, beside its download and on a line of its own: each
  // one must be the file's.
  const given = new Map();
  const give = (file, checksum) => given.set(file, [...(given.get(file) ?? []), checksum]);
  for (const [, , , file, checksum] of text.matchAll(DOWNLOAD)) if (isSideFile(file)) give(file, checksum);
  for (const [, checksum, file] of text.matchAll(LISTED)) give(file, checksum);
  const targets = [];
  // Every file found at a commit the page names, and the paths whose commit could not be looked at.
  const fetched = new Set();
  const unlooked = [];
  for (const [, ref, raw] of text.matchAll(SIDE_LINK)) {
    const target = raw.replace(/[.,:;/]+$/, '');
    targets.push(target);
    unlooked.push(target);
    if (!COMMIT.test(ref)) {
      found.push(`${path} fetches ${target} from ${ref}. A side file is fetched from a commit that the guide names in full, 40 hexadecimal digits, never from a branch or a tag`);
      continue;
    }
    if (git(['cat-file', '-e', `${ref}^{commit}`]) === null) {
      if (needTag) found.push(`${path} fetches ${target} from commit ${ref}, which this clone does not have. Run: git fetch. If main has no such commit, name one it has`);
      else notCompared += 1;
      continue;
    }
    unlooked.pop();
    if (git(['merge-base', '--is-ancestor', ref, mainline()]) === null) {
      found.push(`${path} fetches ${target} from commit ${ref}, which is not on main. Name a commit of main: a pull request's own commits are not kept once it is merged`);
      continue;
    }
    const files = (git(['ls-tree', '-r', '--name-only', ref, '--', target])?.toString() ?? '').split('\n')
      .filter((file) => file === target || file.startsWith(`${target}/`));
    if (!files.length) found.push(`${path} fetches ${target} from commit ${ref}, which has no such file`);
    for (const file of files) {
      fetched.add(file);
      const actual = sha256Hex(git(['show', `${ref}:${file}`]));
      if (!given.has(file)) found.push(`${path} fetches ${file} from commit ${ref} and gives no SHA-256 for it. Give ${actual}, on the line after its curl line, or alone on a line as sha256sum prints it`);
      else for (const checksum of new Set(given.get(file))) if (checksum !== actual) found.push(`${path} gives ${checksum} as the SHA-256 of ${file}, and the file at commit ${ref} has ${actual}`);
    }
  }
  const under = (file, list) => list.some((target) => file === target || file.startsWith(`${target}/`));
  for (const file of given.keys()) {
    if (!under(file, targets)) found.push(`${path} gives a SHA-256 for ${file}, and no link to the commit it is fetched from`);
    else if (!fetched.has(file) && !under(file, unlooked)) found.push(`${path} gives a SHA-256 for ${file}, and the commit it names for it has no such file`);
  }
  return { found, notCompared };
}

/**
 * What is untrue of the top of the guides, one line each. Each guide says, in its first lines,
 * its own version, its status, and the release of the tool it was last tested with, which is no
 * later than `release`, the newest.
 */
function guideTopProblems(release) {
  const found = [];
  for (const path of GUIDES) {
    const top = read(path).split(/\r?\n/).slice(0, GUIDE_TOP_LINES).join('\n');
    const said = GUIDE_TOP.exec(top);
    if (!said) {
      found.push(`${path} does not say at its top, within its first ${GUIDE_TOP_LINES} lines: "**Guide version:** N. **Status:** tested (or draft). **Last tested with:** release ${release} (or no release recorded)."`);
    } else if (said[4] && compareReleases(said[4], release) > 0) {
      found.push(`${path} says it was last tested with release ${said[4]}, and the newest release is ${release}`);
    }
  }
  return found;
}

// What no note has: characters that move a cursor, break the line or do not show.
// The last of these is what a reader of the file would not see and a model would: fillers and
// variation selectors, which can carry text of their own.
const HIDDEN = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu;

/** Why `note` cannot be a note of a release, or null when it can: one line of plain text. */
function noteProblem(note) {
  if (typeof note !== 'string' || !note.trim()) return 'is empty';
  if (note !== note.trim()) return 'starts or ends with a space';
  if (note.replace(HIDDEN, '') !== note) return 'has a control character or one that does not show';
  if ([...note].length > MAX_NOTE_LENGTH) return `has ${[...note].length} characters, and a note has at most ${MAX_NOTE_LENGTH}`;
  return null;
}

/**
 * CHANGELOG.md, read: { sections, problems }. `sections` are its headings in order, each as
 * { release, notes }, where `release` is null for the coming release. `problems` says, one line
 * each, where the file leaves its form:
 *
 *   ## Coming release        first, and once
 *   - one line for each thing an owner will notice, or has to do once
 *   ## 1.2.3                 then every release that has notes, newest first
 *   - ...
 *
 * What stands before the first "## " heading is free. Under a heading there are only notes, at
 * most 20, each one line of at most 200 characters, and empty lines.
 */
export function readChangelog(text) {
  const sections = [];
  const problems = [];
  text.split(/\r?\n/).forEach((line, index) => {
    const at = `line ${index + 1}`;
    const heading = /^## (.*)$/.exec(line);
    if (heading) {
      const release = heading[1] === COMING ? null : heading[1];
      if (release !== null && !isReleaseNumber(release)) problems.push(`${at}: "${line}" is not "## ${COMING}" and not a release, like "## 1.2.3"`);
      else if (release === null && sections.length) problems.push(`${at}: "## ${COMING}" is the first heading, and there is one`);
      else if (release !== null && !sections.length) problems.push(`${at}: the first heading is "## ${COMING}", and "${line}" comes before it`);
      else if (release !== null && sections.at(-1).release !== null && compareReleases(release, sections.at(-1).release) >= 0) problems.push(`${at}: release ${release} comes after ${sections.at(-1).release}, and the releases stand newest first`);
      sections.push({ release, notes: [] });
    } else if (sections.length && line.trim()) {
      const note = /^- ([^]*)$/.exec(line);
      const wrong = note ? noteProblem(note[1]) : 'is not a note. Under a heading each note is one line that starts with "- "';
      // Said without what it may hide: a problem is read in a terminal too.
      const shown = line.replace(HIDDEN, '?');
      if (wrong) problems.push(`${at}: "${shown.length > 60 ? `${shown.slice(0, 60)}...` : shown}" ${wrong}`);
      else sections.at(-1).notes.push(note[1]);
    }
  });
  if (!sections.length) problems.push(`it has no "## ${COMING}" heading`);
  for (const { release, notes } of sections) {
    if (notes.length > MAX_NOTES) problems.push(`"## ${release ?? COMING}" has ${notes.length} notes, and a release has at most ${MAX_NOTES}`);
  }
  return { sections, problems };
}

/**
 * What is untrue of the notes, one line each: of CHANGELOG.md, and of the "notes" and "after"
 * that `published`, dist/release.json, carries for the newest release.
 */
function notesProblems(published) {
  let text;
  try {
    text = read(NOTES);
  } catch {
    return [`${NOTES} is missing. It says what each release changed: restore it`];
  }
  const { sections, problems: found } = readChangelog(text);
  if (found.length) return found.map((problem) => `${NOTES}: ${problem}`);
  const { release, notes, after } = published;
  const [newest, before] = sections.filter((section) => section.release !== null);
  if (newest?.release !== release) {
    return [`${NOTES}: the first release under "## ${COMING}" is ${newest?.release ?? 'missing'}, and the newest release is ${release}. Only a release gives a heading its number: put the notes under "## ${COMING}"`];
  }
  if (notes === undefined) {
    return compareReleases(release, LAST_WITHOUT_NOTES) > 0
      ? [`${PUBLISHED} needs "notes": what release ${release} changed, as ${NOTES} has it. Restore it: only a release writes it`]
      : [];
  }
  const wellFormed = Array.isArray(notes) && notes.length > 0 && notes.length <= MAX_NOTES && notes.every((note) => noteProblem(note) === null)
    && isReleaseNumber(after) && compareReleases(after, release) < 0;
  if (!wellFormed) {
    return [`${PUBLISHED} needs "notes", 1 to ${MAX_NOTES} lines of at most ${MAX_NOTE_LENGTH} characters, and "after", the release before ${release}. Restore it: only a release writes it`];
  }
  const untrue = [];
  if (JSON.stringify(notes) !== JSON.stringify(newest.notes)) {
    // A pull request that was open during the release, and merged its line where the list ended.
    const added = notes.every((note) => newest.notes.includes(note)) && newest.notes.length > notes.length;
    untrue.push(`"notes" in ${PUBLISHED} are not the notes that ${NOTES} has under "## ${release}". They are always the same, and the notes of a release do not change: ${added
      ? `${NOTES} has ${newest.notes.length - notes.length} more. A line added after release ${release} was made belongs under "## ${COMING}": move it there`
      : 'restore the one that was changed'}`);
  }
  if (after !== (before?.release ?? after)) {
    untrue.push(`"after" in ${PUBLISHED} is ${after}, and the release under "## ${release}" in ${NOTES} is ${before.release}. They are always the same: restore the one that was changed`);
  }
  return untrue;
}

/**
 * Why the tool's own list may not be released after `published`, the list of the newest
 * release: one line for each protocol it drops too early. A release may remove a protocol only
 * if the newest release already marks it phase-out, and did so at least 30 days before `today`.
 * This reads the published list, which is what owners were warned from, and no tag.
 *
 * A release from before lists were published has none. It speaks the first protocol, and
 * marked nothing phase-out.
 */
export function removedTooEarly(published, own, today = new Date()) {
  const found = [];
  const kept = own.map(({ protocol }) => protocol);
  for (const { protocol, mark, since } of published ?? [{ protocol: FIRST_PROTOCOL, mark: 'stable' }]) {
    if (kept.includes(protocol)) continue;
    const removes = `js/src/protocols.mjs no longer has protocol ${protocol}, which the newest release speaks`;
    const rule = `A protocol is removed only after a release has marked it phase-out, and at least ${PHASE_OUT_DAYS} days after the date of that mark`;
    const days = Math.floor((Date.parse(today.toISOString().slice(0, 10)) - Date.parse(since)) / 86_400_000);
    if (mark !== 'phase-out') found.push(`${removes} and marks ${mark}. ${rule}: mark it phase-out, with "since", and remove it in a later release`);
    else if (!(days >= PHASE_OUT_DAYS)) found.push(`${removes} and marks phase-out since ${since}, ${days} day(s) ago. ${rule}`);
  }
  return found;
}

/**
 * Why the deprecated forms that `commands` declare will not do, one line each: a "since" that is
 * not a date, or is later than `today`, a form with no "instead", and a form still declared 30
 * days or more after its "since". A form is deprecated by the pull request that marks it, which
 * gives its own date, and owners are told from then on whenever it is used.
 */
export function deprecatedTooLong(commands, today = new Date()) {
  const found = [];
  const day = today.toISOString().slice(0, 10);
  for (const command of commands) {
    for (const { form, since, instead } of deprecatedForms(command)) {
      const where = `js/src/commands.mjs marks ${form} deprecated`;
      const date = typeof since === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(since) ? Date.parse(since) : NaN;
      if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== since) {
        found.push(`${where} with "since" ${JSON.stringify(since)}, which is not a date such as ${day}. Give the date of the pull request that marks it`);
        continue;
      }
      if (typeof instead !== 'string' || !instead.trim()) found.push(`${where} and says nothing "instead". Say what the owner uses in its place`);
      const days = Math.floor((Date.parse(day) - Date.parse(since)) / 86_400_000);
      if (days < 0) found.push(`${where} since ${since}, which is later than today, ${day}. Give the date of the pull request that marks it`);
      else if (days >= DEPRECATED_DAYS) found.push(`${where} since ${since}, ${days} day(s) ago, and still declares it. A deprecated form is removed ${DEPRECATED_DAYS} days after its "since": remove it in a pull request, with a line in CHANGELOG.md`);
    }
  }
  return found;
}

/**
 * Why the dates of the tool's own phase-out marks will not do, one line each. The 30 days are a
 * promise to owners, and an owner is warned by a release, not by a line in the sources. So:
 *
 *   - a mark the newest release already published keeps the date it was published with;
 *   - with `releasing`, a mark that this release is the first to publish carries a date no
 *     earlier than `today`, the day of the release.
 *
 * A date can be later than the release that publishes it. That only makes the wait longer.
 */
export function phaseOutDates(published, own, { today = new Date(), releasing = false } = {}) {
  const found = [];
  const day = today.toISOString().slice(0, 10);
  for (const { protocol, mark, since } of own) {
    if (mark !== 'phase-out') continue;
    const before = (published ?? []).find((entry) => entry.protocol === protocol && entry.mark === 'phase-out');
    if (before && before.since !== since) {
      found.push(`js/src/protocols.mjs marks protocol ${protocol} phase-out since ${since}, and the newest release published that mark with ${before.since}. The date of a published mark does not change: put ${before.since} back`);
    } else if (!before && releasing && since < day) {
      found.push(`js/src/protocols.mjs marks protocol ${protocol} phase-out since ${since}, and this release would be the first to publish that mark, on ${day}. Owners are warned from the day of the release: set "since" to ${day}, or to a later day, and release then`);
    }
  }
  return found;
}

/** The number after `release`, with the given part raised and the parts after it at zero. */
function raised(release, part) {
  const numbers = release.split('.').map(Number);
  const index = PARTS.indexOf(part);
  return numbers.map((number, at) => (at < index ? number : at === index ? number + 1 : 0)).join('.');
}

/** A reason no release was made. */
class Stop extends Error {}

/** Runs one step of a release, with its output shown. Throws Stop when it fails. */
function step(name, command, args, cwd = here) {
  console.log(`\n== ${name}`);
  const { status, error } = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (status !== 0) throw new Stop(`Failed: ${name}${error ? ` (${error.message})` : ''}.`);
}

/**
 * Makes the next release in this clone: sets the number, rebuilds the generated files, moves
 * every pointer and checksum, runs every check, commits, and tags the commit. Nothing is
 * pushed. When any step fails, the clone is put back as it was: no commit and no tag.
 */
function release(part) {
  if (git(['symbolic-ref', '--quiet', '--short', 'HEAD'])?.toString().trim() !== 'main') {
    throw new Stop('A release is made on main, and this is not the branch main.');
  }
  if (git(['status', '--porcelain'])?.length !== 0) {
    throw new Stop('A release is made from a clean clone of main: this one has changes that are not committed, or git cannot be asked.');
  }
  // The newest release must be in order, with its tag here to compare against.
  const before = problems({ needTag: true });
  if (before.length) throw new Stop(`${before.join('\n')}\nmain does not pass the release check, so it cannot be released.`);

  const published = JSON.parse(read(PUBLISHED));
  // A phase-out mark counts from the day a release publishes it.
  const dates = phaseOutDates(published.protocols && readPublishedProtocols(published.protocols), publishedProtocols(), { releasing: true });
  if (dates.length) throw new Stop(dates.join('\n'));
  if (!toolChanged(published)) {
    throw new Stop(`Nothing to release: ${TOOL} is as it is in v${published.release}, the newest release. A release is the tool: a guide changes on main without one.`);
  }
  // A release says what it changed. The check above found the file in its form.
  const { notes } = readChangelog(read(NOTES)).sections[0];
  if (!notes.length) {
    throw new Stop(`${NOTES} has no notes under "## ${COMING}", and a release says what it changed. Add one line for each thing an owner will notice or has to do once, in a pull request, and release then.`);
  }
  const next = raised(published.release, part);
  if (!isReleaseNumber(next)) throw new Stop(`The number after ${published.release} would be ${next}, which is not a release number.`);
  if (hasTag(next) || isTaggedOnOrigin(next)) throw new Stop(`v${next} is a tag already. Run git fetch --tags and look at what it is.`);
  console.log(`Release ${next}, after ${published.release}. ${TOOL} changed since v${published.release}.`);

  const start = git(['rev-parse', 'HEAD']).toString().trim();
  const written = new Set();
  const write = (path, text) => {
    if (text === read(path)) return;
    written.add(path);
    writeFileSync(new URL(path, root), text);
    console.log(`wrote ${path}`);
  };
  let committed = false;
  let tagged = false;
  try {
    // The number, everywhere it lives.
    for (const [path, place] of Object.entries(NUMBER_IN)) write(path, read(path).replace(place, `$1${next}$3`));
    for (const path of [TOOL, 'docs/for-agents.md']) written.add(path);
    step('Rebuild the generated files', process.execPath, ['tools/bundle.mjs']);

    // The pointers, and the step of each guide that downloads the tool. A link to a side file
    // names its own commit, and its checksum is the guide's: a release changes neither.
    const tool = current()[TOOL];
    for (const path of NAMING_THE_TAG) {
      write(path, read(path)
        .replaceAll(LINK, (link, before, ref, target) => (isSideFile(target) ? link : `${before}v${next}`))
        .replaceAll(DOWNLOAD, (download, upToChecksum, ref, file) => (file === TOOL ? `${upToChecksum}${tool}` : download)));
    }
    // The notes get their number, and an empty heading waits for the release after this one.
    write(NOTES, read(NOTES).replace(new RegExp(`^## ${COMING}$`, 'm'), `## ${COMING}\n\n## ${next}`));
    written.add(PUBLISHED);
    const recorded = current();
    // The protocols this release speaks, from the tool's own list: the one dist/bwa.mjs was just built from.
    const protocols = publishedProtocols();
    writeFileSync(new URL(PUBLISHED, root), `${JSON.stringify({ release: next, sha256: recorded[TOOL], after: published.release, notes, protocols, files: recorded }, null, 2)}\n`);
    console.log(`wrote ${PUBLISHED}: release ${next}, ${RELEASE_FILES.length} file(s), ${notes.length} note(s), protocols ${protocols.map(({ protocol, mark }) => `${protocol} (${mark})`).join(', ')}`);
    // The pages of protocols are made from what was just written.
    for (const page of PAGES) written.add(page);
    step('Rebuild the pages of protocols', process.execPath, ['tools/bundle.mjs']);

    // Every check, on exactly what will be committed.
    step('Check the test vectors', process.execPath, ['tools/vectors.mjs']);
    step('Check the generated files', process.execPath, ['tools/bundle.mjs', '--check']);
    step('Check the release', process.execPath, ['tools/release.mjs', '--check']);
    step('Run the tests', process.execPath, ['--test'], join(here, 'js'));

    step('Stage what the release changed', 'git', ['add', '--', ...written]);
    committed = true; // from here on, putting the clone back means going back to the commit before
    step(`Commit release ${next}`, 'git', ['commit', '--quiet', '-m', `Release v${next}`]);
    step(`Tag v${next}`, 'git', ['tag', `v${next}`]);
    tagged = true;
    const left = problems({ needTag: true });
    if (left.length) throw new Stop(`${left.join('\n')}\nFailed: the release check on the tagged commit.`);
  } catch (failure) {
    if (tagged) git(['tag', '-d', `v${next}`]);
    // The clone was clean at the start, so this loses nothing.
    const back = committed ? git(['reset', '--hard', start]) : git(['checkout', start, '--', ...written]);
    const state = back === null
      ? `The clone could not be put back as it was: look at git status. There is no tag v${next}.`
      : `The clone is as it was: nothing is committed and there is no tag v${next}.`;
    if (failure instanceof Stop) throw new Stop(`${failure.message}\n${state}`);
    console.error(state);
    throw failure;
  }
  console.log(`\nRelease ${next} is committed and tagged v${next} in this clone, and nothing is pushed. The release workflow pushes the commit and the tag together.`);
}

// Only a run of this file acts on its arguments: a test that imports RELEASE_FILES does not.
const run = process.argv[1] === fileURLToPath(import.meta.url);
const [mode, ...rest] = run ? process.argv.slice(2) : [];
const usage = () => {
  console.error(`Usage: node tools/release.mjs --check [--need-tag]\n       node tools/release.mjs --release [${PARTS.toReversed().join(' | ')}]`);
  process.exit(2);
};

if (mode === '--check') {
  const needTag = rest[0] === '--need-tag';
  if (rest.length > (needTag ? 1 : 0)) usage();
  const found = problems({ needTag });
  for (const problem of found) console.error(problem);
  if (found.length) {
    console.log(`${found.length} problem(s) with the published release`);
    process.exit(1);
  }
  const published = JSON.parse(read(PUBLISHED));
  const speaks = published.protocols
    ? ` It speaks protocol ${published.protocols.map(({ protocol, mark }) => `${protocol} (${mark})`).join(', ')}.`
    : ' It was made before a release published its protocols: the next release writes the list.';
  const waiting = readChangelog(read(NOTES)).sections[0].notes.length;
  const says = `${published.notes ? '' : ' It was made before a release carried notes.'} ${NOTES} has ${waiting} note(s) for the coming release.`;
  const unseen = sideLinksNotCompared ? ` ${sideLinksNotCompared} link(s) to side files name a commit this clone does not have, so those files were not compared: git fetch brings it.` : '';
  console.log(`ok: the newest release is ${published.release}${hasTag(published.release) ? ', and its files at the tag have the published SHA-256' : `. Its tag is not in this clone, so the files at the tag were not compared: git fetch --tags brings it`}. ${toolChanged(published)
    ? `The tool has changed since, and will be in the next release`
    : 'The tool has not changed since'}.${speaks}${says}${unseen}`);
} else if (mode === '--release') {
  const [part = 'last'] = rest;
  if (rest.length > 1 || !PARTS.includes(part)) usage();
  try {
    release(part);
  } catch (failure) {
    if (!(failure instanceof Stop)) throw failure;
    console.error(`\n${failure.message}\nNo release was made.`);
    process.exit(1);
  }
} else if (run) {
  usage();
}
