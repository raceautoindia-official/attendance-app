import { formatInTimeZone } from 'date-fns-tz';
import { query, queryOne } from '@/lib/db';
import { TIMEZONE } from '@/lib/constants';
import { expectedButMissing } from '@/lib/markAbsent';
import { sendMorningRollCall } from '@/lib/mailer';

// ---------------------------------------------------------------------------
// THE MORNING ROLL CALL
//
// One email to the admins each morning: how many people have clocked in, how
// many have not, and the names of the ones who have not.
//
// WHY IT IS NOT sendDailySummary(). That function reports Present / Late /
// Absent, and at ten in the morning 'absent' is not a fact yet - the day has
// not finished, nobody has been marked, and the honest reading of an empty row
// is "not in yet". So this counts clock-ins directly and asks markAbsent's
// expectedButMissing() for the other side. That is the app's ONE definition of
// "due in today, no clock-in, no leave" - the same rule the midnight job uses
// to mark people absent - so the morning mail and the end-of-day record can
// never disagree about who was missing. People on leave, on a weekly off or on
// a company holiday are already excluded by it.
// ---------------------------------------------------------------------------

/** Hour (IST, 0-23) from which the roll call may go out. Default 10:00. */
export function rollCallHour(): number {
  const raw = Number(process.env.MORNING_ROLL_CALL_HOUR);
  return Number.isFinite(raw) && raw >= 0 && raw <= 23 ? Math.floor(raw) : 10;
}

/**
 * Last hour (IST) it may still go out. Default 14:00.
 *
 * There is an upper bound because the scheduler also runs a catch-up ten
 * seconds after boot: without one, a pm2 restart at eleven at night would mail
 * "Good morning" with counts nobody can act on. If the server was down all
 * morning the honest outcome is no mail, not a late one.
 */
export function rollCallUntilHour(): number {
  const raw = Number(process.env.MORNING_ROLL_CALL_UNTIL_HOUR);
  if (Number.isFinite(raw) && raw >= 0 && raw <= 23) return Math.floor(raw);
  return Math.max(rollCallHour(), 14);
}

/** Set MORNING_ROLL_CALL=off to stop the mail without redeploying. */
export function rollCallEnabled(): boolean {
  return (process.env.MORNING_ROLL_CALL ?? '').trim().toLowerCase() !== 'off';
}

/**
 * Who gets it: every active super_admin with an email address.
 *
 * MORNING_ROLL_CALL_TO is an override (comma-separated) for the case that has
 * already bitten this app once - admin records with no email saved, so there is
 * nobody to send to and the feature looks broken rather than unaddressed.
 */
async function recipients(): Promise<string[]> {
  const override = (process.env.MORNING_ROLL_CALL_TO ?? '').trim();
  if (override) {
    return override.split(',').map(s => s.trim()).filter(Boolean);
  }
  const admins = await query<{ email: string | null }>(
    `SELECT DISTINCT email
     FROM employees
     WHERE is_active = TRUE
       AND role = 'super_admin'
       AND email IS NOT NULL
       AND email <> ''`,
  );
  return admins.map(a => a.email).filter((e): e is string => !!e);
}

export interface RollCallResult {
  /** Active employees with a clock-in on this work date. */
  clockedIn: number;
  /** Expected today, not clocked in, not on leave. */
  notIn: number;
  /** Admin addresses the mail actually reached. */
  sentTo: number;
  /** Admin addresses that were tried. */
  tried: number;
}

/**
 * Count, then mail. Read-only against attendance - it writes nothing, so it is
 * safe to call twice; the caller owns the once-a-day guard.
 */
export async function runMorningRollCall(workDate: string): Promise<RollCallResult> {
  const inRow = await queryOne<{ n: number }>(
    `SELECT COUNT(DISTINCT a.employee_id) AS n
     FROM attendance a
     JOIN employees e ON e.id = a.employee_id AND e.is_active = TRUE
     WHERE a.work_date = ? AND a.clock_in_utc IS NOT NULL`,
    [workDate],
  );
  const clockedIn = Number(inRow?.n ?? 0);
  const missing = await expectedButMissing(workDate);

  const to = await recipients();
  if (!to.length) {
    console.error(
      '[roll-call] nobody to send to - no active super_admin has an email address saved.\n'
      + '           Add one on the employee record, or set MORNING_ROLL_CALL_TO.',
    );
    return { clockedIn, notIn: missing.length, sentTo: 0, tried: 0 };
  }

  // The date is formatted here, in IST, and passed as text. Handing the mailer
  // a Date would have it formatted in the SERVER's timezone, which on a UTC box
  // names the previous day for anything before 05:30.
  const dateLabel = formatInTimeZone(
    new Date(`${workDate}T00:00:00Z`), 'UTC', 'EEEE, dd MMM yyyy',
  );
  const asOf = formatInTimeZone(new Date(), TIMEZONE, 'HH:mm');

  const results = await Promise.all(to.map(email => sendMorningRollCall(email, {
    dateLabel,
    asOf,
    clockedIn,
    notIn: missing.length,
    missingNames: missing.map(m => m.name),
  })));

  return {
    clockedIn,
    notIn: missing.length,
    sentTo: results.filter(Boolean).length,
    tried: to.length,
  };
}
