#!/usr/bin/env node
/**
 * Staff KYC — is it set up, where do the files go, and whose papers are missing?
 *
 *   node scripts/check-kyc.js
 *
 * Reads the database on its own (.env.local, then .env) and only ever SELECTs.
 * Nothing is changed by running it, at any hour, as often as you like.
 *
 * SAFE TO PASTE
 * -------------
 * It never reads an Aadhaar number, a PAN number or an account number — only
 * whether each field is filled, as yes or no. The whole point of this file is
 * to be run and its output shown to somebody, and output you have to redact
 * before sharing is output nobody shares. The numbers are on the Employees
 * screen for whoever is allowed to see them.
 *
 * WHY IT EXISTS
 * -------------
 * Entering KYC is already built — Employees, expand a person, then the bank
 * and identity fields and the document upload beside them. Two things can
 * stop it working, and neither says so on screen until somebody has already
 * tried to upload forty people's papers:
 *
 *   1. A MISSING MIGRATION. The documents table and the S3 columns are two
 *      separate hand-run migrations. Without them the screen errors rather
 *      than explaining itself.
 *
 *   2. A BUCKET THAT REFUSES THE FILES. When S3_BUCKET is set, the app sends
 *      documents to the bucket and does NOT fall back to the database. If the
 *      credentials are stale the upload fails every time. This installation
 *      lets S3 borrow the SES credentials when its own are unset, and the SES
 *      key has been rejected before now — so that is the first thing to check,
 *      not the last.
 *
 * WHOSE PAPERS ARE MISSING: this reports the BASELINE identity set only — PAN
 * card, Aadhaar card, bank proof. It deliberately does not re-derive the
 * policy-driven requirements (PF applicable, ESI applicable, and so on):
 * lib/documentCompliance.ts owns that rule and the Documents screen shows it.
 * One rule, one place. A second copy here would eventually disagree with the
 * screen, and then nobody would know which to believe.
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..');

// Deployments differ: a local checkout uses .env.local, the production server
// uses .env. First file wins per key, so .env.local still overrides .env.
for (const envName of ['.env.local', '.env']) {
  const p = path.join(ROOT, envName);
  if (!fs.existsSync(p)) continue;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Za-z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2].replace(/^["'](.*)["']$/, '$1');
  }
}

// Guarded, because the failure otherwise arrives as a module-resolution stack
// trace with the word MODULE_NOT_FOUND in it, which reads like a fault in this
// script rather than "you are in a checkout where nobody has run npm install".
let mysql;
try {
  mysql = require(path.join(ROOT, 'node_modules/mysql2/promise'));
} catch {
  console.error('This needs the app\'s packages, which are not installed here.');
  console.error('Run it on the server, in the folder the app runs from.');
  process.exit(1);
}

/** The three papers that make up identity KYC, in the order people ask for them. */
const KYC_DOCS = [
  ['pan_card', 'PAN card'],
  ['aadhaar_card', 'Aadhaar card'],
  ['bank_proof', 'Bank proof'],
];

function head(title) {
  console.log('');
  console.log(title);
  console.log('-'.repeat(title.length));
}

/** Pad a grid of strings into aligned columns. */
function grid(rows) {
  if (!rows.length) return;
  const width = rows[0].map(
    (_, i) => Math.max(...rows.map(r => String(r[i] === undefined || r[i] === null ? '' : r[i]).length)),
  );
  for (const r of rows) {
    const line = r
      .map((cell, i) => String(cell === undefined || cell === null ? '' : cell).padEnd(width[i]))
      .join('  ');
    console.log(line.replace(/\s+$/, ''));
  }
}

async function one(c, sql, params) {
  const [rows] = await c.query(sql, params || []);
  return rows[0] || {};
}

async function all(c, sql, params) {
  const [rows] = await c.query(sql, params || []);
  return rows;
}

async function hasColumn(c, tableName, column) {
  const r = await one(
    c,
    'SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.COLUMNS ' +
      'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?',
    [tableName, column],
  );
  return Number(r.n) > 0;
}

