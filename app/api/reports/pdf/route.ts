import { NextRequest, NextResponse } from 'next/server';
import { query, queryOne } from '@/lib/db';
import { requireAuth } from '@/lib/auth';
import { formatInTimeZone } from 'date-fns-tz';
import { TIMEZONE } from '@/lib/constants';
import { toYmd } from '@/lib/date';
import { jsPDF } from 'jspdf';
import { autoTable } from 'jspdf-autotable';
import {
  creditedMinutes,
  hasOnDutyColumn,
  hasPermissionTable,
  permissionMinutesSelect,
  timeOffOnly,
} from '@/lib/permissions';
import { getPeriodDays } from '@/lib/periodDays';
import { lossOfPayFor } from '@/lib/lossOfPay';
import { companyHolidays, weekdayCounts } from '@/lib/workingDays';
import {
  dayRequiredMinutesSelect,
  expectedMinutesFor,
  shiftsForEmployees,
  totalShiftMinutes,
} from '@/lib/shifts';
import {
  hasWorkModeColumns,
  workModeSelect,
  hasDailyUpdatesTable,
  dailyUpdateSelect,
} from '@/lib/employeeDetails';
import type { AttendanceRecord } from '@/lib/types';

/** A request the admin refused, or has not decided — see the query below. */
interface UnapprovedRequest {
  on_date: string;
  name: string;
  emp_id: string;
  from_time: string | null;
  to_time: string | null;
  minutes: number | null;
  request_type: string;
  status: string;
  reason: string | null;
  review_notes: string | null;
  reviewed_by_name: string | null;
}

interface AttendanceRow extends AttendanceRecord {
  employee_name: string;
  employee_emp_id: string;
  /** On-site or off-site — the employee's work status, not the day's. */
  work_mode: string | null;
  /** What they wrote about the day's work, if anything. */
  daily_update: string | null;
}

interface EmployeeTotals {
  name: string;
  emp_id: string;
  present: number;
  late: number;
  absent: number;
  leave: number;
  /**
   * Company-wide holidays, and weekly offs, counted separately from leave.
   *
   * attendance.status has a single 'holiday' value and lib/markSundayHolidays.ts
   * writes it for every Sunday, so a Sunday and Diwali are stored identically.
   * They are told apart by whether the date has a company-wide holiday row in
   * leave_records - the same source lib/workingDays.ts uses.
   */
  holiday: number;
  weekOff: number;
  minutes: number;
  /** Approved permission minutes in the period */
  permissionMinutes: number;
  /** Worked minutes topped up by permission, capped at the shift length per day */
  creditedMinutes: number;
  /** On-site or off-site — a property of the employee, not of any one day. */
  workMode: string;
  /** Distinct dates they posted a work update on. */
  updateDays: Set<string>;
}

