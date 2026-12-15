// What a run of the command line printed, read the way the tests need it. Every line of a command
// other than "help" and "guide" must be one JSON object, or `read` throws: so every test that runs
// a command also checks that its output is JSON Lines. `text` is every string in those objects, in
// their order, one on each line, so that a test can look for the tool's sentences in it. The value
// of "result" is left out of it: it is a word for a program, and the tests read it from `result`.

/** The strings of a value, depth first, in the order of its keys. */
export function strings(value) {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === 'object') return Object.values(value).flatMap(strings);
  return [];
}

/** Whether a run of `argv` prints a document, not JSON. */
const isDocument = (argv = []) => argv.length === 0 || ['help', 'guide'].includes(argv[0]) || argv.some((word) => ['--help', '-h'].includes(word));

/**
 * The lines one run printed, as { objects, result, text, said, raw }. `raw` is the lines as printed. `result` is the last object, which
 * every run ends with. `said` is what the result says in sentences: its "deliveries", its "message",
 * what it "kept" and its "notices", in that order, one on each line. A line that is not one JSON
 * object fails the test that ran it.
 */
export function read(lines, argv) {
  const objects = [];
  for (const line of lines) {
    let object;
    try {
      object = JSON.parse(line);
    } catch {
      // "help" and "guide" print a document, unless they print an error.
      if (isDocument(argv)) return { objects: [], result: {}, text: lines.join('\n'), said: lines.join('\n') };
      throw new Error(`"bwa ${argv?.join(' ')}" printed a line that is not JSON: ${line}`);
    }
    if (!object || typeof object !== 'object' || Array.isArray(object)) throw new Error(`"bwa ${argv?.join(' ')}" printed a line that is not one JSON object: ${line}`);
    objects.push(object);
  }
  const result = objects.at(-1) ?? {};
  // An error reads "Error: " and its message, as the tool's errors are told apart in the tests.
  const message = result.message === undefined ? [] : [result.result === 'error' ? `Error: ${result.message}` : result.message];
  // An entry of "deliveries" is a sentence, or an object with the sentence and the reason the other side gave.
  const deliveries = (result.deliveries ?? []).flatMap(strings);
  const said = [...deliveries, ...message, ...(result.kept ?? []), ...(result.notices ?? [])].join('\n');
  // The result's own strings: its deliveries, its message, and then the rest, in the order of its keys.
  const stringsOf = (object) => {
    if (object !== result) return strings({ ...object, result: undefined });
    return [...deliveries, ...message, ...strings({ ...object, result: undefined, deliveries: undefined, message: undefined })];
  };
  const text = objects.flatMap(stringsOf);
  return { objects, result, text: text.join('\n'), said, raw: lines.join('\n') };
}


/** Of what a run gave, its exit code and its text, for a test that compares the two at once. */
export const codeAndText = ({ code, text }) => ({ code, text });

/**
 * The text of a tool result of "bwa mcp", which is what the command printed, with any line the
 * connector itself adds: each JSON line as `read` makes its text, and any other line as it is.
 */
export function toolText(text) {
  const lines = text.split('\n');
  const json = [];
  const said = [];
  const flush = () => {
    if (json.length) said.push(read(json.splice(0), ['tool']).text);
  };
  for (const line of lines) {
    if (line.startsWith('{')) {
      json.push(line);
      continue;
    }
    flush();
    said.push(line);
  }
  flush();
  return said.join('\n');
}