async function hasTable(c, tableName) {
  const r = await one(
    c,
    'SELECT COUNT(*) AS n FROM INFORMATION_SCHEMA.TABLES ' +
      'WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
    [tableName],
  );
  return Number(r.n) > 0;
}

/**
 * Does the bucket actually accept us?
 *
 * Mirrors lib/documentStorage.ts exactly, including its fallback to the SES
 * credentials — if this script read different variables than the app does, a
 * pass here would mean nothing.
 */
async function checkBucket() {
  const bucket = (process.env.S3_BUCKET || '').trim();
  const region = (process.env.S3_REGION || process.env.SES_REGION || '').trim();
  const keyId = (process.env.S3_ACCESS_KEY_ID || process.env.SES_ACCESS_KEY_ID || '').trim();
  const secret = (process.env.S3_SECRET_ACCESS_KEY || process.env.SES_SECRET_ACCESS_KEY || '').trim();

  // Which variable supplied each value, so "it is using the mail key" is
  // visible without anybody printing a key. The VALUES are never shown.
  const keyFrom = (process.env.S3_ACCESS_KEY_ID || '').trim() ? 'S3_ACCESS_KEY_ID'
    : (process.env.SES_ACCESS_KEY_ID || '').trim() ? 'SES_ACCESS_KEY_ID (borrowed from email)'
    : 'not set';

  const configured = Boolean(bucket && region && keyId && secret);
  if (!configured) {
    return {
      configured: false,
      bucket, region, keyFrom,
      ok: null,
      detail: 'No bucket configured, so documents are stored in the database. '
        + 'That works; the limit is 3 MB a file.',
    };
  }

  let S3;
  try {
    S3 = require(path.join(ROOT, 'node_modules/@aws-sdk/client-s3'));
  } catch {
    return {
      configured: true, bucket, region, keyFrom, ok: null,
      detail: 'Could not load the S3 library here, so the bucket was not contacted. '
        + 'Run this on the server, where the app\'s packages are installed.',
    };
  }

  try {
    const client = new S3.S3Client({
      region,
      credentials: { accessKeyId: keyId, secretAccessKey: secret },
    });
    await client.send(new S3.HeadBucketCommand({ Bucket: bucket }));
    return {
      configured: true, bucket, region, keyFrom, ok: true,
      detail: 'The bucket answered and accepted these credentials.',
    };
  } catch (err) {
    const name = (err && (err.name || err.Code)) || '';
    const status = (err && err.$metadata && err.$metadata.httpStatusCode) || 0;
    const msg = (err && (err.message || err.name)) || String(err);

    // NOT every failure here means uploads are broken, and saying so would send
    // somebody chasing a fault that is not there.
    //
    // HeadBucket needs permission to LIST the bucket. A key allowed only to
    // put and get objects - which is the correct, narrow permission for this
    // job - is refused here with 403 while uploads work perfectly. So a
    // refusal of PERMISSION is reported as a pass with a caveat, and only a
    // refusal of the CREDENTIALS THEMSELVES is reported as a failure.
    const badCredentials = [
      'InvalidAccessKeyId', 'SignatureDoesNotMatch', 'ExpiredToken',
      'InvalidToken', 'UnrecognizedClientException', 'AuthFailure',
      'InvalidClientTokenId', 'TokenRefreshRequired', 'CredentialsProviderError',
    ].indexOf(name) >= 0 || /security token.*invalid|access key.*does not exist/i.test(msg);

    if (badCredentials) {
      return { configured: true, bucket, region, keyFrom, ok: false, detail: msg };
    }
    if (name === 'NoSuchBucket' || status === 404) {
      return {
        configured: true, bucket, region, keyFrom, ok: false,
        detail: 'No bucket of that name in that region (' + msg + '). Check S3_BUCKET and S3_REGION.',
      };
    }
    if (status === 403 || name === 'AccessDenied' || name === 'Forbidden') {
      return {
        configured: true, bucket, region, keyFrom, ok: true,
        detail: 'The credentials were accepted. This key is not allowed to list the '
          + 'bucket, which is normal and does not stop uploads - so this check cannot '
          + 'prove more than that. Upload one document to be certain.',
      };
    }
    return { configured: true, bucket, region, keyFrom, ok: false, detail: msg };
  }
}

