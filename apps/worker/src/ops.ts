// Ops: metrics and alerts for the judge pipeline, computed from Postgres (and the relayer balance).
//
//   metrics   cases by status, oldest open case, judge runs and failures, panel spread, tokens and
//             cost per case, outbox by status, relayer balance, active alerts -> Prometheus text
//   alerts    rules evaluated every pass; each alert is a row in app.alerts keyed by what it is about
//             (e.g. case_stale:12:1). New -> notify; still there -> re-notify every ALERT_REPEAT_HOURS;
//             gone -> resolved, notify once. Conditional updates make one worker the notifier.
//
// Rules (from the design's failure table):
//   case_stale    page  a case open longer than ALERT_CASE_AGE_HOURS (default 7 days: half the 14-day budget)
//   case_failed   page  a case gave up (no quorum, panel disagreement, signer refused, verdict kept failing)
//   judging_slow  warn  a case still not ruled ALERT_JUDGING_MINUTES after its evidence window closed
//   relayer_low   page  relayer gas balance under ALERT_RELAYER_MIN_WEI
import { and, eq, gte, inArray, isNull, lt, notInArray, sql } from 'drizzle-orm';
import type { Address, PublicClient } from 'viem';
import { alerts, cases, judgeRuns, outbox, type Db } from '@repo/db';
import { log } from './log.js';

/** USD per million tokens [input, output]. Runs of unlisted models are counted but not priced. */
export const PRICES: Record<string, [number, number]> = {
  'claude-opus-5-5': [4, 20],
  'fake-judge': [0, 0],
};

export interface OpsDeps {
  db: Db;
  client: PublicClient;
  relayer?: Address;                 // gas account to watch, if this worker relays
  caseAgeHours: number;
  judgingMinutes: number;
  relayerMinWei: bigint;
  repeatHours: number;
  webhookUrl?: string;
  fetch?: typeof fetch;              // tests
}

export interface Alert { key: string; rule: string; severity: 'page' | 'warn'; message: string; details: Record<string, unknown> }

const OPEN = ['waiting_evidence', 'ready', 'judging', 'opinion_stored', 'verdict_queued', 'failed'] as const;
const days = (ms: number) => (ms / 86_400_000).toFixed(1);

export interface Metrics {
  casesByStatus: Record<string, number>;
  oldestOpenSeconds: Record<string, number>;     // by round
  judgeRuns24h: Record<string, number>;          // by status
  panelSpread7d: { cases: number; avg: number; max: number };
  cost30d: { cases: number; avgUsd: number; maxUsd: number; unpricedRuns: number };
  tokens24h: { input: number; output: number };
  outboxByStatus: Record<string, number>;
  relayerBalanceWei: bigint | null;
  activeAlerts: Record<string, number>;
}

