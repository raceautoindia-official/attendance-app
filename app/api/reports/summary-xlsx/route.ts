import { NextRequest, NextResponse } from 'next/server';
import * as XLSX from 'xlsx';
import { requireAuth } from '@/lib/auth';
import { computeSummaryReport } from '@/lib/reportSummary';
import { query } from '@/lib/db';
import { hasPermissionTable, hasOnDutyColumn } from '@/lib/permissions';

// ---------------------------------------------------------------------------
// GET /api/reports/summary-xlsx — manager | super_admin
//
// A real .xlsx of the Summary tab: one row per employee, same figures as the
// on-screen table (same computeSummaryReport() the JSON API uses, so this can
// never disagree with what an admin is looking at). Unpaginated — every
// employee in scope, in one file, which is the point of downloading it rather
// than reading the page.
//
// Leave is left out on purpose, matching the on-screen table: Absent already
// carries the "unexplained missing day" signal this report is built around,
// and the drill-down for Leave lives only in the UI (a spreadsheet has nowhere
// to click through to which days), so a bare count here would raise more
// questions than it answers. The per-day CSV export still has Leave, day by
// day, with a type — this file's exclusion applies to the summary view only.
// ---------------------------------------------------------------------------

interface PermissionRow {
  name: string;
  emp_id: string;
  on_date: string;
  from_time: string | null;
  to_time: string | null;
  minutes: number | null;
  request_type: string;
  status: string;
  reason: string | null;
  reviewed_by_name: string | null;
  reviewed_at: string | null;
  review_notes: string | null;
}

/** The four statuses, in words somebody reading a month-end report uses. */
const STATUS_LABEL: Record<string, string> = {
  approved: 'Approved',
  rejected: 'Refused',
  pending: 'Still waiting',
  cancelled: 'Withdrawn',
};

function hm(m: number): string {
  return `${Math.floor(m / 60)}h ${m % 60}m`;
}

