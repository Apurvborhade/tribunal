// Operator commands. Needs only DATABASE_URL.
//
//   pnpm --filter worker ops status                    open cases, failed cases with reasons, active alerts, outbox
//   pnpm --filter worker ops retry <agreement> <round> [--by <name>]
//                                                      a failed case goes back to ready with its attempts reset;
//                                                      the judge takes it on its next poll. Logged in audit_log.
//
// Retry is for failures fixed outside the case (a model outage, a bug fixed and deployed, a panel
// disagreement someone has looked at). It does not change the case's inputs: the same evidence is judged again.
import { and, asc, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { ulid } from 'ulid';
import { alerts, auditLog, cases, createDb, outbox, transitionCase } from '@repo/db';

const [cmd, ...args] = process.argv.slice(2);
const { db, pool } = createDb(process.env.DATABASE_URL!);
const fail = (msg: string) => { console.error(msg); process.exitCode = 1; };

try {
  if (cmd === 'status') {
    const byStatus = await db.select({ status: cases.status, n: sql<number>`count(*)` }).from(cases).groupBy(cases.status);
    console.log('cases:', Object.fromEntries(byStatus.map((r) => [r.status, Number(r.n)])));
    const open = await db.select().from(cases)
      .where(inArray(cases.status, ['waiting_evidence', 'ready', 'judging', 'opinion_stored', 'verdict_queued', 'failed'])).orderBy(asc(cases.openedAt));
    for (const c of open) {
      const age = ((Date.now() - c.openedAt.getTime()) / 86_400_000).toFixed(1);
      console.log(`  ${c.agreementId}/${c.round}  ${c.status.padEnd(16)} open ${age}d  attempts ${c.attempts}${c.lastError ? `  last error: ${c.lastError}` : ''}`);
    }
    const active = await db.select().from(alerts).where(isNull(alerts.resolvedAt)).orderBy(desc(alerts.firstSeenAt));
    console.log(`alerts active: ${active.length}`);
    for (const a of active) console.log(`  [${a.severity}] ${a.key}  since ${a.firstSeenAt.toISOString()}  ${a.message}`);
    const ob = await db.select({ status: outbox.status, n: sql<number>`count(*)` }).from(outbox).groupBy(outbox.status);
    console.log('outbox:', Object.fromEntries(ob.map((r) => [r.status, Number(r.n)])));
  } else if (cmd === 'retry') {
    const [idArg, roundArg] = args;
    const by = args.includes('--by') ? args[args.indexOf('--by') + 1] : process.env.USER ?? 'unknown';
    if (!idArg || !/^\d+$/.test(idArg) || (roundArg !== '1' && roundArg !== '2')) {
      fail('usage: ops retry <agreementId> <1|2> [--by <name>]');
    } else {
      const id = BigInt(idArg);
      const round = Number(roundArg);
      const [before] = await db.select().from(cases).where(and(eq(cases.agreementId, id), eq(cases.round, round)));
      const row = await db.transaction(async (tx) => {
        const r = await transitionCase(tx, id, round, 'failed', 'ready', { attempts: 0, lastError: null, leaseOwner: null, leaseUntil: null });
        if (r) {
          await tx.insert(auditLog).values({ id: ulid(), actor: `operator:${by}`, action: 'case.retry', agreementId: id,
            details: { round, previousError: before?.lastError ?? null, previousAttempts: before?.attempts ?? null } });
        }
        return r;
      });
      if (row) console.log(`case ${id}/${round}: failed -> ready (attempts reset). The judge will pick it up on its next poll.`);
      else fail(`case ${id}/${round} is ${before ? before.status : 'not found'}; only a failed case can be retried`);
    }
  } else {
    fail('usage: ops status | ops retry <agreementId> <1|2> [--by <name>]');
  }
} finally {
  await pool.end();
}
