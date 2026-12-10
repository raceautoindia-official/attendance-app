import nodemailer from 'nodemailer';
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
import { format } from 'date-fns';

// ---------------------------------------------------------------------------
// Two ways out, chosen by what is configured.
//
// 1. AMAZON SES API — set SES_REGION, SES_ACCESS_KEY_ID, SES_SECRET_ACCESS_KEY.
//    Preferred: it speaks HTTPS on 443, which hosting providers do not block,
//    while outbound 587/465 frequently are — and it uses ordinary IAM keys
//    rather than the separate SMTP credentials SES makes you generate.
// 2. PLAIN SMTP — SMTP_HOST/PORT/USER/PASSWORD, for any other provider (or
//    SES via its SMTP interface, if that is already set up).
//
// Both send from SMTP_FROM, which must be an identity SES has verified.
// ---------------------------------------------------------------------------

const FROM = process.env.SMTP_FROM ?? 'noreply@company.com';

const SES_REGION = process.env.SES_REGION?.trim();
const SES_KEY = process.env.SES_ACCESS_KEY_ID?.trim();
const SES_SECRET = process.env.SES_SECRET_ACCESS_KEY?.trim();

/** True when the SES API is fully configured. */
export function usingSesApi(): boolean {
  return !!(SES_REGION && SES_KEY && SES_SECRET);
}

// Created once and reused; the SDK keeps its own connection pool.
const ses = usingSesApi()
  ? new SESv2Client({
      region: SES_REGION,
      credentials: { accessKeyId: SES_KEY!, secretAccessKey: SES_SECRET! },
    })
  : null;

const transporter = nodemailer.createTransport({
  host: process.env.SMTP_HOST,
  port: Number(process.env.SMTP_PORT) || 587,
  secure: Number(process.env.SMTP_PORT) === 465, // true only for port 465
  auth: {
    user: process.env.SMTP_USER,
    pass: process.env.SMTP_PASSWORD,
  },
});

// ---------------------------------------------------------------------------
// Internal send helper — all errors are caught and logged so that email
// failures never propagate to the caller and never break clock-in/out.
// ---------------------------------------------------------------------------

// Say it once, not once per email. Every alert in this file routes through
// send(), so an unconfigured server would otherwise print the same line for
// every late arrival, every off-site refusal and every auto clock-out.
let warnedUnconfigured = false;

