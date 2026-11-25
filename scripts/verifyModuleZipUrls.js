'use strict';

// Standalone: deliberately does not load app configuration, dotenv, MySQL or AWS SDKs.
const fs = require('node:fs/promises');
const https = require('node:https');
const path = require('node:path');

const LEGACY = 'http://wired-healthmap-bucket.s3-website-us-east-1.amazonaws.com/';
const TARGET = 'https://wired-healthmap-bucket.s3.us-east-1.amazonaws.com/';
const HEADERS = ['module_id', 'original_url', 'proposed_https_url', 'http_status', 'verification_result', 'error_details'];

function transformUrl(original) {
  if (typeof original !== 'string' || !original.startsWith(LEGACY)) {
    throw new Error('Expected the exact approved HTTP legacy hostname (no port or credentials).');
  }
  const key = original.slice(LEGACY.length);
  if (!key.startsWith('zips/') || !key.endsWith('.zip') || /[^A-Za-z0-9._~!$&'()+,;=:@%/-]/.test(key)) {
    throw new Error('Expected an unambiguous zips/ path ending in .zip, without query, fragment, whitespace or backslash.');
  }
  for (const segment of key.split('/')) {
    let decoded;
    try { decoded = decodeURIComponent(segment); }
    catch { throw new Error('Malformed percent encoding.'); }
    if (!segment || decoded === '.' || decoded === '..' || /[\\/\u0000-\u0020\u007f?#%]/.test(decoded)) {
      throw new Error('Empty, traversal, encoded separator, control or ambiguous encoded path segment.');
    }
  }
  // Copy the raw key verbatim. Never decode/re-encode, trim, or normalize it.
  return TARGET + key;
}

function parseCsv(text) {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const rows = [];
  let row = [], field = '', quoted = false, closed = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; }
        else { quoted = false; closed = true; }
      } else field += c;
    } else if (c === '"') {
      if (field || closed) throw new Error('Malformed CSV quoting.');
      quoted = true;
    } else if (c === ',' || c === '\n' || c === '\r') {
      row.push(field); field = ''; closed = false;
      if (c !== ',') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        rows.push(row); row = [];
      }
    } else {
      if (closed) throw new Error('Unexpected characters after a quoted CSV field.');
      field += c;
    }
  }
  if (quoted) throw new Error('Unterminated CSV quote.');
  if (field || row.length || closed) { row.push(field); rows.push(row); }
  if (!rows.length || rows[0].join(',') !== 'module_id,original_url') {
    throw new Error('CSV must have exactly these headers: module_id,original_url');
  }
  const seen = new Set();
  return rows.slice(1).map((values, index) => {
    if (values.length !== 2 || !/^[1-9]\d*$/.test(values[0]) || seen.has(values[0])) {
      throw new Error(`CSV row ${index + 2}: expected a unique positive module_id and exactly two fields.`);
    }
    seen.add(values[0]);
    return { module_id: values[0], original_url: values[1] };
  });
}

function head(url, { timeoutMs = 10000, transport = https } = {}) {
  return new Promise((resolve, reject) => {
    let timer;
    const req = transport.request(url, {
      method: 'HEAD', agent: false,
      headers: { 'User-Agent': 'LMP-module-url-verifier/1.0' },
    }, response => {
      clearTimeout(timer);
      // Never consume a ZIP body, follow Location, or issue a GET fallback.
      response.destroy();
      resolve({ status: response.statusCode });
    });
    req.on('error', error => { clearTimeout(timer); reject(error); });
    timer = setTimeout(() => {
      const error = new Error(`HEAD timed out after ${timeoutMs}ms`);
      error.code = 'ETIMEDOUT';
      req.destroy(error);
    }, timeoutMs);
    req.end();
  });
}

function classify(status) {
  if (status === 200) return 'VERIFIED';
  if (status === 403) return 'ACCESS_DENIED';
  if (status === 404) return 'NOT_FOUND';
  if (status >= 300 && status < 400) return 'REDIRECT';
  return 'ERROR';
}

