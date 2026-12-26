#!/usr/bin/env node
/**
 * Lists available OpenCode Go models with free/billed status.
 *
 * Usage:
 *   OPENCODE_API_KEY=oc_sk_... npx tsx scripts/check-opencode-models.ts
 */

import { OpenCodeGoClient } from '@nemesis-oss/ollama-sdk';

const apiKey = process.env.OPENCODE_API_KEY;
if (!apiKey) {
  console.error('OPENCODE_API_KEY is required');
  process.exit(1);
}

async function main() {
  const client = new OpenCodeGoClient({ apiKey, userAgent: 'crypto-trading-agent/1.0.0' });
  const models = await client.listModels();

  const free = models.data.filter((m: any) => m.go?.monthly_usage === null) as any[];
  const billed = models.data.filter((m: any) => m.go?.monthly_usage !== null) as any[];

  console.log('=== FREE MODELS (training=true, zdr=false — do not send secrets) ===');
  for (const m of free) {
    console.log(`  ${m.id} — ${m.name} (ctx: ${m.limit?.context ?? '?'})`);
  }

  console.log(`\n=== BILLED MODELS (${billed.length} available) ===`);
  for (const m of billed) {
    const go = m.go?.monthly_usage?.go ?? '?';
    const zdr = m.go?.zdr ? 'zdr' : 'no-zdr';
    const training = m.go?.training ? 'trains' : 'no-train';
    console.log(`  ${m.id} — ${m.name} (ctx: ${m.limit?.context ?? '?'}, go: $${go}/mo, ${zdr}, ${training})`);
  }

  // Usage windows
  try {
    const usage = await client.usage();
    console.log('\n=== USAGE WINDOWS ===');
    for (const [window, state] of Object.entries(usage.usage)) {
      console.log(`  ${window}: ${state.percent}% used (${state.status}), resets ${state.resetsAt}`);
    }
  } catch (e) {
    console.log('\n  (usage check failed: ' + (e as Error).message + ')');
  }
}

main().catch((e) => {
  console.error('Failed:', e.message);
  process.exit(1);
});