export async function collectMetrics(d: OpsDeps): Promise<Metrics> {
  const now = Date.now();
  const count = async <T extends string>(rows: Promise<{ k: T; n: number }[]>) =>
    Object.fromEntries((await rows).map((r) => [r.k, Number(r.n)])) as Record<string, number>;

  const casesByStatus = await count(d.db.select({ k: cases.status, n: sql<number>`count(*)` }).from(cases).groupBy(cases.status));
  const oldest = await d.db.select({ round: cases.round, at: sql<Date>`min(${cases.openedAt})` }).from(cases)
    .where(inArray(cases.status, OPEN)).groupBy(cases.round);
  const oldestOpenSeconds = Object.fromEntries(oldest.map((r) => [String(r.round), Math.round((now - new Date(r.at).getTime()) / 1000)]));

  const since24h = new Date(now - 86_400_000);
  const judgeRuns24h = await count(d.db.select({ k: judgeRuns.status, n: sql<number>`count(*)` }).from(judgeRuns)
    .where(gte(judgeRuns.createdAt, since24h)).groupBy(judgeRuns.status));
  const [tok] = await d.db.select({ i: sql<number>`coalesce(sum(${judgeRuns.inputTokens}), 0)`, o: sql<number>`coalesce(sum(${judgeRuns.outputTokens}), 0)` })
    .from(judgeRuns).where(gte(judgeRuns.createdAt, since24h));

  // Spread of valid panel answers, per case attempt that had at least two.
  const spreads = await d.db.select({ s: sql<number>`max(${judgeRuns.clientPct}) - min(${judgeRuns.clientPct})` }).from(judgeRuns)
    .where(and(eq(judgeRuns.role, 'panel'), eq(judgeRuns.status, 'ok'), gte(judgeRuns.createdAt, new Date(now - 7 * 86_400_000))))
    .groupBy(judgeRuns.agreementId, judgeRuns.round, judgeRuns.attempt).having(sql`count(*) >= 2`);
  const sp = spreads.map((r) => Number(r.s));

  // Cost per case (agreement and round), over cases with runs in the last 30 days.
  const perModel = await d.db.select({
    a: judgeRuns.agreementId, r: judgeRuns.round, model: judgeRuns.model,
    i: sql<number>`coalesce(sum(${judgeRuns.inputTokens}), 0)`, o: sql<number>`coalesce(sum(${judgeRuns.outputTokens}), 0)`, n: sql<number>`count(*)`,
  }).from(judgeRuns).where(gte(judgeRuns.createdAt, new Date(now - 30 * 86_400_000))).groupBy(judgeRuns.agreementId, judgeRuns.round, judgeRuns.model);
  const perCase = new Map<string, number>();
  let unpricedRuns = 0;
  for (const r of perModel) {
    const price = PRICES[r.model];
    if (!price) { unpricedRuns += Number(r.n); continue; }
    const k = `${r.a}:${r.r}`;
    perCase.set(k, (perCase.get(k) ?? 0) + (Number(r.i) * price[0] + Number(r.o) * price[1]) / 1e6);
  }
  const costs = [...perCase.values()];

  const outboxByStatus = await count(d.db.select({ k: outbox.status, n: sql<number>`count(*)` }).from(outbox).groupBy(outbox.status));
  const activeAlerts = await count(d.db.select({ k: alerts.rule, n: sql<number>`count(*)` }).from(alerts).where(isNull(alerts.resolvedAt)).groupBy(alerts.rule));
  const relayerBalanceWei = d.relayer ? await d.client.getBalance({ address: d.relayer }) : null;

  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  return {
    casesByStatus, oldestOpenSeconds, judgeRuns24h,
    panelSpread7d: { cases: sp.length, avg: avg(sp), max: sp.length ? Math.max(...sp) : 0 },
    cost30d: { cases: costs.length, avgUsd: avg(costs), maxUsd: costs.length ? Math.max(...costs) : 0, unpricedRuns },
    tokens24h: { input: Number(tok?.i ?? 0), output: Number(tok?.o ?? 0) },
    outboxByStatus, relayerBalanceWei, activeAlerts,
  };
}

