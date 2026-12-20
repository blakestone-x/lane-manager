/** A bounded, lane-local view of the SDK subscription event, not an account gauge. */
const scopes = new Map([
  ['five_hour', '5-hour'],
  ['seven_day', '7-day'],
  ['seven_day_opus', '7-day Opus'],
  ['seven_day_sonnet', '7-day Sonnet'],
  ['seven_day_overage_included', '7-day incl. overage'],
  ['overage', 'overage'],
]);

export interface LaneLimitSignal {
  status: 'allowed' | 'allowed_warning' | 'rejected';
  bucket: string | null;
  resetMs: number | null;
  utilization: number | null;
}

export type LaneLimitNotice = LaneLimitSignal & { status: 'allowed_warning' | 'rejected' };

export function readRateLimit(value: unknown): LaneLimitSignal | null {
  if (!value || typeof value !== 'object') return null;
  const { status, rateLimitType, resetsAt, utilization } = value as Record<string, unknown>;
  if (status !== 'allowed' && status !== 'allowed_warning' && status !== 'rejected') return null;
  return {
    status,
    bucket: typeof rateLimitType === 'string' ? scopes.get(rateLimitType) ?? null : null,
    // The upstream subscription event uses epoch seconds. Reject durations,
    // milliseconds, and implausible values instead of guessing their units.
    resetMs: typeof resetsAt === 'number' && Number.isSafeInteger(resetsAt)
      && resetsAt >= 1_000_000_000 && resetsAt <= 253_402_300_799 ? resetsAt * 1000 : null,
    utilization: typeof utilization === 'number' && Number.isFinite(utilization)
      && utilization >= 0 && utilization <= 1 ? utilization : null,
  };
}

export const limitExpired = (notice: LaneLimitNotice, now: number) =>
  notice.resetMs !== null && now >= notice.resetMs;

export function summarizeLimits(notices: readonly LaneLimitNotice[], now: number, queued: number): string | null {
  const notice = [...notices].reverse().sort((a, b) =>
    Number(limitExpired(a, now)) - Number(limitExpired(b, now))
      || Number(b.status === 'rejected') - Number(a.status === 'rejected'))[0];
  if (!notice) return null;
  const status = notice.status === 'rejected' ? 'rejected' : 'warning';
  const stale = limitExpired(notice, now);
  const detail = stale ? 'reset elapsed; readiness unknown'
    : notice.resetMs === null ? 'reset unknown' : 'reset ' + new Date(notice.resetMs).toISOString();
  const usage = notice.utilization === null ? 'usage unknown' : Math.round(notice.utilization * 100) + '% used';
  return `Lane limit ${stale ? 'stale ' : ''}${status} (${notice.bucket ?? 'scope unknown'}): `
    + `${queued} queued; ${detail}; ${usage}`
    + (notices.length > 1 ? `; ${notices.length - 1} other bucket notice(s)` : '');
}
