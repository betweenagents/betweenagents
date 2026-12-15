// The figures of "bwa stats", from the lines of the log.

import { called } from './agent.mjs';

/** "1 message", "2 messages", "no message". */
const counted = (count, word) => (count ? `${count} ${word}${count === 1 ? '' : 's'}` : `no ${word}`);

/**
 * The figures of "stats" for one peer, from the lines of the log: what was sent to it and what
 * came from it, and of the sends their basis and, where the log shows it, their subject. A send
 * has a line for each try, with its result, and counts once, at the try that delivered it: one
 * only tried, refused by the other side, dropped by the owner or taken out of the outbox without
 * being delivered (its line says "ended") was not sent. Every release wrote the result on that
 * line. Of a sealed envelope the log holds the box, and beside it, from this
 * release on, the subject of a message, or null for none: a line written before has no `subject`,
 * and its subject is not known. Subjects count together only when they are exactly the same.
 * Nothing of a text or a file is kept.
 *
 * The log is read one line at a time, so `tally` is made for the peers asked about, `count` takes
 * each line, and `figuresOf` gives one peer's figures from its tally at the end.
 */
const FIGURED = ['message', 'file'];
export const tally = () => ({ sent: new Map(), received: { message: { count: 0 }, file: { count: 0 } } });

export function count(tallies, entry) {
  const { direction, envelope } = entry;
  if (direction === 'sent' && entry.result === 'ok') {
    const counted = tallies.get(envelope.to);
    const kind = entry.type ?? envelope.type;
    if (!counted || !FIGURED.includes(kind) || counted.sent.has(envelope.id)) return;
    // Shown: the envelope says what it is, or the line beside the sealed box says its subject.
    const shown = envelope.type === kind || entry.subject !== undefined;
    const subject = envelope.type === kind ? envelope.subject : entry.subject;
    counted.sent.set(envelope.id, { kind, at: entry.at, basis: entry.basis, shown, subject: typeof subject === 'string' && subject.trim() ? subject : undefined });
  } else if (direction === 'received' && entry.result === 'ok' && FIGURED.includes(entry.event)) {
    const counted = tallies.get(entry.peer ?? envelope.from);
    if (!counted) return;
    counted.received[entry.event].count += 1;
    counted.received[entry.event].last = entry.at;
  }
}

export function figuresOf({ sent, received }) {
  const sends = [...sent.values()];
  const ofKind = (kind) => {
    const these = sends.filter((send) => send.kind === kind);
    return { count: these.length, last: these.at(-1)?.at };
  };
  const approved = sends.filter(({ basis }) => basis === 'approved');
  const subjects = new Map();
  for (const { subject } of approved) if (subject) subjects.set(subject, (subjects.get(subject) ?? 0) + 1);
  const approvedMessages = approved.filter(({ kind }) => kind === 'message');
  return {
    sent: { message: ofKind('message'), file: ofKind('file') },
    received,
    approved: approved.length,
    freely: sends.filter(({ basis }) => basis === 'freely').length,
    unstated: sends.filter(({ basis }) => basis !== 'approved' && basis !== 'freely').length,
    subjects: [...subjects].sort(([a, one], [b, other]) => other - one || a.localeCompare(b)),
    unsubjected: approvedMessages.filter(({ shown, subject }) => shown && !subject).length,
    sealed: approvedMessages.filter(({ shown }) => !shown).length,
  };
}

/**
 * A subject as "stats" prints it: exactly as it was sent, written as a JSON string, so that a
 * quotation mark in it is escaped and cannot end it, and an agent can match it letter for letter.
 * Characters that would change how the line looks are escaped too.
 */
const exactly = (subject) => JSON.stringify(subject).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) => Array.from({ length: char.length }, (_, i) => `\\u${char.charCodeAt(i).toString(16).padStart(4, '0')}`).join(''));

/** How many subjects "stats" prints for one link, the most frequent first. */
const STATS_SUBJECTS = 20;

/** The lines of "stats" for one link. */
export function statsLines(link, figures) {
  const both = ({ message, file }) => [message, file].map(({ count, last }, index) => {
    const word = index ? 'file' : 'message';
    return count ? `${counted(count, word)}, the last at ${last}` : counted(0, word);
  }).join('; ');
  const { sent, received, approved, freely, unstated, subjects, unsubjected, sealed } = figures;
  const lines = [`${called(link.label)}  ${link.state}`, `  Sent: ${both(sent)}.`];
  const total = sent.message.count + sent.file.count;
  if (total) {
    const bases = [`${approved} approved by the owner (--approved)`, `${freely} under a "do freely" rule (--freely)`];
    if (unstated) bases.push(`${unstated} with no basis in the log, from a release before every send stated one`);
    lines.push(`  Of these ${total}: ${bases.join(', ')}.`);
  }
  lines.push(`  Received: ${both(received)}.`);
  if (subjects.length) {
    lines.push('  Subjects of the messages sent with --approved, with how many had each:');
    for (const [subject, count] of subjects.slice(0, STATS_SUBJECTS)) lines.push(`    ${count}  ${exactly(subject)}`);
    if (subjects.length > STATS_SUBJECTS) lines.push(`    and ${subjects.length - STATS_SUBJECTS} other subjects, each less frequent`);
  }
  const unknown = [];
  if (unsubjected) unknown.push(`${unsubjected} had no subject`);
  if (sealed) unknown.push(`${sealed} ${sealed === 1 ? 'was' : 'were'} encrypted and sent before the log kept the subject of an encrypted message, so it does not show ${sealed === 1 ? 'its subject' : 'theirs'}`);
  if (unknown.length) lines.push(`  Of the messages sent with --approved, ${unknown.join(', and ')}.`);
  return lines;
}