/** Prometheus text exposition format. */
export function metricsText(m: Metrics): string {
  const out: string[] = [];
  const gauge = (name: string, help: string, rows: [Record<string, string>, number | bigint][]) => {
    out.push(`# HELP ${name} ${help}`, `# TYPE ${name} gauge`);
    for (const [labels, v] of rows) {
      const l = Object.entries(labels).map(([k, x]) => `${k}="${x}"`).join(',');
      out.push(`${name}${l ? `{${l}}` : ''} ${v}`);
    }
  };
  const by = (o: Record<string, number>, label: string) => Object.entries(o).map(([k, v]) => [{ [label]: k }, v] as [Record<string, string>, number]);
  gauge('tribunal_cases', 'Cases by status', by(m.casesByStatus, 'status'));
  gauge('tribunal_case_oldest_open_seconds', 'Age of the oldest case not yet ruled or closed', by(m.oldestOpenSeconds, 'round'));
  gauge('tribunal_judge_runs_24h', 'Model calls in the last 24 hours by outcome', by(m.judgeRuns24h, 'status'));
  gauge('tribunal_judge_tokens_24h', 'Model tokens in the last 24 hours', [[{ kind: 'input' }, m.tokens24h.input], [{ kind: 'output' }, m.tokens24h.output]]);
  gauge('tribunal_panel_spread_points_7d', 'Spread (max - min clientPct) of valid panel answers per case attempt, last 7 days',
    [[{ stat: 'avg' }, m.panelSpread7d.avg], [{ stat: 'max' }, m.panelSpread7d.max], [{ stat: 'cases' }, m.panelSpread7d.cases]]);
  gauge('tribunal_case_cost_usd_30d', 'Model cost per case (agreement and round), last 30 days',
    [[{ stat: 'avg' }, m.cost30d.avgUsd], [{ stat: 'max' }, m.cost30d.maxUsd], [{ stat: 'cases' }, m.cost30d.cases], [{ stat: 'unpriced_runs' }, m.cost30d.unpricedRuns]]);
  gauge('tribunal_outbox', 'Outbox transactions by status', by(m.outboxByStatus, 'status'));
  if (m.relayerBalanceWei !== null) gauge('tribunal_relayer_balance_wei', 'Relayer gas account balance', [[{}, m.relayerBalanceWei]]);
  gauge('tribunal_alerts_active', 'Active alerts by rule', by(m.activeAlerts, 'rule'));
  return out.join('\n') + '\n';
}

/** The alerts that should be active right now. */
export async function evaluateAlerts(d: OpsDeps, now = new Date()): Promise<Alert[]> {
  const out: Alert[] = [];
  const at = (c: { agreementId: bigint; round: number }) => ({ agreementId: c.agreementId.toString(), round: c.round });

  const stale = await d.db.select().from(cases)
    .where(and(inArray(cases.status, OPEN), lt(cases.openedAt, new Date(now.getTime() - d.caseAgeHours * 3_600_000))));
  for (const c of stale) {
    const age = now.getTime() - c.openedAt.getTime();
    out.push({ key: `case_stale:${c.agreementId}:${c.round}`, rule: 'case_stale', severity: 'page',
      message: `Case ${c.agreementId} round ${c.round} has been open ${days(age)} days (status ${c.status}); the contract's 14-day deadline is in ${days(14 * 86_400_000 - age)} days`,
      details: { ...at(c), status: c.status, openedAt: c.openedAt.toISOString(), lastError: c.lastError } });
  }

  for (const c of await d.db.select().from(cases).where(eq(cases.status, 'failed'))) {
    out.push({ key: `case_failed:${c.agreementId}:${c.round}`, rule: 'case_failed', severity: 'page',
      message: `Case ${c.agreementId} round ${c.round} failed and needs an operator: ${c.lastError ?? 'no reason recorded'}`,
      details: { ...at(c), attempts: c.attempts, lastError: c.lastError } });
  }

  const slow = await d.db.select().from(cases).where(and(
    inArray(cases.status, ['ready', 'judging', 'opinion_stored', 'verdict_queued']),
    lt(cases.evidenceDeadline, new Date(now.getTime() - d.judgingMinutes * 60_000)),
  ));
  for (const c of slow) {
    const mins = Math.round((now.getTime() - c.evidenceDeadline.getTime()) / 60_000);
    out.push({ key: `judging_slow:${c.agreementId}:${c.round}`, rule: 'judging_slow', severity: 'warn',
      message: `Case ${c.agreementId} round ${c.round} is still ${c.status} ${mins} minutes after its evidence window closed`,
      details: { ...at(c), status: c.status, attempts: c.attempts, lastError: c.lastError } });
  }

  if (d.relayer) {
    const bal = await d.client.getBalance({ address: d.relayer });
    if (bal < d.relayerMinWei) {
      out.push({ key: `relayer_low:${d.relayer.toLowerCase()}`, rule: 'relayer_low', severity: 'page',
        message: `Relayer ${d.relayer} has ${bal} wei, under the ${d.relayerMinWei} wei minimum: verdicts and settlements will stop`,
        details: { address: d.relayer, balanceWei: bal.toString(), minWei: d.relayerMinWei.toString() } });
    }
  }
  return out;
}

