// Rebuilds Token Monitor's pinned upstream parser and its provenance from a clean upstream checkout.
// Usage: npx tsx --tsconfig server/tsconfig.json scripts/token-monitor-parser.ts <token-monitor checkout>
import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { build } from 'esbuild';
import { PARSER_FILE, usedParserCode } from '@/modules/token-monitor/parser-source.service.js';

const upstream = path.resolve(process.argv[2] ?? '');
const vendor = path.resolve('plugins/token-monitor/vendor');
const git = (...args: string[]) => execFileSync('git', ['-C', upstream, ...args], { encoding: 'utf8' }).trim();
if (!process.argv[2] || git('status', '--porcelain')) {
  console.error('usage: token-monitor-parser.ts <clean token-monitor checkout>');
  process.exit(2);
}
const source = readFileSync(path.join(upstream, PARSER_FILE), 'utf8');
const usedCode = usedParserCode(source);
for (const entry of ['parseCodexTranscript', 'parseClaudeTranscript']) if (!usedCode[entry]) throw new Error(`${entry} is missing upstream`);
const { metafile } = await build({
  absWorkingDir: upstream, entryPoints: [PARSER_FILE], outfile: path.join(vendor, 'session-detail.cjs'),
  bundle: true, platform: 'node', format: 'cjs', packages: 'external', minify: true, metafile: true,
});
const file = path.join(vendor, 'provenance.json');
const provenance = {
  ...JSON.parse(readFileSync(file, 'utf8')),
  version: JSON.parse(readFileSync(path.join(upstream, 'package.json'), 'utf8')).version,
  commit: git('rev-parse', 'HEAD'),
  usedCode,
  inputs: Object.keys(metafile.inputs).sort(),
};
writeFileSync(file, JSON.stringify(provenance, null, 2) + '\n');
console.log(`${provenance.version} ${provenance.commit}: ${Object.keys(usedCode).length} used declarations, ${provenance.inputs.length} bundled files`);