async function main() {
  const c = await mysql.createConnection({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT) || 3306,
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
  });

  console.log('Staff KYC - setup, storage, and whose papers are missing');
  console.log('database: ' + process.env.DB_NAME);
  console.log('No identity number is read or printed by this check.');

  // -------------------------------------------------------------------------
  head('1. Can KYC be entered at all');

  const docsTable = await hasTable(c, 'employee_documents');
  const idFields = await hasColumn(c, 'employees', 'aadhaar_number');
  const s3Cols = docsTable
    ? (await hasColumn(c, 'employee_documents', 'storage'))
      && (await hasColumn(c, 'employee_documents', 's3_key'))
    : false;

  grid([
    ['WHAT', 'STATE', 'IF MISSING, RUN'],
    ['Documents table', docsTable ? 'present' : 'MISSING',
      docsTable ? '' : 'database/migrations/2026-07-23_add_employee_details_documents_leave_quotas.sql'],
    ['Bank / PAN / Aadhaar fields', idFields ? 'present' : 'MISSING',
      idFields ? '' : 'database/migrations/2026-07-23_add_employee_details_documents_leave_quotas.sql'],
    ['S3 columns on documents', s3Cols ? 'present' : 'MISSING',
      s3Cols ? '' : 'database/migrations/2026-10-07_documents_s3.sql'],
  ]);

  if (!docsTable || !idFields || !s3Cols) {
    console.log('');
    console.log('  Check first, then apply only what is MISSING:');
    console.log('    database/migrations/check-status.sql  (read-only, changes nothing)');
  }

  if (!docsTable) {
    console.log('');
    console.log('  Without the documents table there is nothing further to report.');
    await c.end();
    return;
  }

  // -------------------------------------------------------------------------
  head('2. Where the uploaded files go');

  const store = await checkBucket();
  if (!store.configured) {
    console.log('  Storage:     the database (no S3_BUCKET set)');
    console.log('  Size limit:  3 MB a file');
    console.log('  ' + store.detail);
  } else {
    console.log('  Storage:     S3 bucket ' + store.bucket + ' in ' + store.region);
    console.log('  Credentials: ' + store.keyFrom);
    console.log('  Size limit:  15 MB a file');
    if (store.ok === true) {
      console.log('  Bucket:      OK - ' + store.detail);
    } else if (store.ok === false) {
      console.log('  Bucket:      FAILED - ' + store.detail);
      console.log('');
      console.log('  EVERY upload will fail while this is the answer. With a bucket set the');
      console.log('  app does not fall back to the database - it sends the file to the bucket');
      console.log('  and reports whatever the bucket said.');
      if (store.keyFrom.indexOf('SES') === 0) {
        console.log('  It is using the EMAIL credentials, which have been rejected before.');
        console.log('  Either give S3 its own working key, or remove S3_BUCKET to go back to');
        console.log('  storing documents in the database.');
      }
    } else {
      console.log('  Bucket:      not contacted - ' + store.detail);
    }
  }

  // -------------------------------------------------------------------------
  head('3. What is on file now');

  const totals = await one(c, `
    SELECT COUNT(*) AS docs, COUNT(DISTINCT d.employee_id) AS people
      FROM employee_documents d
      JOIN employees e ON e.id = d.employee_id AND e.is_active = TRUE`);
  const staff = await one(c, 'SELECT COUNT(*) AS n FROM employees WHERE is_active = TRUE');

  console.log('  Active staff:            ' + Number(staff.n));
  console.log('  Documents on file:       ' + Number(totals.docs));
  console.log('  Staff with any document: ' + Number(totals.people)
    + ' of ' + Number(staff.n));

  const byType = await all(c, `
    SELECT d.doc_type, COUNT(*) AS n
      FROM employee_documents d
      JOIN employees e ON e.id = d.employee_id AND e.is_active = TRUE
     GROUP BY d.doc_type
     ORDER BY n DESC`);
  if (byType.length) {
    console.log('');
    grid([['TYPE', 'COUNT']].concat(byType.map(r => [r.doc_type, Number(r.n)])));
  }

  // -------------------------------------------------------------------------
  head('4. Who is missing their identity KYC');

  // The three papers, plus whether the typed fields are filled. Presence only -
  // no value is selected, so nothing here can leak a number.
  const rows = await all(c, `
    SELECT e.emp_id, e.name,
           (e.pan_number     IS NOT NULL AND e.pan_number     <> '') AS has_pan_no,
           (e.aadhaar_number IS NOT NULL AND e.aadhaar_number <> '') AS has_aadhaar_no,
           (e.bank_account_number IS NOT NULL AND e.bank_account_number <> ''
            AND e.bank_ifsc  IS NOT NULL AND e.bank_ifsc      <> '') AS has_bank,
           SUM(d.doc_type = 'pan_card')     AS pan_doc,
           SUM(d.doc_type = 'aadhaar_card') AS aadhaar_doc,
           SUM(d.doc_type = 'bank_proof')   AS bank_doc
      FROM employees e
      LEFT JOIN employee_documents d ON d.employee_id = e.id
     WHERE e.is_active = TRUE
     GROUP BY e.id, e.emp_id, e.name,
              e.pan_number, e.aadhaar_number, e.bank_account_number, e.bank_ifsc
     ORDER BY (COALESCE(SUM(d.doc_type = 'pan_card'), 0) > 0)
            + (COALESCE(SUM(d.doc_type = 'aadhaar_card'), 0) > 0)
            + (COALESCE(SUM(d.doc_type = 'bank_proof'), 0) > 0) ASC,
              e.name ASC`);

  const yn = v => (Number(v) > 0 ? 'yes' : '-');
  const table = [['EMP ID', 'NAME', 'PAN no', 'PAN copy', 'AADHAAR no', 'AADHAAR copy', 'BANK no', 'BANK proof']];
  let complete = 0;
  for (const r of rows) {
    const done = Number(r.pan_doc) > 0 && Number(r.aadhaar_doc) > 0 && Number(r.bank_doc) > 0
      && Number(r.has_pan_no) > 0 && Number(r.has_aadhaar_no) > 0 && Number(r.has_bank) > 0;
    if (done) complete++;
    table.push([
      r.emp_id, r.name,
      yn(r.has_pan_no), yn(r.pan_doc),
      yn(r.has_aadhaar_no), yn(r.aadhaar_doc),
      yn(r.has_bank), yn(r.bank_doc),
    ]);
  }
  grid(table);
  console.log('');
  console.log('  Complete on all six: ' + complete + ' of ' + rows.length);
  console.log('  Least complete first, so the top of this list is where to start.');
  console.log('  The policy-driven requirements (PF, ESI and so on) are on the');
  console.log('  Documents screen: Employees > Documents.');

  // -------------------------------------------------------------------------
  head('In one line');

  if (!s3Cols || !idFields) {
    console.log('  A migration is missing - section 1 names it. Entering KYC will error');
    console.log('  until it is applied.');
  } else if (store.configured && store.ok === false) {
    console.log('  The screen is ready but the bucket is refusing the files, so no upload');
    console.log('  can succeed. Fix section 2 before asking anybody for their papers.');
  } else if (Number(totals.docs) === 0) {
    console.log('  Everything is ready and nothing has been uploaded yet. Employees,');
    console.log('  expand a person, fill the bank and identity fields and add the three');
    console.log('  copies beside them. Employees > Documents does the same thing while');
    console.log('  showing who is still missing what.');
  } else {
    console.log('  Working. ' + complete + ' of ' + rows.length
      + ' staff are complete on all six items;');
    console.log('  section 4 lists the rest, least complete first.');
  }
  console.log('');

  await c.end();
}

main().catch(err => {
  console.error('Could not run the check: ' + (err && err.message ? err.message : err));
  process.exit(1);
});
