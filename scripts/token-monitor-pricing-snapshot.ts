// Regenerates Token Monitor's offline price snapshot from a downloaded LiteLLM catalog.
// Usage: npx tsx --tsconfig server/tsconfig.json scripts/token-monitor-pricing-snapshot.ts <model_prices_and_context_window.json> <litellm-commit>
import { readFileSync, writeFileSync } from 'node:fs';
import { filterLiteLlmCatalog, PRICING_SOURCE_URL } from '@/modules/token-monitor/pricing.service.js';

const [catalogPath, commit] = process.argv.slice(2);
if (!catalogPath || !/^[0-9a-f]{40}$/.test(commit ?? '')) {
  console.error('usage: token-monitor-pricing-snapshot.ts <catalog.json> <40-char litellm commit>');
  process.exit(2);
}
const entries = filterLiteLlmCatalog(JSON.parse(readFileSync(catalogPath, 'utf8')));
const sorted = Object.fromEntries(Object.keys(entries).sort().map(key => [key, entries[key]]));
writeFileSync(
  'plugins/token-monitor/vendor/pricing-snapshot.json',
  JSON.stringify({ fetchedAt: Date.now(), source: PRICING_SOURCE_URL, commit, license: 'MIT (BerriAI/litellm)', entries: sorted }) + '\n',
);
console.log(`${Object.keys(sorted).length} first-party price entries written`);
