'use client';

import { formatInTimeZone } from 'date-fns-tz';
import Card from '@/components/ui/Card';
import Badge from '@/components/ui/Badge';
import type { DayAttendanceRow } from '@/lib/types';

// ---------------------------------------------------------------------------
// WHO IS IN, WHO HAS GONE, WHO NEVER CAME — everybody, on one screen.
//
// The Overview already held all of this and showed none of it together: two
// counts at the top, and one table you had to change a filter on to see each
// group in turn. Answering "who is not in yet" meant selecting a filter,
// reading, then selecting another to compare — so nobody did, and the answer
// to the only question asked every morning was three clicks away.
//
// The four groups PARTITION the headcount: every active employee appears in
// exactly one, so the four counts always add up to everyone. That is the point
// of including "Not due in today", which is otherwise the least interesting
// group on the page — without it the numbers do not reconcile and a reader is
// left wondering who is missing from the lists rather than from work.
//
// 'Not in' is NOT recomputed here. It is handed in from
// /api/attendance/absent-today, which asks markAbsent's expectedButMissing() —
// the app's one definition of "due in today, no clock-in, no leave", the same
// rule the midnight job and the morning email use. A second definition written
// on the client would eventually disagree with the email the admin had already
// read that morning, and then neither number could be trusted.
// ---------------------------------------------------------------------------

const IST = 'Asia/Kolkata';

function time(value: Date | string | null): string {
  if (!value) return '—';
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '—';
  return formatInTimeZone(d, IST, 'hh:mm a');
}

function hm(minutes: number | null | undefined): string {
  if (minutes == null) return '—';
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

/** Why somebody was not expected: their own status first, the roster second. */
function notDueReason(row: DayAttendanceRow): string {
  if (row.status === 'leave') return 'On leave';
  if (row.status === 'holiday') return 'Holiday';
  if (!row.expected_today) return 'Weekly off';
  return 'Not rostered';
}

interface Group {
  key: string;
  title: string;
  /** Said in words, because a column heading alone gets read as a guess. */
  hint: string;
  variant: 'success' | 'info' | 'danger' | 'neutral';
  rows: DayAttendanceRow[];
  detail: (row: DayAttendanceRow) => string;
  /** Shown instead of an empty list — "none" is an answer, a blank box is not. */
  empty: string;
}

export default function RollCallPanel({ rows, notInIds, loading = false }: {
  rows: DayAttendanceRow[];
  /** Employee ids the SERVER says are due in and have not clocked in. */
  notInIds: number[];
  loading?: boolean;
}) {
  const notIn = new Set(notInIds);

  const inNow = rows.filter(r => r.clock_in_utc && !r.clock_out_utc);
  const left = rows.filter(r => r.clock_in_utc && r.clock_out_utc);
  const missing = rows.filter(r => !r.clock_in_utc && notIn.has(r.employee_id));

  // Everybody the three groups above did not claim. Computed as the remainder
  // rather than by its own rule, so nobody can fall between the definitions and
  // vanish from the screen entirely.
  const claimed = new Set([...inNow, ...left, ...missing].map(r => r.employee_id));
  const notDue = rows.filter(r => !claimed.has(r.employee_id));

  const groups: Group[] = [
    {
      key: 'in',
      title: 'In now',
      hint: 'Clocked in and not yet out',
      variant: 'success',
      rows: inNow,
      detail: r => `${time(r.first_clock_in_utc ?? r.clock_in_utc)}${r.location_name ? ` · ${r.location_name}` : ''}`,
      empty: 'Nobody is clocked in',
    },
    {
      key: 'left',
      title: 'Done for the day',
      hint: 'Clocked in, then clocked out',
      variant: 'info',
      rows: left,
      detail: r =>
        `${time(r.first_clock_in_utc ?? r.clock_in_utc)} – ${time(r.clock_out_utc)} · ${hm(r.worked_minutes)}`,
      empty: 'Nobody has finished yet',
    },
    {
      key: 'notin',
      title: 'Not in',
      hint: 'Due in today, no clock-in, not on leave',
      variant: 'danger',
      rows: missing,
      // Deliberately bare. This is the ring-round list, and a time or an hours
      // figure beside a name here would be a number about somebody who is not
      // here — nothing to report is the whole point.
      detail: () => '',
      empty: 'Everybody due in has clocked in',
    },
    {
      key: 'notdue',
      title: 'Not due in today',
      hint: 'Weekly off, holiday or approved leave',
      variant: 'neutral',
      rows: notDue,
      detail: notDueReason,
      empty: 'Everybody was due in today',
    },
  ];

  return (
    <Card>
      <div className="mb-4 flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-sm font-semibold text-slate-800 dark:text-slate-200">
          Today&apos;s roll call
        </h2>
        <p className="text-xs text-slate-400">
          {loading
            ? 'Loading…'
            : `${rows.length} ${rows.length === 1 ? 'employee' : 'employees'}, each in exactly one column`}
        </p>
      </div>

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        {groups.map(g => (
          <div
            key={g.key}
            className="rounded-lg border border-slate-200 dark:border-slate-700 overflow-hidden"
          >
            <div className="border-b border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900/40 px-3 py-2">
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm font-semibold text-slate-800 dark:text-slate-200">
                  {g.title}
                </span>
                <Badge variant={g.variant}>{g.rows.length}</Badge>
              </div>
              <p className="mt-0.5 text-[11px] leading-tight text-slate-400">{g.hint}</p>
            </div>

            {/* Scrolls rather than truncating. An admin ringing round needs the
                whole list, so "+12 more" would send them to another screen. */}
            <ul className="max-h-72 divide-y divide-slate-100 dark:divide-slate-700/60 overflow-y-auto">
              {g.rows.length === 0 ? (
                <li className="px-3 py-3 text-xs text-slate-400">{g.empty}</li>
              ) : (
                g.rows.map(r => {
                  const detail = g.detail(r);
                  return (
                    <li key={r.employee_id} className="px-3 py-2">
                      <p className="truncate text-sm font-medium text-slate-800 dark:text-slate-200">
                        {r.employee_name}
                      </p>
                      <p className="flex flex-wrap items-baseline gap-x-2 text-[11px] text-slate-400">
                        <span>{r.emp_id}</span>
                        {detail && <span className="tabular-nums">{detail}</span>}
                      </p>
                    </li>
                  );
                })
              )}
            </ul>
          </div>
        ))}
      </div>
    </Card>
  );
}
