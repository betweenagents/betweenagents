// The layout of a home: which shape its records have. `self` carries its number as `layout`; a
// home without one was written by release 0.9.1 or earlier, and is layout 0.
//
// Support starts at release 0.8.0, and every agent in use was set up with release 0.3.0 or later,
// so a home is one that 0.3.0 wrote and later releases carried forward. Such a home can still hold
// records in the shape an old release wrote them, and the engine knows one shape only: the
// newest. So a home of a lower layout is brought up once, when it is opened, while it is locked,
// by the steps below, each of which moves it one number. A command that writes saves them with
// whatever else it writes, in the same transaction, one record after another: the records the
// steps rewrite before `self`, which carries the new number. A run that only reads brings the home
// up in a view of the records, reads through it, and saves nothing: the home keeps its old number
// until a command that writes opens it (store.mjs, `transaction`). Each step is safe to run again,
// so a command that stops half way leaves a home that still has its old number, and the next one
// brings it up again.
//
// A home of a higher layout than this tool knows was written by a newer release. It is refused,
// and nothing is written.
//
// Each step rewrites a record so that it says what the engine read it as before: it never loses
// what the owner chose, and where an old record cannot say whether the owner chose, it keeps the
// reading the engine had.

import { FIRST_PROTOCOL } from './envelope.mjs';
import { UsageError } from './agent.mjs';

/** The steps, in order: STEPS[n] moves a home from layout n to layout n + 1. */
const STEPS = [
  // 0 → 1. Release 0.3.0 and earlier recorded "receipts: false" at set-up, whoever chose, and later
  // releases read it as no choice unless "receiptsChosen" said the owner made it. So a "false"
  // without "receiptsChosen" is taken out: receipts are sent, as they were. One the owner chose stays.
  async function receipts(records, self) {
    if (self.receipts === false && !self.receiptsChosen) delete self.receipts;
  },

  // 1 → 2. Release 0.3.0 recorded no protocol on a link, a request or an invite, no list of the
  // peer's protocols on a link or a request, and no list of protocols in what it gave a peer. Later releases add them when the link carries something, so
  // a link nothing went over since is still without them. All of these were on the first protocol,
  // and are recorded so: what the engine read them as.
  async function protocols(records) {
    const told = (mine) => (mine && mine.protocols === undefined ? { ...mine, protocols: FIRST_PROTOCOL } : mine);
    for (const peer of await records.list('links')) {
      const key = `links/${peer}/link`;
      const link = await records.get(key);
      if (!link) continue;
      const protocol = link.protocol ?? FIRST_PROTOCOL;
      const mine = told(link.mine);
      const fixed = { ...link, protocol, heard: link.heard ?? protocol, protocols: link.protocols ?? [protocol], ...(mine && { mine }) };
      if (JSON.stringify(fixed) !== JSON.stringify(link)) await records.put(key, fixed);
    }
    for (const peer of await records.list('requests')) {
      const key = `requests/${peer}`;
      const request = await records.get(key);
      if (!request) continue;
      const mine = told(request.mine);
      // The link a request makes takes its list: without one, it was read as the request's protocol alone.
      const protocol = request.protocol ?? FIRST_PROTOCOL;
      const fixed = { ...request, protocol, protocols: request.protocols ?? [protocol], ...(mine && { mine }) };
      if (JSON.stringify(fixed) !== JSON.stringify(request)) await records.put(key, fixed);
    }
    for (const id of await records.list('invites')) {
      const key = `invites/${id}`;
      const invite = await records.get(key);
      if (!invite) continue;
      const mine = told(invite.mine);
      const fixed = { ...invite, protocols: invite.protocols ?? [FIRST_PROTOCOL], ...(mine && { mine }) };
      if (JSON.stringify(fixed) !== JSON.stringify(invite)) await records.put(key, fixed);
    }
  },

  // 2 → 3. Release 0.8.1 began to keep, for each peer, how much of the inbox came from it. An inbox
  // left unread by an earlier release has items no count includes, which the engine then counted
  // on the next arrival from that peer. They are counted now, once.
  async function inboxCounts(records) {
    const counts = new Map();
    for (const key of await records.list('inbox')) {
      const item = await records.get(`inbox/${key}`);
      if (!item?.peer) continue;
      const count = counts.get(item.peer) ?? { items: 0, bytes: 0 };
      count.items += 1;
      count.bytes += Buffer.byteLength(JSON.stringify(item));
      counts.set(item.peer, count);
    }
    for (const [peer, count] of counts) {
      if (!(await records.get(`inboxed/${peer}`))) await records.put(`inboxed/${peer}`, count);
    }
  },

  // 3 → 4. Release 0.8.0 began to record on a link `first`, the time before which nothing the peer
  // wrote is taken on it, and a link made again in place of one keeps the `first` of the one it
  // replaces. A link made by an earlier release, or made again in place of such a link, has none,
  // and took a message of any time. It is given the empty string, which every time comes after:
  // it takes a message of any time still.
  async function firstTimes(records) {
    for (const peer of await records.list('links')) {
      const key = `links/${peer}/link`;
      const link = await records.get(key);
      if (link && link.first === undefined) await records.put(key, { ...link, first: '' });
    }
  },
];

/** The layout this tool writes and reads. */
export const LAYOUT = STEPS.length;

/** The layout of `self`: the number it carries, or 0 for a home of release 0.9.1 or earlier. */
export const layoutOf = (self) => (Number.isInteger(self?.layout) && self.layout >= 0 ? self.layout : 0);

/** The words that refuse a home a newer release wrote. */
export const newerLayout = (home, layout) =>
  `The agent in ${home} was written by a newer release of bwa (home layout ${layout}; this tool knows up to ${LAYOUT}). Nothing was changed. Opening it takes a release that knows home layout ${layout}: "bwa update" installs the newest, when the owner asks for it.`;

/**
 * Brings the home in `records` up to LAYOUT, while it is locked: each step that it is short of,
 * in order, and then the new number in `self`. A home of a higher layout is refused, and nothing
 * is written. `home` names it in the refusal.
 */
export async function bringUp(records, home) {
  const self = await records.get('self');
  if (!self) return;
  const layout = layoutOf(self);
  if (layout > LAYOUT) throw new UsageError(newerLayout(home, layout));
  if (layout === LAYOUT) return;
  for (const step of STEPS.slice(layout)) await step(records, self);
  await records.put('self', { ...self, layout: LAYOUT });
}