export async function GET(request: NextRequest) {
  const auth = await requireAuth(request, ['manager', 'super_admin']);
  if (auth instanceof NextResponse) return auth;

  const { searchParams } = new URL(request.url);
  const fromDate = searchParams.get('from_date');
  const toDate = searchParams.get('to_date');
  const employeeId = searchParams.get('employee_id');
  const employeeFilterId =
    employeeId && !Number.isNaN(parseInt(employeeId, 10)) ? parseInt(employeeId, 10) : null;

  if (!fromDate || !toDate) {
    return NextResponse.json(
      { success: false, error: 'from_date and to_date are required (YYYY-MM-DD)' },
      { status: 400 },
    );
  }

  const { summary, period, totals } = await computeSummaryReport({
    fromDate,
    toDate,
    employeeFilterId,
    managerId: auth.role === 'manager' ? auth.id : null,
    // No page/limit: every employee in scope, in one sheet.
  });

  // EVERY permission and on-duty request in the period, whatever was decided.
  //
  // The Summary sheet has only ever carried APPROVED permission, and only as
  // a number of hours. A month-end report that shows the time granted and no
  // trace of what was asked for and refused cannot be checked by anybody -
  // including the person who did the refusing.
  //
  // Scoped exactly like the summary above it: the same employee filter, and a
  // manager sees their own people and nobody else.
  const permissionsExist = await hasPermissionTable();
  const typeColumn = permissionsExist ? await hasOnDutyColumn() : false;

  const permissionRows: PermissionRow[] = permissionsExist
    ? await query<PermissionRow>(
        `SELECT e.name, e.emp_id,
                DATE_FORMAT(pr.permission_date, '%Y-%m-%d') AS on_date,
                TIME_FORMAT(pr.start_time, '%H:%i') AS from_time,
                TIME_FORMAT(pr.end_time, '%H:%i')   AS to_time,
                pr.minutes,
                ${typeColumn ? 'pr.request_type' : "'permission'"} AS request_type,
                pr.status,
                pr.reason,
                rb.name AS reviewed_by_name,
                -- reviewed_at is written with NOW(), unlike the _utc columns
                -- elsewhere, so it is shown exactly as stored rather than
                -- converted out of a timezone it may not be in.
                DATE_FORMAT(pr.reviewed_at, '%Y-%m-%d %H:%i') AS reviewed_at,
                pr.review_notes
           FROM permission_requests pr
           JOIN employees e ON e.id = pr.employee_id
           LEFT JOIN employees rb ON rb.id = pr.reviewed_by
          WHERE pr.permission_date BETWEEN ? AND ?
            AND e.is_active = TRUE
            ${employeeFilterId !== null ? 'AND e.id = ?' : ''}
            ${auth.role === 'manager' ? 'AND e.manager_id = ?' : ''}
          ORDER BY pr.permission_date ASC, e.name ASC, pr.start_time ASC`,
        [
          fromDate, toDate,
          ...(employeeFilterId !== null ? [employeeFilterId] : []),
          ...(auth.role === 'manager' ? [auth.id] : []),
        ],
      )
    : [];

  // Per person, for the two new columns on the Summary sheet. Counted here
  // from rows already fetched rather than asked of the database again.
  //
  // ON DUTY IS COUNTED SEPARATELY, not folded in beside the permission hours:
  // it is work away from the site, and a reader who saw it added to time off
  // would read it as leave somebody took.
  //
  // Its second column is NOT APPROVED rather than Refused, and deliberately
  // counts the still-waiting with the refused. Both mean the same thing on the
  // ground - the person was away from the site without an admin having said
  // yes - and a request nobody ever got round to deciding is exactly the one
  // that must not vanish from a month-end report.
  const EMPTY = { approved: 0, refused: 0, odApproved: 0, odNotApproved: 0 };
  const tally = new Map<string, typeof EMPTY>();
  for (const p of permissionRows) {
    const t = tally.get(p.emp_id) ?? { ...EMPTY };
    if (p.request_type === 'on_duty') {
      if (p.status === 'approved') t.odApproved += 1;
      else if (p.status === 'rejected' || p.status === 'pending') t.odNotApproved += 1;
    } else {
      if (p.status === 'approved') t.approved += 1;
      else if (p.status === 'rejected') t.refused += 1;
    }
    tally.set(p.emp_id, t);
  }

  // Same shape as the on-screen table, minus Leave — see the note above.
  const HEADERS = [
    'Employee', 'Employee ID', 'Work Status', 'Work Updates (days)',
    'Calendar Days', 'Working Days', 'Weekly Offs', 'Holidays',
    'Present', 'Late (days)', 'Late (h m)', 'Present + Late', 'Absent',
    'Leave Allowed', 'Leave Taken', 'LOP (days)',
    'Worked Hours', 'Permission', 'Permission Approved', 'Permission Refused',
    'On Duty Approved', 'On Duty Not Approved',
    'Credited Hours', 'Overtime',
    'Expected Hours', 'Backlog', 'Avg / Day', 'Attendance %',
  ];

  const dataRows = summary.map(r => {
    const credited = r.total_minutes_credited ?? r.total_minutes_worked;
    return [
      r.name,
      r.emp_id,
      r.work_mode === 'off_site' ? 'Off-site' : 'On-site',
      r.daily_updates_count || '',
      r.calendar_days,
      r.working_days,
      r.weekly_off_days,
      r.company_holidays,
      r.total_days_present,
      r.total_days_late,
      r.late_minutes ? hm(r.late_minutes) : '',
      // The question this sheet is opened to answer: how many days did
      // this person turn up. 'present' and 'late' are mutually exclusive
      // statuses, so neither column answers it alone and every reader was
      // adding the two by hand.
      Number(r.total_days_present) + Number(r.total_days_late),
      r.total_days_absent,
      // Blank, not 0, when no entitlement has been recorded for this employee.
      // A zero here would be read as "allowed no leave", and the LOP column
      // beside it would then be accusing somebody on the strength of a row
      // nobody has filled in yet.
      r.leave_allowed ?? '',
      r.leave_taken_to_date ?? '',
      r.lop_days ?? '',
      hm(r.total_minutes_worked),
      r.total_permission_minutes ? hm(r.total_permission_minutes) : '',
      tally.get(r.emp_id)?.approved ?? 0,
      tally.get(r.emp_id)?.refused ?? 0,
      tally.get(r.emp_id)?.odApproved ?? 0,
      tally.get(r.emp_id)?.odNotApproved ?? 0,
      hm(credited),
      r.total_overtime_minutes > 0 ? hm(r.total_overtime_minutes) : '',
      r.expected_minutes != null ? hm(r.expected_minutes) : 'No shift',
      // Expected less credited, clamped at zero. 'No shift' rather than blank
      // or 0h, matching the column beside it: with no roster there is no
      // expectation, so there is nothing to be behind on.
      r.shortage_minutes != null ? hm(r.shortage_minutes) : 'No shift',
      r.days_with_hours > 0 ? hm(Math.round(credited / r.days_with_hours)) : '',
      r.attendance_percentage != null ? `${r.attendance_percentage}%` : '',
    ];
  });

  // A small period-summary block above the table, same numbers the page's own
  // "Period" card shows, so the file stands on its own without the screen.
  const summaryBlock: (string | number)[][] = [
    ['Attendance Summary Report'],
    ['From', fromDate, 'To', toDate],
    [],
    ['Calendar Days', period.total_days, 'Holidays', period.festive_holidays, 'Weekly Offs', period.weekend_days],
    ['Working Days', period.total_working_days, 'Leave Days (all employees)', period.total_leave_days],
    ['Employees', totals.employees, 'With a shift assigned', totals.employees_with_shift],
    ['Expected Hours', hm(totals.expected_minutes), 'Worked Hours', hm(totals.minutes_worked)],
    ['Permission Hours', hm(totals.permission_minutes), 'Credited Hours', hm(totals.minutes_credited)],
    // Everybody added together, so the file answers "and overall?" without the
    // reader selecting a column and squinting at Excel's status bar.
    ['Present (days)', totals.days_present, 'Late (days)', totals.days_late,
     'Present + Late', totals.days_present + totals.days_late],
    ['Absent (days)', totals.days_absent, 'Overtime Hours', hm(totals.overtime_minutes)],
    ['Loss of Pay (days)', totals.lop_days],
    [],
    ['Leave Allowed is the year\'s entitlement from Leave > Yearly Quotas '
     + '(casual + sick + earned). Leave Taken counts from 1 January to the end '
     + 'of this period. LOP counts the days in THIS period that fall past the '
     + 'entitlement - leave is paid in date order until the allowance runs out. '
     + 'Blank means no entitlement has been recorded for that employee yet, not '
     + 'that they are allowed none.'],
    // Said here rather than left to the column heading, because "not approved"
    // covering the still-waiting is the one thing a reader would otherwise get
    // wrong - and getting it wrong understates the problem.
    ['On Duty Not Approved counts refused requests AND requests still waiting '
     + 'for a decision. Every request, with its status and who decided it, is '
     + 'on the Requests sheet.'],
    // No company Backlog figure in the block above, deliberately. Hours owed do
    // not net off between people: one person 20h ahead cancelling another's 20h
    // owed would report a company that is square while somebody is short.
    ['Backlog is Expected Hours less Credited Hours for that one person, and '
     + 'never less than zero - a month run long shows under Overtime instead. '
     + 'It is per employee on purpose: hours owed by one person are not settled '
     + 'by another person working late, so there is no company Backlog line. '
     + 'For the overall position compare Expected Hours with Credited Hours above.'],
    [],
  ];

  const sheetData = [...summaryBlock, HEADERS, ...dataRows];
  const worksheet = XLSX.utils.aoa_to_sheet(sheetData);

  // Column widths sized to the header text so nothing renders truncated on
  // first open — a spreadsheet nobody has to manually widen before reading.
  worksheet['!cols'] = HEADERS.map(h => ({ wch: Math.max(h.length + 2, 10) }));

  const workbook = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(workbook, worksheet, 'Summary');

  // A sheet of its own, because this is a list of EVENTS and the Summary is a
  // list of PEOPLE. One row per request, in date order, every status shown.
  const PERM_HEADERS = [
    'Date', 'Employee', 'Employee ID', 'Type', 'From', 'To', 'Minutes',
    'Status', 'Reason given', 'Decided by', 'Decided on', 'Note from the reviewer',
  ];

  const countBy = (status: string) =>
    permissionRows.filter(p => p.status === status).length;

  const permBlock: (string | number)[][] = [
    ['Permission & On-duty Requests'],
    ['From', fromDate, 'To', toDate],
    [],
    ['Requests in this period', permissionRows.length,
     'Approved', countBy('approved'), 'Refused', countBy('rejected')],
    ['Still waiting', countBy('pending'), 'Withdrawn', countBy('cancelled')],
    [],
  ];

  const permBody: (string | number)[][] = permissionRows.map(p => [
    p.on_date,
    p.name,
    p.emp_id,
    p.request_type === 'on_duty' ? 'On duty (working away)' : 'Time off',
    p.from_time ?? '',
    p.to_time ?? '',
    Number(p.minutes ?? 0),
    STATUS_LABEL[p.status] ?? p.status,
    p.reason ?? '',
    p.reviewed_by_name ?? '',
    p.reviewed_at ?? '',
    p.review_notes ?? '',
  ]);

  // An empty sheet reads as a broken export. Say which it is.
  const permFooter: (string | number)[][] = permissionRows.length
    ? []
    : [['Nobody asked for permission in this period.'
        + (permissionsExist ? '' : ' (This installation has no permission requests table.)')]];

  const permSheet = XLSX.utils.aoa_to_sheet([
    ...permBlock, PERM_HEADERS, ...permBody, ...permFooter,
  ]);
  permSheet['!cols'] = PERM_HEADERS.map(h => ({ wch: Math.max(h.length + 2, 10) }));
  // 'Requests', not 'Permissions': the sheet holds on-duty requests too, and a
  // tab that names only one of the two is where an on-duty request goes to be
  // overlooked.
  XLSX.utils.book_append_sheet(workbook, permSheet, 'Requests');

  const buffer = Buffer.from(XLSX.write(workbook, { type: 'buffer', bookType: 'xlsx' }));
  const filename = `attendance_summary_${fromDate}_to_${toDate}.xlsx`;

  return new NextResponse(buffer, {
    status: 200,
    headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
