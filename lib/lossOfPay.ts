import { query } from '@/lib/db';

/**
 * lib/lossOfPay.ts — leave taken past the entitlement, which is not paid.
 *
 * THE RULE
 * --------
 * Leave is paid until the year's allowance runs out, then it is Loss of Pay.
 * Days are consumed in DATE ORDER, so the allowance covers the leave taken
 * earliest and LOP lands on the later days. That is the only ordering anybody
 * can check against a calendar, and it means a month's LOP figure does not
 * change when an earlier month is corrected.
 *
 * The allowance is read from `leave_quotas` — casual + sick + earned for the
 * year, added together. It is NOT a number written into this file. Whatever an
 * administrator typed on the Yearly Quotas screen is what applies, so "one
 * casual and one sick" and "one of each per month, entered as 12 and 12" both
 * work without a code change.
 *
 * WHY THE THREE TYPES ARE ADDED UP rather than checked one by one: with an
 * allowance of one casual and one sick, a second casual day would be LOP under
 * a per-type rule even though the sick day was never used. "After two leaves it
 * is LOP" is how this was asked for and how people describe it; a per-type rule
 * would surprise somebody on their second day off, which is the worst moment to
 * be surprised by a payroll rule. If per-type is ever wanted, it belongs in
 * this file and nowhere else.
 *
 * AN EMPLOYEE WITH NO QUOTA ROW IS NOT REPORTED, rather than treated as having
 * an allowance of zero. Zero would mark every leave day they have ever taken as
 * LOP the moment this shipped — a payroll figure invented out of a missing
 * record. "We have not recorded their entitlement yet" is the truth, and the
 * report says so by leaving the cell empty.
 *
 * NOT COUNTED AS LEAVE: company holidays (`leave_type = 'holiday'`, and the
 * rows with a NULL employee_id that apply to everybody). Those are not
 * somebody's leave and were never charged to an allowance.
 */

export interface LossOfPay {
  /** casual + sick + earned for the year, as recorded on the quota screen. */
  allowed: number;
  /** Personal leave days from 1 January to the end of the reporting period. */
  takenToDate: number;
  /** Of those, the days past the allowance. */
  lopToDate: number;
  /** The LOP days whose date falls inside the reporting period. */
  lopInPeriod: number;
}

async function tableExists(name: string): Promise<boolean> {
  const rows = await query<{ n: number }>(
    `SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES
      WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?`,
    [name],
  );
  return Number(rows[0]?.n ?? 0) > 0;
}

/**
 * LOP for each of these employees over this period.
 *
 * Employees with no quota row for the year are absent from the map; so is
 * everybody when the installation has no `leave_quotas` table at all. Callers
 * render a missing entry as blank, never as zero — see above.
 *
 * The year is taken from `toDate`, because quotas are per calendar year. A
 * period spanning New Year therefore measures against the later year's
 * allowance; reports are run per month, so that case does not arise in
 * practice, and a report that straddles the boundary has no single allowance
 * to measure against anyway.
 */
export async function lossOfPayFor(
  employeeIds: number[],
  fromDate: string,
  toDate: string,
): Promise<Map<number, LossOfPay>> {
  const out = new Map<number, LossOfPay>();
  if (!employeeIds.length) return out;
  if (!(await tableExists('leave_quotas'))) return out;

  const year = Number(toDate.slice(0, 4));
  if (!Number.isFinite(year)) return out;
  const yearStart = `${year}-01-01`;

  const placeholders = employeeIds.map(() => '?').join(',');

  const quotas = await query<{ employee_id: number; allowed: number }>(
    `SELECT employee_id,
            COALESCE(casual_total, 0) + COALESCE(sick_total, 0)
              + COALESCE(earned_total, 0) AS allowed
       FROM leave_quotas
      WHERE year = ? AND employee_id IN (${placeholders})`,
    [year, ...employeeIds],
  );
  if (!quotas.length) return out;

  // DISTINCT on the date: two rows for one person on one day is one day off,
  // not two, and must not consume two days of allowance.
  const days = await query<{ employee_id: number; leave_date: string }>(
    `SELECT DISTINCT employee_id,
            DATE_FORMAT(leave_date, '%Y-%m-%d') AS leave_date
       FROM leave_records
      WHERE employee_id IS NOT NULL
        AND employee_id IN (${placeholders})
        AND leave_type <> 'holiday'
        AND leave_date BETWEEN ? AND ?
      ORDER BY employee_id, leave_date`,
    [...employeeIds, yearStart, toDate],
  );

  const byEmployee = new Map<number, string[]>();
  for (const d of days) {
    const list = byEmployee.get(d.employee_id);
    if (list) list.push(d.leave_date);
    else byEmployee.set(d.employee_id, [d.leave_date]);
  }

  for (const q of quotas) {
    const allowed = Math.max(0, Number(q.allowed ?? 0));
    // Already in date order from the query; sorted again so this does not
    // depend on the ORDER BY surviving a future edit to the SQL.
    const taken = (byEmployee.get(q.employee_id) ?? []).slice().sort();

    let lopToDate = 0;
    let lopInPeriod = 0;
    for (let i = 0; i < taken.length; i++) {
      if (i < allowed) continue;          // still inside the allowance
      lopToDate++;
      const day = taken[i];
      if (day >= fromDate && day <= toDate) lopInPeriod++;
    }

    out.set(q.employee_id, {
      allowed,
      takenToDate: taken.length,
      lopToDate,
      lopInPeriod,
    });
  }

  return out;
}
