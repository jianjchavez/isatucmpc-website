// Quarterly figures (spec 4.3.7): counts and averages only, for the Board and the General Assembly.
// No codes, ids, names or content ever leave this handler. Never log a body, a header or the client address here.
import type { MC } from './auth';
import { flags, manilaDay, retention, type FlagRow } from './cases';

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Start of a Manila calendar date as epoch ms, or NaN for an invalid date. */
function manilaStart(s: string | undefined): number {
  if (!s || !DATE.test(s)) return NaN;
  const ms = Date.parse(`${s}T00:00:00+08:00`);
  return Number.isNaN(ms) || new Date(ms + 8 * 3600_000).toISOString().slice(0, 10) !== s ? NaN : ms;
}

const tally = (rows: { [k: string]: unknown }[], key: string) => {
  const out: Record<string, number> = {};
  for (const r of rows) { const k = String(r[key] ?? 'unspecified'); out[k] = (out[k] ?? 0) + 1; }
  return out;
};
/** Mean whole Manila calendar days between two instants, one decimal; null when there is nothing to average. */
const meanDays = (pairs: [string, string | null][]) => {
  const d = pairs.filter((p): p is [string, string] => !!p[1]).map(([a, b]) => manilaDay(Date.parse(b)) - manilaDay(Date.parse(a)));
  return d.length ? Math.round((d.reduce((s, x) => s + x, 0) / d.length) * 10) / 10 : null;
};

/** GET /stats?from&to (Manila dates, inclusive): any active member, Ethics or Audit. Cases received in the range. */
export async function getStats(c: MC) {
  const from = c.req.query('from');
  const to = c.req.query('to');
  const start = manilaStart(from);
  const end = manilaStart(to);
  if (Number.isNaN(start) || Number.isNaN(end) || start > end) return c.json({ error: 'invalid-range' }, 400);
  const { results } = await c.env.TIP_DB!.prepare(`SELECT channel, category, status, received_at, acknowledged_at, assessed_at,
      opened_investigation_at, reported_to_board_at, feedback_at, closed_at, disposed_at
    FROM tip_cases WHERE received_at >= ? AND received_at < ?`)
    .bind(new Date(start).toISOString(), new Date(end + 86_400_000).toISOString())
    .all<FlagRow & { channel: string; category: string | null; status: string }>();
  const now = new Date();
  const years = retention(c);
  const all = results.map(r => flags(r, now, years));
  const overdue = (f: string) => all.filter(x => x.includes(f as never)).length;
  c.header('Cache-Control', 'no-store');
  return c.json({
    from, to, total: results.length,
    byCategory: tally(results, 'category'),
    byChannel: tally(results, 'channel'),
    byStatus: tally(results, 'status'),
    meanDaysToAcknowledge: meanDays(results.map(r => [r.received_at, r.acknowledged_at])),
    meanDaysToClose: meanDays(results.map(r => [r.received_at, r.closed_at])),
    overdue: {
      acknowledge: overdue('ack-overdue'), assess: overdue('assess-overdue'),
      investigate: overdue('investigate-overdue'), feedback: overdue('feedback-overdue'),
    },
  });
}