async function send(
  to: string,
  subject: string,
  html: string,
): Promise<boolean> {
  // NOTHING IS CONFIGURED. Worth its own message: without it the failure
  // surfaced as whatever nodemailer says about an undefined host ("getaddrinfo
  // ENOTFOUND undefined"), which reads like a network fault rather than a
  // setting nobody has filled in. Every alert this app sends — late arrivals,
  // off-site refusals, auto clock-outs, PIN resets — is silently going nowhere
  // until one of these is set.
  if (!ses && !process.env.SMTP_HOST) {
    if (!warnedUnconfigured) {
      warnedUnconfigured = true;
      console.error(
        '[mailer] NO EMAIL IS CONFIGURED — nothing this app tries to send will arrive.\n'
        + '         Set either SES_REGION + SES_ACCESS_KEY_ID + SES_SECRET_ACCESS_KEY,\n'
        + '         or SMTP_HOST + SMTP_PORT + SMTP_USER + SMTP_PASSWORD,\n'
        + '         plus SMTP_FROM (a verified sender address).\n'
        + '         Check it with: node scripts/check-smtp.js you@example.com',
      );
    }
    console.error(`[mailer] dropped (no transport): "${subject}" -> ${to}`);
    return false;
  }

  try {
    if (ses) {
      await ses.send(new SendEmailCommand({
        FromEmailAddress: FROM,
        Destination: { ToAddresses: [to] },
        Content: {
          Simple: {
            Subject: { Data: subject, Charset: 'UTF-8' },
            Body: { Html: { Data: html, Charset: 'UTF-8' } },
          },
        },
      }));
    } else {
      await transporter.sendMail({ from: FROM, to, subject, html });
    }
    return true;
  } catch (err) {
    console.error('[mailer] Failed to send email:', {
      to,
      subject,
      error: (err as Error).message,
    });
    return false;
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Notify an admin that an employee clocked in late.
 * Fails silently — never throws.
 */
export async function sendLateAlert(
  adminEmail: string,
  employeeName: string,
  clockInTime: Date,
): Promise<void> {
  const timeStr = format(clockInTime, 'hh:mm a');
  const dateStr = format(clockInTime, 'dd MMM yyyy');

  await send(
    adminEmail,
    `Late Arrival: ${employeeName}`,
    `
      <p>Hi,</p>
      <p>
        <strong>${employeeName}</strong> clocked in late at
        <strong>${timeStr}</strong> on <strong>${dateStr}</strong>.
      </p>
      <p>This is an automated notification from the Attendance System.</p>
    `,
  );
}

/**
 * Notify an admin that an employee is absent.
 * Fails silently — never throws.
 */
export async function sendAbsentAlert(
  adminEmail: string,
  employeeName: string,
  date: Date,
): Promise<void> {
  const dateStr = format(date, 'dd MMM yyyy');

  await send(
    adminEmail,
    `Absent: ${employeeName} — ${dateStr}`,
    `
      <p>Hi,</p>
      <p>
        <strong>${employeeName}</strong> has not clocked in and is marked
        <strong>absent</strong> for <strong>${dateStr}</strong>.
      </p>
      <p>This is an automated notification from the Attendance System.</p>
    `,
  );
}

export interface DailySummaryData {
  present: number;
  absent: number;
  late: number;
  date: Date;
}

export interface LiveTrackingAlertData {
  employeeName: string;
  empId: string;
  reason: 'stale_ping' | 'manual_stop';
  detectedAt: Date;
  sessionId: number;
}

/**
 * Send a daily attendance summary to an admin.
 * Fails silently — never throws.
 */
export async function sendDailySummary(
  adminEmail: string,
  summary: DailySummaryData,
): Promise<void> {
  const dateStr = format(summary.date, 'EEEE, dd MMM yyyy');
  const total = summary.present + summary.absent + summary.late;

  await send(
    adminEmail,
    `Daily Attendance Summary — ${dateStr}`,
    `
      <p>Hi,</p>
      <p>Here is the attendance summary for <strong>${dateStr}</strong>:</p>
      <table cellpadding="6" style="border-collapse:collapse;">
        <thead>
          <tr style="background:#f3f4f6;">
            <th style="border:1px solid #e5e7eb;text-align:left;">Status</th>
            <th style="border:1px solid #e5e7eb;text-align:right;">Count</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td style="border:1px solid #e5e7eb;">Present (on time)</td>
            <td style="border:1px solid #e5e7eb;text-align:right;">${summary.present}</td>
          </tr>
          <tr>
            <td style="border:1px solid #e5e7eb;">Late</td>
            <td style="border:1px solid #e5e7eb;text-align:right;">${summary.late}</td>
          </tr>
          <tr>
            <td style="border:1px solid #e5e7eb;">Absent</td>
            <td style="border:1px solid #e5e7eb;text-align:right;">${summary.absent}</td>
          </tr>
          <tr style="font-weight:bold;">
            <td style="border:1px solid #e5e7eb;">Total employees</td>
            <td style="border:1px solid #e5e7eb;text-align:right;">${total}</td>
          </tr>
        </tbody>
      </table>
      <p>This is an automated notification from the Attendance System.</p>
    `,
  );
}

/**
 * Notify an admin when live tracking was interrupted or manually stopped.
 * Fails silently — never throws.
 */
export async function sendLiveTrackingAlert(
  adminEmail: string,
  payload: LiveTrackingAlertData,
): Promise<void> {
  const detectedAtStr = format(payload.detectedAt, 'dd MMM yyyy, hh:mm a');
  const reasonText =
    payload.reason === 'stale_ping'
      ? 'Location signal lost (no tracking updates received)'
      : 'Employee manually stopped live tracking';

  await send(
    adminEmail,
    `Live Tracking Alert: ${payload.employeeName} (${payload.empId})`,
    `
      <p>Hi,</p>
      <p><strong>Live tracking alert</strong> was triggered.</p>
      <ul>
        <li><strong>Employee:</strong> ${payload.employeeName} (${payload.empId})</li>
        <li><strong>Reason:</strong> ${reasonText}</li>
        <li><strong>Detected At:</strong> ${detectedAtStr}</li>
        <li><strong>Session ID:</strong> ${payload.sessionId}</li>
      </ul>
      <p>Please review attendance and live tracking logs for this employee.</p>
    `,
  );
}

// ---------------------------------------------------------------------------
// A request is waiting for an admin's decision
// ---------------------------------------------------------------------------

export interface PermissionRequestData {
  employeeName: string;
  empId: string;
  requestType: 'permission' | 'on_duty';
  date: string;
  startTime: string;
  endTime: string;
  minutes: number;
  reason: string | null;
}

/**
 * Tell an admin a request needs approving. On-duty especially matters: until it
 * is approved the geofence will still clock the employee out when they leave.
 * Fails silently — never throws.
 */
export async function sendPermissionRequestAlert(
  adminEmail: string,
  payload: PermissionRequestData,
): Promise<void> {
  const onDuty = payload.requestType === 'on_duty';
  const label = onDuty ? 'On-Duty (work outside the office)' : 'Permission (time off)';
  const hours = `${Math.floor(payload.minutes / 60)}h ${payload.minutes % 60}m`;

  await send(
    adminEmail,
    `${onDuty ? 'On-Duty' : 'Permission'} request awaiting approval: ${payload.employeeName} (${payload.empId})`,
    `
      <p>Hi,</p>
      <p><strong>${payload.employeeName} (${payload.empId})</strong> has requested
      <strong>${label}</strong> and is waiting for your approval.</p>
      <ul>
        <li><strong>Date:</strong> ${payload.date}</li>
        <li><strong>Time:</strong> ${payload.startTime.slice(0, 5)} – ${payload.endTime.slice(0, 5)} (${hours})</li>
        <li><strong>Reason:</strong> ${payload.reason ?? '—'}</li>
      </ul>
      ${onDuty
        ? `<p><strong>Until this is approved, leaving the work site will automatically
           clock them out.</strong> Approving it keeps them clocked in while they are away
           on official work.</p>`
        : `<p>Approved permission hours top their day's total back up to the shift length.</p>`}
      <p>Open the Permissions page to approve or reject it.</p>
    `,
  );
}

// ---------------------------------------------------------------------------
// Geofence auto clock-out alert
// ---------------------------------------------------------------------------

export interface GeofenceAutoClockoutData {
  employeeName: string;
  empId: string;
  locationName: string | null;
  minutesOutside: number;
  detectedAt: Date;
}

export async function sendGeofenceAutoClockoutAlert(
  adminEmail: string,
  payload: GeofenceAutoClockoutData,
): Promise<void> {
  const detectedAtStr = format(payload.detectedAt, 'dd MMM yyyy, hh:mm a');
  await send(
    adminEmail,
    `Geofence Alert: ${payload.employeeName} (${payload.empId}) auto clocked out`,
    `
      <p>Hi,</p>
      <p><strong>${payload.employeeName} (${payload.empId})</strong> stayed outside
      ${payload.locationName ? `<strong>${payload.locationName}</strong>` : 'their work location'}
      for over ${payload.minutesOutside} minutes while clocked in, and has been
      <strong>automatically clocked out</strong>.</p>
      <ul>
        <li><strong>Detected At:</strong> ${detectedAtStr}</li>
      </ul>
      <p>Please review their attendance and tracking history.</p>
    `,
  );
}

// ---------------------------------------------------------------------------
// Clocked in from outside the work site, with a reason
// ---------------------------------------------------------------------------

interface OutOfFenceClockInData {
  employeeName: string;
  empId: string;
  locationName: string | null;
  /** How far outside the fence they were, in metres. */
  distanceM: number | null;
  radiusM: number;
  /** The fix's own reported accuracy, when the phone sent one. A refusal at
   *  60 m on a fix accurate to ±80 m is a different conversation from one at
   *  4 km, and the admin should not have to guess which they are having. */
  accuracyM: number | null;
  /** True when the fence had already ended this day once — they are trying to
   *  get back on the clock from where it clocked them out. */
  afterFenceClosure: boolean;
  latitude: number;
  longitude: number;
  attemptedAt: Date;
}

/**
 * An employee tried to clock in away from their work site and was REFUSED.
 *
 * This used to announce the opposite — that the fence had been waived because
 * the employee typed a reason. There is no waiver any more, so the alert now
 * reports the attempt: somebody is not at work, believes they should be on the
 * clock, and cannot be. The admin hears it the same morning rather than finding
 * an unexplained missing day later.
 *
 * The map link is included because "outside the fence" means nothing without
 * knowing whether they were 40 metres away or in another town — and the fix
 * accuracy is there because the first one is sometimes just a bad GPS reading.
 */
export async function sendOutOfFenceClockInAlert(
  adminEmail: string,
  payload: OutOfFenceClockInData,
): Promise<void> {
  const at = format(payload.attemptedAt, 'dd MMM yyyy, hh:mm a');
  const away = payload.distanceM != null ? `${payload.distanceM} m away` : 'outside the fence';
  await send(
    adminEmail,
    `Clock-in refused (off-site): ${payload.employeeName} (${payload.empId})`,
    `
      <p>Hi,</p>
      <p><strong>${payload.employeeName} (${payload.empId})</strong> tried to clock in
      <strong>${away}</strong> from
      ${payload.locationName ? `<strong>${payload.locationName}</strong>` : 'their work location'}
      (fence is ${payload.radiusM} m). <strong>They were refused</strong> — they are not
      on the clock.</p>
      ${payload.afterFenceClosure
        ? '<p>This was after the fence had already ended their day for leaving the site.</p>'
        : ''}
      <ul>
        <li><strong>Tried at:</strong> ${at}</li>
        <li><strong>Where:</strong>
          <a href="https://www.google.com/maps?q=${payload.latitude},${payload.longitude}">
            ${payload.latitude.toFixed(6)}, ${payload.longitude.toFixed(6)}
          </a></li>
        ${payload.accuracyM != null
          ? `<li><strong>Fix accuracy:</strong> ±${Math.round(payload.accuracyM)} m</li>`
          : ''}
      </ul>
      <p>If they are genuinely working away today, approve an <strong>on-duty</strong>
      request for them — that is the only thing that lets a clock-in through from
      outside the site.</p>
      <p style="color:#64748b;font-size:13px">Sent once per person per day, however many
      times they try.</p>
    `,
  );
}

// ---------------------------------------------------------------------------
// PIN reset link
// ---------------------------------------------------------------------------

interface PasswordResetData {
  employeeName: string;
  link: string;
  expiresMinutes: number;
}

/**
 * The reset link itself. Unlike every other mail in this file, a FAILURE here
 * matters to the person waiting: the caller catches it and still answers
 * neutrally (so this cannot become an account oracle), but the error reaches
 * the log rather than being lost, and the forgot-password route refuses
 * outright when SMTP is unconfigured instead of pretending to send.
 */
export async function sendPasswordResetEmail(
  to: string,
  payload: PasswordResetData,
): Promise<void> {
  await send(
    to,
    'Reset your Attendance PIN',
    `
      <p>Hi ${payload.employeeName},</p>
      <p>Someone asked to reset the PIN for your Attendance account. Tap the
      button below to choose a new one. The link works once and expires in
      <strong>${payload.expiresMinutes} minutes</strong>.</p>
      <p style="margin:22px 0">
        <a href="${payload.link}"
           style="background:#2563eb;color:#fff;padding:12px 20px;border-radius:8px;
                  text-decoration:none;font-weight:600;display:inline-block">
          Set a new PIN
        </a>
      </p>
      <p style="font-size:13px;color:#475569">
        If the button does not work, copy this into your browser:<br/>
        <span style="word-break:break-all">${payload.link}</span>
      </p>
      <p style="font-size:13px;color:#475569">
        If you did not ask for this, you can ignore this email — your PIN stays
        as it is, and the link expires on its own.
      </p>
    `,
  );
}

// ---------------------------------------------------------------------------
// Month-end summary
// ---------------------------------------------------------------------------

export interface MonthEndRow {
  name: string;
  emp_id: string;
  required_display: string;
  worked_display: string;
  net_display: string;
  short: boolean;
}

export interface MonthEndData {
  month_label: string;
  closed: boolean;
  closed_by: string | null;
  employees: number;
  required_display: string;
  worked_display: string;
  exceptions: { critical: number; warning: number; info: number };
  rows: MonthEndRow[];
  checksum: string;
  app_url: string | null;
}

/**
 * The month's hours, to whoever signs them off.
 *
 * Leads with whether the month is closed, because that decides whether the
 * figures below can still move. Only the people who are short are listed: a
 * table of everybody is skimmed, and the point of the mail is the exceptions.
 *
 * Fails silently like every other mail here — a summary that did not send must
 * never break a cron run.
 */
export async function sendMonthEndSummary(
  adminEmail: string,
  data: MonthEndData,
): Promise<void> {
  const shortRows = data.rows.filter(r => r.short);
  const rowsHtml = shortRows.length
    ? shortRows.map(r => `
        <tr>
          <td style="border:1px solid #e5e7eb;">${r.name} <span style="color:#6b7280;">${r.emp_id}</span></td>
          <td style="border:1px solid #e5e7eb;text-align:right;">${r.required_display}</td>
          <td style="border:1px solid #e5e7eb;text-align:right;">${r.worked_display}</td>
          <td style="border:1px solid #e5e7eb;text-align:right;color:#b45309;font-weight:600;">${r.net_display}</td>
        </tr>`).join('')
    : `<tr><td colspan="4" style="border:1px solid #e5e7eb;color:#047857;">
         Nobody finished the month short.
       </td></tr>`;

  const status = data.closed
    ? `<p style="background:#ecfdf5;border-left:4px solid #047857;padding:10px;">
         <strong>Closed.</strong> These figures are final${data.closed_by ? `, signed off by ${data.closed_by}` : ''}.
       </p>`
    : `<p style="background:#fffbeb;border-left:4px solid #b45309;padding:10px;">
         <strong>Not closed.</strong> These figures can still change. Review and close
         the month before paying from them.
       </p>`;

  await send(
    adminEmail,
    `Working hours — ${data.month_label}${data.closed ? '' : ' (not yet closed)'}`,
    `
      <p>Hi,</p>
      <p>Working hours for <strong>${data.month_label}</strong>, across ${data.employees} employees.</p>
      ${status}
      <p>
        Required <strong>${data.required_display}</strong> &middot;
        Worked <strong>${data.worked_display}</strong>
      </p>
      <p>
        Needing a decision:
        <strong>${data.exceptions.critical}</strong> to fix,
        <strong>${data.exceptions.warning}</strong> worth checking,
        ${data.exceptions.info} for information.
      </p>
      <h3 style="margin-bottom:6px;">Short for the month</h3>
      <table cellpadding="6" style="border-collapse:collapse;font-size:14px;">
        <thead>
          <tr style="background:#f3f4f6;">
            <th style="border:1px solid #e5e7eb;text-align:left;">Employee</th>
            <th style="border:1px solid #e5e7eb;text-align:right;">Required</th>
            <th style="border:1px solid #e5e7eb;text-align:right;">Worked</th>
            <th style="border:1px solid #e5e7eb;text-align:right;">Net</th>
          </tr>
        </thead>
        <tbody>${rowsHtml}</tbody>
      </table>
      ${data.app_url ? `<p><a href="${data.app_url}/review">Open Month Review</a></p>` : ''}
      <p style="color:#6b7280;font-size:12px;">
        Checksum ${data.checksum.slice(0, 16)}… &mdash; the full pack reproduces this
        for the same figures.
      </p>
      <p style="color:#6b7280;font-size:12px;">Automated message from the Attendance System.</p>
    `,
  );
}

// ---------------------------------------------------------------------------
// Alert digest
// ---------------------------------------------------------------------------

export interface AlertDigestRow {
  severity: 'critical' | 'warning' | 'info';
  who: string | null;
  title: string;
  body: string;
}

export interface AlertDigestData {
  recipientName: string;
  rows: AlertDigestRow[];
  inboxUrl: string;
}

/**
 * One email a day listing what is open, grouped by how much it matters.
 *
 * Returns whether it was handed to a transport, because the caller writes a
 * delivery row and must not claim to have sent mail that was dropped.
 *
 * No per-alert emails anywhere in this app, deliberately: a message per event
 * is how a mail rule gets written, and after that nobody reads any of them.
 */
export async function sendAlertDigestEmail(
  to: string,
  payload: AlertDigestData,
): Promise<boolean> {
  const TONE: Record<AlertDigestRow['severity'], { label: string; colour: string }> = {
    critical: { label: 'Needs fixing', colour: '#dc2626' },
    warning: { label: 'Worth checking', colour: '#d97706' },
    info: { label: 'For information', colour: '#64748b' },
  };

  const group = (severity: AlertDigestRow['severity']) => {
    const items = payload.rows.filter(r => r.severity === severity);
    if (items.length === 0) return '';
    const tone = TONE[severity];
    return `
      <p style="margin:18px 0 6px;font-size:13px;font-weight:600;color:${tone.colour}">
        ${tone.label} (${items.length})
      </p>
      <table style="width:100%;border-collapse:collapse">
        ${items.map(r => `
          <tr>
            <td style="padding:8px 0;border-top:1px solid #e2e8f0;font-size:14px;color:#0f172a">
              <strong>${r.who ? `${r.who}: ` : ''}${r.title}</strong><br/>
              <span style="font-size:13px;color:#475569">${r.body}</span>
            </td>
          </tr>`).join('')}
      </table>`;
  };

  const count = payload.rows.length;
  return send(
    to,
    `${count} thing${count === 1 ? '' : 's'} need attention`,
    `
      <p>Hi ${payload.recipientName.split(' ')[0]},</p>
      <p>${count} thing${count === 1 ? '' : 's'} need attention this morning.</p>
      ${group('critical')}
      ${group('warning')}
      ${group('info')}
      <p style="margin:22px 0">
        <a href="${payload.inboxUrl}"
           style="background:#2563eb;color:#fff;padding:12px 20px;border-radius:8px;
                  text-decoration:none;font-weight:600;display:inline-block">
          Open the queue
        </a>
      </p>
      <p style="font-size:13px;color:#475569">
        Each one can be acknowledged with a note, or snoozed. Alerts clear
        themselves when the fact behind them changes, so there is nothing to
        tidy up after a correction.
      </p>
    `,
  );
}

// ---------------------------------------------------------------------------
// The morning roll call
// ---------------------------------------------------------------------------

export interface MorningRollCallData {
  /** The work date, already formatted in IST by the caller. */
  dateLabel: string;
  /** IST wall clock the counts were taken at, "HH:mm". */
  asOf: string;
  clockedIn: number;
  notIn: number;
  /** Names of the people who have not clocked in. */
  missingNames: string[];
}

/**
 * Who has clocked in this morning and who has not, to one admin.
 *
 * Returns whether it was accepted for delivery, unlike the older alerts that
 * return void: the caller releases its once-a-day claim when nothing got out,
 * so a mail transport that was down at ten and fixed at half past still sends
 * today's roll call rather than skipping the day in silence.
 */
export async function sendMorningRollCall(
  adminEmail: string,
  data: MorningRollCallData,
): Promise<boolean> {
  const total = data.clockedIn + data.notIn;
  // Employee names come from the database, so they are as trustworthy as
  // whoever typed them in. Escaped because this is HTML, not because anyone is
  // expected to have put a tag in their name.
  const esc = (s: string) => s
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

  const missingBlock = data.missingNames.length
    ? `<p style="margin:16px 0 4px;"><strong>Not clocked in yet (${data.notIn}):</strong></p>
       <ul style="margin:4px 0 0;padding-left:20px;">
         ${data.missingNames.map(n => `<li>${esc(n)}</li>`).join('')}
       </ul>`
    : `<p style="margin:16px 0 0;">Everybody expected in today has clocked in.</p>`;

  return send(
    adminEmail,
    `Attendance roll call — ${data.dateLabel}`,
    `
      <p>Good morning,</p>
      <p>Attendance for <strong>${data.dateLabel}</strong>, as at ${data.asOf}:</p>
      <table cellpadding="6" style="border-collapse:collapse;">
        <tbody>
          <tr>
            <td style="border:1px solid #e5e7eb;">Clocked in</td>
            <td style="border:1px solid #e5e7eb;text-align:right;"><strong>${data.clockedIn}</strong></td>
          </tr>
          <tr>
            <td style="border:1px solid #e5e7eb;">Not clocked in yet</td>
            <td style="border:1px solid #e5e7eb;text-align:right;"><strong>${data.notIn}</strong></td>
          </tr>
          <tr>
            <td style="border:1px solid #e5e7eb;">Expected in today</td>
            <td style="border:1px solid #e5e7eb;text-align:right;">${total}</td>
          </tr>
        </tbody>
      </table>
      ${missingBlock}
      <p style="margin-top:16px;color:#6b7280;font-size:13px;">
        Anyone on leave, on a weekly off or on a company holiday is not counted
        as expected. This is a snapshot of the morning, not the final record —
        somebody listed here may still arrive.
      </p>
    `,
  );
}
