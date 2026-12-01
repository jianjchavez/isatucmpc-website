// Reference codes WB-YYYY-NNN: Asia/Manila year (UTC+8, no DST), issued in order, never reused.
const MANILA_OFFSET_MS = 8 * 3600_000;

export const manilaYear = (d: Date): number => new Date(d.getTime() + MANILA_OFFSET_MS).getUTCFullYear();

/** YYYY-MM-DD of an ISO instant in Asia/Manila. */
export const manilaDate = (iso: string): string => new Date(new Date(iso).getTime() + MANILA_OFFSET_MS).toISOString().slice(0, 10);

/** Atomically takes the next number for the Manila year of `now`. A failed insert later leaves a gap, never a reuse. */
export async function nextCode(db: D1Database, now: Date): Promise<string> {
  const year = manilaYear(now);
  const row = await db.prepare(
    'INSERT INTO tip_counters (year, last_no) VALUES (?, 1) ON CONFLICT(year) DO UPDATE SET last_no = last_no + 1 RETURNING last_no',
  ).bind(year).first<{ last_no: number }>();
  return `WB-${year}-${String(row!.last_no).padStart(3, '0')}`;
}