export interface OpsResult { active: number; fired: string[]; resolved: string[] }

/** Evaluate, record, and notify. Safe to run from several workers at once. */
export async function runOps(d: OpsDeps, now = new Date()): Promise<OpsResult> {
  const current = await evaluateAlerts(d, now);
  const res: OpsResult = { active: current.length, fired: [], resolved: [] };

  for (const a of current) {
    // Insert, refresh, or reopen. A reopened alert notifies again (last_notified_at cleared).
    await d.db.insert(alerts).values({ key: a.key, rule: a.rule, severity: a.severity, message: a.message, details: a.details, firstSeenAt: now, lastSeenAt: now })
      .onConflictDoUpdate({ target: alerts.key, set: {
        rule: a.rule, severity: a.severity, message: a.message, details: a.details, lastSeenAt: now,
        firstSeenAt: sql`case when ${alerts.resolvedAt} is not null then ${now} else ${alerts.firstSeenAt} end`,
        lastNotifiedAt: sql`case when ${alerts.resolvedAt} is not null then null else ${alerts.lastNotifiedAt} end`,
        resolvedAt: null,
      } });
    // Claim the notification: only one worker gets the row back.
    const [claimed] = await d.db.update(alerts).set({ lastNotifiedAt: now, notifications: sql`${alerts.notifications} + 1` })
      .where(and(eq(alerts.key, a.key), isNull(alerts.resolvedAt),
        sql`(${alerts.lastNotifiedAt} is null or ${alerts.lastNotifiedAt} < ${new Date(now.getTime() - d.repeatHours * 3_600_000)})`))
      .returning();
    if (!claimed) continue;
    const ok = await notify(d, 'firing', { ...a, firstSeenAt: claimed.firstSeenAt, notifications: claimed.notifications });
    if (ok) res.fired.push(a.key);
    else await d.db.update(alerts).set({ lastNotifiedAt: null, notifications: sql`${alerts.notifications} - 1` }).where(eq(alerts.key, a.key));   // retry next pass
  }

  const keys = current.map((a) => a.key);
  const gone = await d.db.update(alerts).set({ resolvedAt: now })
    .where(and(isNull(alerts.resolvedAt), keys.length ? notInArray(alerts.key, keys) : sql`true`)).returning();
  for (const g of gone) {
    res.resolved.push(g.key);
    if (g.notifications > 0) await notify(d, 'resolved', { key: g.key, rule: g.rule, severity: g.severity as Alert['severity'], message: g.message, details: (g.details ?? {}) as Record<string, unknown>, firstSeenAt: g.firstSeenAt, notifications: g.notifications });
  }
  return res;
}

/** Log every alert; also POST it to ALERT_WEBHOOK_URL if set (Slack-compatible `text`). False if the webhook failed. */
async function notify(d: OpsDeps, status: 'firing' | 'resolved', a: Alert & { firstSeenAt: Date; notifications: number }): Promise<boolean> {
  const text = status === 'firing' ? `[${a.severity.toUpperCase()}] ${a.message}` : `[RESOLVED] ${a.message}`;
  const body = { text, alert: { status, key: a.key, rule: a.rule, severity: a.severity, message: a.message, details: a.details, firstSeenAt: a.firstSeenAt.toISOString() } };
  if (status === 'firing' && a.severity === 'page') log.error('ALERT', body.alert); else log.warn('ALERT', body.alert);
  if (!d.webhookUrl) return true;
  try {
    const r = await (d.fetch ?? fetch)(d.webhookUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`webhook answered ${r.status}`);
    return true;
  } catch (err) {
    log.error('alert webhook failed; will retry', { key: a.key, err: err instanceof Error ? err.message : String(err) });
    return false;
  }
}
