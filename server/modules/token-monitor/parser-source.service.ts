import { createHash } from 'node:crypto';

/** Used by the release check and the parser build script; the upstream file that defines both parsers the adapter calls. */
export const PARSER_FILE = 'src/shared/sessionDetail.js';
const PARSER_ENTRIES = ['parseCodexTranscript', 'parseClaudeTranscript'];

type Statement = { name: string; code: string };

/** Splits a CommonJS file into its unindented declarations. Comments and blank lines cannot change behavior, so they are dropped. */
function topLevelStatements(source: string): Statement[] {
  const statements: Statement[] = [];
  for (const line of source.split(/\r?\n/)) {
    if (!line.trim() || /^\s*\/\//.test(line)) continue;
    const start = /^(?:(?:async\s+)?function\s*\*?|const|let|var|class)\s*(\w*)/.exec(line);
    if (start || /^module\./.test(line) || !statements.length) statements.push({ name: start?.[1] ?? '', code: line });
    else statements[statements.length - 1].code += '\n' + line;
  }
  return statements;
}

/**
 * Used by the release check to compare a release with the pinned parser, and by the
 * parser build script to record that pin. Maps every top-level declaration the two
 * parsers reach to a hash of its code. A parser that no longer exists is left out.
 */
export function usedParserCode(source: string): Record<string, string> {
  const statements = topLevelStatements(source);
  const byName = new Map(statements.filter(item => item.name).map(item => [item.name, item]));
  // Destructured imports declare several names at once, so any name inside the braces leads to them.
  for (const item of statements) {
    const names = item.name ? null : /^(?:const|let|var)\s*\{([^}]*)\}/.exec(item.code);
    for (const name of names?.[1].match(/\w+/g) ?? []) if (!byName.has(name)) byName.set(name, { name, code: item.code });
  }
  const used = new Map<string, string>();
  const queue = [...PARSER_ENTRIES];
  for (let name = queue.pop(); name; name = queue.pop()) {
    const item = byName.get(name);
    if (!item || used.has(name)) continue;
    used.set(name, createHash('sha256').update(item.code).digest('hex'));
    queue.push(...(item.code.match(/\w+/g) ?? []).filter(word => byName.has(word)));
  }
  return Object.fromEntries([...used].sort(([a], [b]) => a.localeCompare(b)));
}
