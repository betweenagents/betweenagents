#!/usr/bin/env node
// Builds the files that are generated from js/src:
//
//   dist/bwa.mjs          the whole tool as one file, for agents that fetch a single file
//   docs/for-agents.md    the guide that "bwa guide" prints
//   site/protocols.html   the website's page of protocols: the tool's list in js/src/protocols.mjs
//                         beside the one the newest release published in dist/release.json
//   site/protocol/latest/index.html
//                         a link to the newest protocol that does not age: the highest protocol
//                         the newest release in dist/release.json marks stable, at its tag
//
//   node tools/bundle.mjs           write them
//   node tools/bundle.mjs --check   fail if they are out of date
//
// The sources use only named exports and imports, which is what makes this simple.

import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { GUIDE } from '../js/src/guide.mjs';
import { publishedProtocols } from '../js/src/protocols.mjs';
import { latestProtocolPage, protocolsPage } from './site.mjs';

const root = new URL('..', import.meta.url);
const read = (path) => readFileSync(new URL(path, root), 'utf8');

// In dependency order: each module comes after the ones it imports.
// The files of the protocols are not named here: js/src/protocols.mjs is the one list of them.
const PROTOCOL_FILES = [...read('js/src/protocols.mjs').matchAll(/^import .* from '\.\/(protocol-[^']+)\.mjs';$/gm)].map(([, name]) => name);
const MODULES = ['envelope', 'auth', ...PROTOCOL_FILES, 'protocols', 'storage', 'agent-records', 'agent-rules', 'agent-self', 'agent-notices', 'agent-protocols', 'agent-links', 'agent-linking', 'agent-messages', 'agent-outbox', 'agent-receive', 'agent', 'layout', 'store', 'http', 'guide', 'update', 'commands', 'mcp-tools', 'mcp', 'messages', 'transaction', 'delivery', 'ingest', 'stats', 'mcp-host', 'serve', 'updating', 'link-commands', 'message-commands', 'cli'];
const IMPORT = /^import\s+([\s\S]*?)\s+from\s+'([^']+)';\n/gm;
// A module that passes on names another one exports: in one file they are declared already.
const REEXPORT = /^export\s+\{[^}]*\}\s+from\s+'\.\/[^']+';\n/gm;
const DECLARATION = /^(?:export\s+)?(?:async\s+)?(?:const|let|class|function)\s+([A-Za-z_$][\w$]*)/gm;

function bundle() {
  const builtins = new Map(); // 'node:fs' -> { default: 'fs', named: Set }
  const declared = new Map(); // name -> module that declares it
  const bodies = MODULES.map((name) => {
    const source = read(`js/src/${name}.mjs`);
    for (const [, declaration] of source.matchAll(DECLARATION)) {
      if (declared.has(declaration)) throw new Error(`"${declaration}" is declared in both ${declared.get(declaration)} and ${name}`);
      declared.set(declaration, name);
    }
    const body = source.replace(REEXPORT, '').replace(IMPORT, (statement, clause, from) => {
      if (!from.startsWith('node:')) return '';
      const entry = builtins.get(from) ?? builtins.set(from, { named: new Set() }).get(from);
      const [, defaultName, named] = /^([\w$]+)?,?\s*(?:\{([\s\S]*)\})?$/.exec(clause);
      if (defaultName) entry.default = defaultName;
      for (const item of named?.split(',') ?? []) if (item.trim()) entry.named.add(item.trim());
      return '';
    });
    return `// --- ${name} ${'-'.repeat(70 - name.length)}\n\n${body.replace(/^export\s+/gm, '').trim()}\n`;
  });

  const imports = [...builtins].sort().map(([from, { default: defaultName, named }]) => {
    const parts = [defaultName, named.size && `{ ${[...named].sort().join(', ')} }`].filter(Boolean);
    return `import ${parts.join(', ')} from '${from}';`;
  });
  const { version: release } = JSON.parse(read('js/package.json'));
  return [
    '#!/usr/bin/env node',
    `// betweenagents release ${release}: the whole command-line tool in one file. Needs Node 20 or later, nothing else.`,
    '// Generated from js/src by tools/bundle.mjs. Edit the sources, not this file.',
    '// https://github.com/betweenagents/betweenagents',
    '',
    ...imports,
    '',
    ...bodies,
    'process.exitCode = await main(process.argv.slice(2));',
    '',
  ].join('\n');
}

const published = JSON.parse(read('dist/release.json'));
const page = protocolsPage({
  published,
  own: publishedProtocols(),
  hasSpec: (protocol) => existsSync(new URL(`spec/protocol-${protocol}.md`, root)),
});
const outputs = { 'dist/bwa.mjs': bundle(), 'docs/for-agents.md': GUIDE, 'site/protocols.html': page, 'site/protocol/latest/index.html': latestProtocolPage({ published }) };

if (process.argv.includes('--check')) {
  const stale = Object.entries(outputs).filter(([path, content]) => {
    try { return read(path) !== content; } catch { return true; }
  });
  for (const [path] of stale) console.error(`${path} is out of date. Run: node tools/bundle.mjs`);
  console.log(stale.length ? `${stale.length} generated file(s) out of date` : 'ok: generated files are up to date');
  process.exit(stale.length ? 1 : 0);
}

for (const path of Object.keys(outputs)) mkdirSync(new URL('.', new URL(path, root)), { recursive: true });
for (const [path, content] of Object.entries(outputs)) {
  writeFileSync(new URL(path, root), content, path.startsWith('dist/') ? { mode: 0o755 } : undefined);
  console.log(`wrote ${path}`);
}
