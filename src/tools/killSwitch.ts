// Emergency stop. It works at once: every agent action reads the switches first.
//   npm run kill-switch -- status
//   npm run kill-switch -- on  global "why"
//   npm run kill-switch -- on  store <Salla merchant id> "why"
//   npm run kill-switch -- on  agent <agent id> "why"
//   npm run kill-switch -- off global | store <merchant id> | agent <agent id>
import 'dotenv/config';
import os from 'node:os';
import pg from 'pg';
import { HUMAN_HANDOFF_AGENT_ID } from '../agents/handoff.js';
import { CART_AGENT_ID } from '../agents/manifests.js';
import { THANK_YOU_AGENT_ID } from '../agents/templates.js';
import { codManifest } from '../cod/manifest.js';
import { PgRepo } from '../db/pgRepo.js';

const USAGE = 'Use: status | on|off global|store <merchant id>|agent <agent id> ["reason"]';
const AGENT_IDS = [codManifest.id, THANK_YOU_AGENT_ID, HUMAN_HANDOFF_AGENT_ID, CART_AGENT_ID];

async function main(repo: PgRepo, [command, scope, ...rest]: string[]): Promise<void> {
  if (command === 'on' || command === 'off') {
    if (scope !== 'global' && scope !== 'store' && scope !== 'agent') throw new Error(USAGE);
    let target: string | null = null;
    if (scope !== 'global') {
      const given = rest.shift();
      if (!given) throw new Error(USAGE);
      if (scope === 'agent') {
        if (!AGENT_IDS.includes(given)) throw new Error(`Unknown agent. Known: ${AGENT_IDS.join(', ')}`);
        target = given;
      } else {
        const store = await repo.getStoreByMerchant(given);
        if (!store) throw new Error('No store with this Salla merchant id.');
        target = String(store.id);
      }
    }
    await repo.setKillSwitch(scope, target, command === 'on', `cli:${os.userInfo().username}`, rest.join(' ') || null);
  } else if (command !== 'status') {
    throw new Error(USAGE);
  }
  const on = await repo.listKillSwitches();
  console.log(on.length === 0 ? 'All kill switches are OFF.' : 'ON:');
  for (const item of on) {
    console.log(`  ${item.scope} ${item.targetId ?? ''} by ${item.setBy}: ${item.reason ?? 'no reason given'}`);
  }
}

if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is not set.');
const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
try {
  await main(new PgRepo(pool), process.argv.slice(2));
} catch (err: unknown) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await pool.end();
}