async function verifyRecord(record, options = {}) {
  const result = { ...record, proposed_https_url: '', http_status: '', verification_result: 'ERROR', error_details: '' };
  try { result.proposed_https_url = transformUrl(record.original_url); }
  catch (error) { result.error_details = error.message; return result; }
  if (options.dryRun) {
    result.verification_result = 'DRY_RUN';
    result.error_details = 'URL validated only; accessibility not checked.';
    return result;
  }
  const requestHead = options.requestHead || head;
  const sleep = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let attempt = 0; attempt <= 2; attempt++) {
    try {
      const { status } = await requestHead(result.proposed_https_url);
      result.http_status = status;
      result.verification_result = classify(status);
      result.error_details = result.verification_result === 'REDIRECT' ? 'Redirect not followed; review required.'
        : result.verification_result === 'ERROR' ? `Unexpected HEAD status ${status}; no GET fallback.` : '';
      if (![408, 429, 500, 502, 503, 504].includes(status) || attempt === 2) return result;
    } catch (error) {
      result.http_status = '';
      result.verification_result = 'ERROR';
      result.error_details = `${error.code || 'NETWORK_ERROR'}: ${error.message}`;
      if (!['ETIMEDOUT', 'ECONNRESET', 'EAI_AGAIN', 'ECONNREFUSED', 'ENETUNREACH'].includes(error.code) || attempt === 2) return result;
    }
    await sleep(250 * (2 ** attempt));
  }
  return result;
}

async function verifyRecords(records, options = {}) {
  const results = new Array(records.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, records.length) }, async () => {
    while (next < records.length) {
      const index = next++;
      results[index] = await verifyRecord(records[index], options);
    }
  }));
  return results;
}

function reportCsv(results) {
  const escape = value => `"${String(value ?? '').replace(/"/g, '""')}"`;
  return [HEADERS, ...results.map(row => HEADERS.map(key => row[key]))]
    .map(row => row.map(escape).join(',')).join('\r\n') + '\r\n';
}

function summary(results) {
  const counts = { VERIFIED: 0, ACCESS_DENIED: 0, NOT_FOUND: 0, REDIRECT: 0, ERROR: 0, DRY_RUN: 0 };
  for (const row of results) counts[row.verification_result]++;
  return counts;
}

async function main(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (flag === '--dry-run' && !options.dryRun) options.dryRun = true;
    else if (['--input', '--output', '--expected-count'].includes(flag) && args[i + 1] && !args[i + 1].startsWith('--') && options[flag] === undefined) options[flag] = args[++i];
    else throw new Error(`Unknown, duplicate or incomplete option: ${flag}`);
  }
  if (!options['--input'] || !options['--output']) throw new Error('Usage: node scripts/verifyModuleZipUrls.js --input export.csv --output report.csv [--dry-run] [--expected-count 157]');
  if (path.resolve(options['--input']) === path.resolve(options['--output'])) throw new Error('Input and output must differ.');
  const stat = await fs.stat(options['--input']);
  if (!stat.isFile() || stat.size > 10 * 1024 * 1024) throw new Error('Input must be a CSV file no larger than 10 MiB.');
  const records = parseCsv(await fs.readFile(options['--input'], 'utf8'));
  if (!records.length || records.length > 10000) throw new Error('Expected 1–10000 input records.');
  if (options['--expected-count'] !== undefined && (!/^[1-9]\d*$/.test(options['--expected-count']) || records.length !== Number(options['--expected-count']))) throw new Error('Input record count does not match --expected-count.');
  // Reserve a new report before sending any requests; never overwrite a file.
  const output = await fs.open(options['--output'], 'wx');
  let results;
  try {
    results = await verifyRecords(records, options);
    await output.writeFile(reportCsv(results), 'utf8');
  } finally { await output.close(); }
  const counts = summary(results);
  console.log(`Total ${results.length}: verified=${counts.VERIFIED}, denied=${counts.ACCESS_DENIED}, missing=${counts.NOT_FOUND}, redirected=${counts.REDIRECT}, failed=${counts.ERROR}, dry_run=${counts.DRY_RUN}`);
  if (results.some(row => !['VERIFIED', 'DRY_RUN'].includes(row.verification_result))) process.exitCode = 1;
}

if (require.main === module) main(process.argv.slice(2)).catch(error => {
  console.error(`Verification failed: ${error.message}`);
  process.exitCode = 1;
});

module.exports = { transformUrl, parseCsv, head, classify, verifyRecord, verifyRecords, reportCsv, summary, main };