function hm(minutes: number): string {
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

// GET /api/reports/pdf — manager | super_admin
export async function GET(request: NextRequest) {
  const auth = await requireAuth(request, ['manager', 'super_admin']);
  if (auth instanceof NextResponse) return auth;

  const { searchParams } = new URL(request.url);
  const fromDate = searchParams.get('from_date');
  const toDate = searchParams.get('to_date');
  const employeeId = searchParams.get('employee_id');
  const employeeFilterId =
    employeeId && !Number.isNaN(parseInt(employeeId, 10))
      ? parseInt(employeeId, 10)
      : null;

  if (!fromDate || !toDate) {
    return NextResponse.json(
      { success: false, error: 'from_date and to_date are required (YYYY-MM-DD)' },
      { status: 400 },
    );
  }

  const conditions: string[] = ['a.work_date BETWEEN ? AND ?', 'e.is_active = TRUE'];
  const params: unknown[] = [fromDate, toDate];

  if (auth.role === 'manager') {
    conditions.push('e.manager_id = ?');
    params.push(auth.id);
  }

  if (employeeFilterId !== null) {
    conditions.push('a.employee_id = ?');
    params.push(employeeFilterId);
  }

  const [permissionsAvailable, hasType, workModeCols, updatesTable] = await Promise.all([
    hasPermissionTable(), hasOnDutyColumn(), hasWorkModeColumns(), hasDailyUpdatesTable(),
  ]);
  const rows = await query<AttendanceRow>(
    `SELECT a.*,
            e.name   AS employee_name,
            e.emp_id AS employee_emp_id,
            ${workModeSelect(workModeCols)},
            ${dailyUpdateSelect(updatesTable, 'a.employee_id', 'a.work_date')} AS daily_update,
            ${permissionMinutesSelect(permissionsAvailable, 'a.employee_id', 'a.work_date', hasType)} AS permission_minutes,
            ${dayRequiredMinutesSelect('a.employee_id', 'a.work_date')} AS required_minutes
     FROM attendance a
     JOIN employees e ON a.employee_id = e.id
     LEFT JOIN employee_schedules es
       ON es.id = (
         SELECT es2.id
         FROM employee_schedules es2
         WHERE es2.employee_id = a.employee_id
           AND es2.effective_from <= a.work_date
           AND (es2.effective_to IS NULL OR es2.effective_to >= a.work_date)
         ORDER BY es2.effective_from DESC, es2.id DESC
         LIMIT 1
       )
     LEFT JOIN shifts s ON s.id = es.shift_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY a.work_date ASC, e.name ASC`,
    params,
  );

  const [periodRow, leaveRow] = await Promise.all([
    getPeriodDays(fromDate, toDate),
    queryOne<{ leave_days: number }>(
      `SELECT COUNT(*) AS leave_days
       FROM leave_records lr
       JOIN employees e ON e.id = lr.employee_id
       WHERE lr.leave_date BETWEEN ? AND ?
         AND lr.leave_type <> 'holiday'
         AND e.is_active = TRUE
         ${auth.role === 'manager' ? 'AND e.manager_id = ?' : ''}
         ${employeeFilterId !== null ? 'AND lr.employee_id = ?' : ''}`,
      [
        fromDate,
        toDate,
        ...(auth.role === 'manager' ? [auth.id] : []),
        ...(employeeFilterId !== null ? [employeeFilterId] : []),
      ],
    ),
  ]);

  // WHAT WAS ASKED FOR AND NOT GRANTED.
  //
  // The printed report has always shown approved permission as a number of
  // hours and nothing else, so an on-duty request that was refused - or that
  // nobody ever decided - left no trace in the document the month is signed
  // off from. 'Not granted' therefore means refused OR still pending:
  // withdrawn is excluded, because the employee took that one back themselves.
  //
  // Scoped exactly like the tables around it: same employee filter, and a
  // manager sees their own people only.
  const unapproved: UnapprovedRequest[] = permissionsAvailable
    ? await query<UnapprovedRequest>(
        `SELECT DATE_FORMAT(pr.permission_date, '%Y-%m-%d') AS on_date,
                e.name, e.emp_id,
                TIME_FORMAT(pr.start_time, '%H:%i') AS from_time,
                TIME_FORMAT(pr.end_time, '%H:%i')   AS to_time,
                pr.minutes,
                ${hasType ? 'pr.request_type' : "'permission'"} AS request_type,
                pr.status, pr.reason, pr.review_notes,
                rb.name AS reviewed_by_name
           FROM permission_requests pr
           JOIN employees e ON e.id = pr.employee_id
           LEFT JOIN employees rb ON rb.id = pr.reviewed_by
          WHERE pr.permission_date BETWEEN ? AND ?
            AND pr.status IN ('rejected', 'pending')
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

  // Build per-employee summary
  // Fetched once, before the tally, because the loop needs it to tell a
  // declared holiday from a weekly off.
  const holidaysList = await companyHolidays(fromDate, toDate);
  const holidaySet = new Set(holidaysList);

  const summaryMap = new Map<number, EmployeeTotals>();
  for (const row of rows) {
    if (!summaryMap.has(row.employee_id)) {
      summaryMap.set(row.employee_id, {
        name: row.employee_name,
        emp_id: row.employee_emp_id,
        present: 0, late: 0, absent: 0, leave: 0, holiday: 0, weekOff: 0, minutes: 0,
        permissionMinutes: 0, creditedMinutes: 0,
        workMode: row.work_mode === 'off_site' ? 'Off-site' : 'On-site',
        updateDays: new Set<string>(),
      });
    }
    const s = summaryMap.get(row.employee_id)!;
    if (row.status === 'present') s.present++;
    else if (row.status === 'late') s.late++;
    else if (row.status === 'absent') s.absent++;
    else if (row.status === 'leave') s.leave++;
    else if (row.status === 'holiday') {
      // A declared holiday has a company-wide leave_records row; a Sunday
      // written by the Sunday sweep does not. Counting both as leave made
      // every Sunday look like a leave day for every employee.
      if (holidaySet.has(toYmd(row.work_date))) s.holiday++;
      else s.weekOff++;
    }
    if (row.total_minutes) s.minutes += row.total_minutes;
    // Days they wrote something about their work. A Set because an employee can
    // post more than one update for a date and it is still one day.
    if (row.daily_update) s.updateDays.add(String(row.work_date));
    s.permissionMinutes += Number(row.permission_minutes ?? 0);
    s.creditedMinutes += creditedMinutes(
      row.total_minutes,
      Number(row.permission_minutes ?? 0),
      row.required_minutes == null ? undefined : Number(row.required_minutes),
    ) ?? 0;
  }

  // ---------------------------------------------------------------------------
  // Build PDF
  // ---------------------------------------------------------------------------

  const doc = new jsPDF({ orientation: 'landscape', unit: 'mm', format: 'a4' });
  const generated = formatInTimeZone(new Date(), TIMEZONE, 'yyyy-MM-dd HH:mm:ss');

  doc.setFontSize(18);
  doc.setFont('helvetica', 'bold');
  doc.text('Attendance Report', 14, 16);

  // Period breakdown and the hours those working days imply, so the report
  // stands on its own: calendar days -> weekly offs + holidays -> working days.
  const workingDays = Number(periodRow?.total_working_days ?? 0);
  // Expected hours use each employee's OWN shift length, never a flat 9h.
  // Employees with no schedule contribute nothing rather than a guess.
  // Each employee's OWN shifts — a double-shift employee contributes BOTH
  // lengths, over the union of days those shifts work.
  const scopeEmployees = await query<{ id: number }>(
    `SELECT e.id FROM employees e
     WHERE e.is_active = TRUE
       ${auth.role === 'manager' ? 'AND e.manager_id = ?' : ''}
       ${employeeFilterId !== null ? 'AND e.id = ?' : ''}`,
    [
      ...(auth.role === 'manager' ? [auth.id] : []),
      ...(employeeFilterId !== null ? [employeeFilterId] : []),
    ],
  );
  const scopeShifts = await shiftsForEmployees(scopeEmployees.map(e => e.id), toDate);
  const dayCounts = weekdayCounts(fromDate, toDate);
  let expectedTotal = 0;
  let employeesWithShift = 0;
  // Kept per employee as well as in total, so the summary table can print what
  // each person was asked for and what they still owe against it. An employee
  // with no schedule is absent from this map and prints a dash, not a nought —
  // there is no expectation for them to have fallen short of.
  //
  // Same helper, same inputs as lib/reportSummary.ts, which is what the screen
  // and the Excel use. That is deliberate: a printed backlog that disagreed
  // with the one on screen would be worse than no printed backlog at all.
  const expectedBy = new Map<number, number>();
  for (const e of scopeEmployees) {
    const shifts = scopeShifts.get(e.id);
    if (totalShiftMinutes(shifts) == null) continue;
    employeesWithShift++;
    // Weekday by weekday — see expectedMinutesFor().
    const ownExpected = expectedMinutesFor(shifts!, dayCounts, holidaysList);
    expectedBy.set(e.id, ownExpected);
    expectedTotal += ownExpected;
  }
  const employeeCount = summaryMap.size;
  const workedTotal = Array.from(summaryMap.values()).reduce((s, e) => s + e.minutes, 0);
  const creditedTotal = Array.from(summaryMap.values()).reduce((s, e) => s + e.creditedMinutes, 0);

  // Counted off permission_requests, not off the attendance rows: an approved
  // permission on a day with no attendance row (typically one booked ahead) has
  // no detail line but still belongs in the period total, and the on-screen
  // report counts it. Summing the per-employee column would silently drop it.
  const permissionTotalRow = permissionsAvailable
    ? await queryOne<{ minutes: number | null }>(
        `SELECT COALESCE(SUM(pr.minutes), 0) AS minutes
         FROM permission_requests pr
         JOIN employees e ON e.id = pr.employee_id
         WHERE pr.status = 'approved'
           ${timeOffOnly(hasType, 'pr')}
           AND pr.permission_date BETWEEN ? AND ?
           AND e.is_active = TRUE
           ${auth.role === 'manager' ? 'AND e.manager_id = ?' : ''}
           ${employeeFilterId !== null ? 'AND pr.employee_id = ?' : ''}`,
        [
          fromDate,
          toDate,
          ...(auth.role === 'manager' ? [auth.id] : []),
          ...(employeeFilterId !== null ? [employeeFilterId] : []),
        ],
      )
    : null;
  const permissionTotal = Number(permissionTotalRow?.minutes ?? 0);

  doc.setFontSize(10);
  doc.setFont('helvetica', 'normal');
  doc.text(`Period: ${fromDate} to ${toDate}`, 14, 23);
  doc.text(`Generated: ${generated} IST`, 14, 29);
  doc.text(`Calendar Days: ${Number(periodRow?.total_days ?? 0)}`, 85, 23);
  doc.text(`Weekly Offs: ${Number(periodRow?.weekend_days ?? 0)}`, 85, 29);
  doc.text(`Holidays: ${Number(periodRow?.festive_holidays ?? 0)}`, 130, 23);
  doc.text(`Working Days: ${workingDays}`, 130, 29);
  doc.text(`Leave Days: ${Number(leaveRow?.leave_days ?? 0)}`, 175, 23);
  doc.text(`Employees: ${employeeCount}`, 175, 29);
  doc.text(`Expected Hours: ${hm(expectedTotal)}`, 220, 23);
  doc.text(`With Shift: ${employeesWithShift}/${employeeCount}`, 220, 29);

  doc.setFontSize(9);
  doc.text(
    `Total Worked: ${hm(workedTotal)}   |   Approved Permission: ${hm(permissionTotal)}   |   Total Credited: ${hm(creditedTotal)}`,
    14, 36,
  );

  // Leave taken past the year's entitlement. Keyed by employee id, which is
  // what summaryMap is keyed by; an employee with no entitlement recorded is
  // absent from the map and prints an em dash rather than a nought.
  const lop = await lossOfPayFor(Array.from(summaryMap.keys()), fromDate, toDate);
  const lopCell = (id: number): string => {
    const v = lop.get(id);
    return v ? String(v.lopInPeriod) : '—';
  };

  // Hours asked for, and hours still owed against them. Clamped at zero: a
  // month run long is overtime, not a negative backlog, and showing "-12h 0m"
  // in a column headed Backlog reads as a debt rather than a credit.
  const expectedCell = (id: number): string => {
    const own = expectedBy.get(id);
    return own == null ? '—' : hm(own);
  };
  const backlogMinutes = (id: number, credited: number): number | null => {
    const own = expectedBy.get(id);
    return own == null ? null : Math.max(0, own - credited);
  };
  const backlogCell = (id: number, credited: number): string => {
    const owed = backlogMinutes(id, credited);
    return owed == null ? '—' : hm(owed);
  };

  // Summary table
  doc.setFontSize(13);
  doc.setFont('helvetica', 'bold');
  doc.text('Summary', 14, 44);

  const summaryBody = Array.from(summaryMap.entries()).map(([id, s]) => [
    s.name,
    s.emp_id,
    String(s.present),
    String(s.late),
    String(s.present + s.late),
    String(s.absent),
    String(s.leave),
    lopCell(id),
    String(s.holiday),
    String(s.weekOff),
    hm(s.minutes),
    hm(s.permissionMinutes),
    hm(s.creditedMinutes),
    expectedCell(id),
    backlogCell(id, s.creditedMinutes),
    s.workMode,
    s.updateDays.size ? String(s.updateDays.size) : '—',
  ]);

  // Everybody added together, as the last row. Answering "and overall?" by
  // adding a column of forty numbers off a printed page is not reading it.
  const summaryValues = Array.from(summaryMap.values());
  if (summaryValues.length > 1) {
    const sum = (pick: (s: (typeof summaryValues)[number]) => number) =>
      summaryValues.reduce((n, s) => n + pick(s), 0);
    summaryBody.push([
      'TOTAL', '',
      String(sum(s => s.present)),
      String(sum(s => s.late)),
      String(sum(s => s.present + s.late)),
      String(sum(s => s.absent)),
      String(sum(s => s.leave)),
      String(
        Array.from(lop.values()).reduce((n, v) => n + v.lopInPeriod, 0),
      ),
      String(sum(s => s.holiday)),
      String(sum(s => s.weekOff)),
      hm(sum(s => s.minutes)),
      hm(sum(s => s.permissionMinutes)),
      hm(sum(s => s.creditedMinutes)),
      hm(expectedTotal),
      // Each person's own shortfall, added up — NOT expected-less-credited at
      // company level. One person 20h ahead would otherwise cancel another
      // person's 20h owed and the company would look square when somebody is
      // short. Hours owed do not net off across people.
      hm(
        Array.from(summaryMap.entries()).reduce(
          (n, [id, s]) => n + (backlogMinutes(id, s.creditedMinutes) ?? 0),
          0,
        ),
      ),
      '', '',
    ]);
  }

  autoTable(doc, {
    head: [[
      'Employee', 'ID', 'Present', 'Late', 'Present + Late', 'Absent', 'Leave', 'LOP', 'Holiday', 'Week Off',
      'Worked Hours', 'Permission', 'Credited Hours', 'Expected', 'Backlog', 'Work Status', 'Updates',
    ]],
    body: summaryBody,
    startY: 48,
    theme: 'striped',
    // 17 columns on one landscape page. Dropped from 9pt to 8pt when 'Expected'
    // and 'Backlog' went in: at 9pt the hour columns began wrapping onto two
    // lines, which on a striped table reads as a row boundary in the wrong place.
    headStyles: { fillColor: [41, 128, 185], fontSize: 8, fontStyle: 'bold' },
    styles: { fontSize: 8 },
    // Day counts centred, hour totals right-aligned. These indices move
    // whenever a column is inserted above - 'Present + Late' at 4 pushed
    // every later column along by one, 'LOP' at 7 pushed them again, and
    // 'Expected'/'Backlog' at 13-14 now carry the hour alignment to 14.
    columnStyles: {
      2: { halign: 'center' },
      3: { halign: 'center' },
      4: { halign: 'center' },
      5: { halign: 'center' },
      6: { halign: 'center' },
      7: { halign: 'center' },
      8: { halign: 'center' },
      9: { halign: 'center' },
      10: { halign: 'right' },
      11: { halign: 'right' },
      12: { halign: 'right' },
      13: { halign: 'right' },
      14: { halign: 'right' },
    },
  });

  // Detail table — on new page if less than 40 mm remain
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const summaryEndY: number = (doc as any).lastAutoTable?.finalY ?? 48;
  const pageHeight = doc.internal.pageSize.getHeight();

  let detailStartY: number;
  if (pageHeight - summaryEndY < 40) {
    doc.addPage();
    detailStartY = 14;
  } else {
    detailStartY = summaryEndY + 12;
  }

  doc.setFontSize(13);
  doc.setFont('helvetica', 'bold');
  doc.text('Detail', 14, detailStartY - 4);

  const detailBody = rows.map(row => {
    const workDate = toYmd(row.work_date);

    const clockIn = row.clock_in_utc
      ? formatInTimeZone(new Date(row.clock_in_utc as unknown as string), TIMEZONE, 'HH:mm')
      : '—';
    const clockOut = row.clock_out_utc
      ? formatInTimeZone(new Date(row.clock_out_utc as unknown as string), TIMEZONE, 'HH:mm')
      : '—';
    const hours = row.total_minutes != null ? hm(row.total_minutes) : '—';

    const permissionMinutes = Number(row.permission_minutes ?? 0);
    const credited = creditedMinutes(
      row.total_minutes,
      permissionMinutes,
      row.required_minutes == null ? undefined : Number(row.required_minutes),
    );

    return [
      workDate,
      row.employee_name,
      row.employee_emp_id,
      clockIn,
      clockOut,
      hours,
      permissionMinutes ? hm(permissionMinutes) : '—',
      credited != null ? hm(credited) : '—',
      row.status,
      row.auth_method ?? '—',
      row.geofence_status ?? '—',
      row.work_mode === 'off_site' ? 'Off-site' : 'On-site',
      row.daily_update ?? '—',
    ];
  });

  autoTable(doc, {
    head: [[
      'Date', 'Employee', 'ID', 'In (IST)', 'Out (IST)', 'Hours',
      'Permission', 'Credited', 'Status', 'Auth', 'Geofence',
      'Work Status', 'Daily Work Update',
    ]],
    body: detailBody,
    startY: detailStartY,
    theme: 'striped',
    headStyles: { fillColor: [41, 128, 185], fontSize: 8, fontStyle: 'bold' },
    styles: { fontSize: 8 },
  });

  // ---------------------------------------------------------------------------
  // Requests not granted — its own table, after the Detail, and only when
  // there are any. An empty table under a heading reads as a fault; silence
  // when there is nothing to report does not.
  // ---------------------------------------------------------------------------
  if (unapproved.length > 0) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const detailEndY: number = (doc as any).lastAutoTable?.finalY ?? 48;
    let reqStartY: number;
    if (pageHeight - detailEndY < 40) {
      doc.addPage();
      reqStartY = 14;
    } else {
      reqStartY = detailEndY + 12;
    }

    doc.setFontSize(13);
    doc.setFont('helvetica', 'bold');
    doc.text('Requests Not Granted', 14, reqStartY - 4);

    autoTable(doc, {
      head: [[
        'Date', 'Employee', 'ID', 'Asked for', 'From', 'To', 'Minutes',
        'Outcome', 'Reason given', 'Decided by', 'Note from the reviewer',
      ]],
      body: unapproved.map(r => [
        r.on_date,
        r.name,
        r.emp_id,
        r.request_type === 'on_duty' ? 'On duty (working away)' : 'Permission (time off)',
        r.from_time ?? '—',
        r.to_time ?? '—',
        Number(r.minutes ?? 0),
        r.status === 'rejected' ? 'Refused' : 'Still waiting for a decision',
        r.reason ?? '—',
        r.reviewed_by_name ?? '—',
        r.review_notes ?? '—',
      ]),
      startY: reqStartY,
      theme: 'striped',
      headStyles: { fillColor: [192, 57, 43], fontSize: 8, fontStyle: 'bold' },
      styles: { fontSize: 8 },
    });
  }

  const totalPages = doc.getNumberOfPages();
  const footer = `Timeline: calendar ${Number(periodRow?.total_days ?? 0)} | weekly off ${Number(periodRow?.weekend_days ?? 0)} | holidays ${Number(periodRow?.festive_holidays ?? 0)} | working ${workingDays} | leave ${Number(leaveRow?.leave_days ?? 0)}`;
  const legend = 'Absent = working day with no clock-in and no approved leave.   Leave = working day formally excused by an admin.   Credited = worked + approved permission, capped at the shift length.';
  for (let i = 1; i <= totalPages; i++) {
    doc.setPage(i);
    doc.setFontSize(8);
    doc.setFont('helvetica', 'normal');
    doc.text(footer, 14, 200);
    doc.text(legend, 14, 205);
    doc.text(`Page ${i}/${totalPages}`, 280, 205, { align: 'right' });
  }

  const buffer = Buffer.from(doc.output('arraybuffer'));
  const filename =
    `attendance_${fromDate}_to_${toDate}` +
    `_total-${Number(periodRow?.total_days ?? 0)}` +
    `_working-${Number(periodRow?.total_working_days ?? 0)}` +
    `_leave-${Number(leaveRow?.leave_days ?? 0)}.pdf`;

  return new NextResponse(buffer, {
    status: 200,
    headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${filename}"`,
    },
  });
}
