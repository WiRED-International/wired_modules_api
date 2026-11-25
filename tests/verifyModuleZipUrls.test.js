const { EventEmitter } = require('node:events');
const {
  transformUrl, parseCsv, head, verifyRecord, verifyRecords, reportCsv, summary, main,
} = require('../scripts/verifyModuleZipUrls');

const legacy = 'http://wired-healthmap-bucket.s3-website-us-east-1.amazonaws.com/';
const target = 'https://wired-healthmap-bucket.s3.us-east-1.amazonaws.com/';
const record = { module_id: '399', original_url: legacy + 'zips/Measles.zip' };

test('transformation preserves the exact raw key, including case and valid escapes', () => {
  for (const key of ['zips/Measles.zip', 'zips/nested/A%2bB_%C3%A9.zip', 'zips/a+b.zip']) {
    expect(transformUrl(legacy + key)).toBe(target + key);
  }
});

test.each([
  'https://wired-healthmap-bucket.s3-website-us-east-1.amazonaws.com/zips/a.zip',
  'http://evil.example/zips/a.zip',
  'http://wired-healthmap-bucket.s3-website-us-east-1.amazonaws.com.evil/zips/a.zip',
  'http://user@wired-healthmap-bucket.s3-website-us-east-1.amazonaws.com/zips/a.zip',
  'http://wired-healthmap-bucket.s3-website-us-east-1.amazonaws.com:80/zips/a.zip',
  ...['other/a.zip', 'zips/a.ZIP', 'zips/a.zip?q=1', 'zips/a.zip#x', 'zips/../a.zip',
    'zips/./a.zip', 'zips/%2e%2e/a.zip', 'zips/a%2Fb.zip', 'zips/a%5cb.zip',
    'zips/a%252fb.zip', 'zips/a%00.zip', 'zips/a%.zip', 'zips//a.zip',
    'zips/a b.zip', 'zips/a\\b.zip', 'zips/a.zip\n'].map(key => legacy + key),
])('rejects an unapproved or ambiguous URL: %s', url => {
  expect(() => transformUrl(url)).toThrow();
});

test('CSV accepts BOM, CRLF, quoted commas/quotes and preserves URL text', () => {
  expect(parseCsv('\ufeff"module_id","original_url"\r\n"399","a,b"\r\n'))
    .toEqual([{ module_id: '399', original_url: 'a,b' }]);
  expect(parseCsv('module_id,original_url\n399,"a""b"')).toEqual([{ module_id: '399', original_url: 'a"b' }]);
});

test.each(['id,url\n1,x', 'module_id,original_url\n1,x\n1,y',
  'module_id,original_url\n0,x', 'module_id,original_url\n1,"unterminated',
  'module_id,original_url\n1,"x"junk', 'module_id,original_url\n1,x,extra'])('rejects malformed input CSV', csv => {
  expect(() => parseCsv(csv)).toThrow();
});

test('dry-run and invalid URL never make requests', async () => {
  const requestHead = jest.fn();
  expect((await verifyRecord(record, { dryRun: true, requestHead })).verification_result).toBe('DRY_RUN');
  expect((await verifyRecord({ ...record, original_url: 'invalid' }, { requestHead })).verification_result).toBe('ERROR');
  expect(requestHead).not.toHaveBeenCalled();
});

test.each([[200, 'VERIFIED'], [403, 'ACCESS_DENIED'], [404, 'NOT_FOUND'],
  [301, 'REDIRECT'], [307, 'REDIRECT'], [405, 'ERROR'], [204, 'ERROR']])('classifies HEAD %i as %s without retry/fallback', async (status, expected) => {
  const requestHead = jest.fn().mockResolvedValue({ status });
  const result = await verifyRecord(record, { requestHead });
  expect(result.http_status).toBe(status);
  expect(result.verification_result).toBe(expected);
  expect(requestHead).toHaveBeenCalledTimes(1);
});

test('transient responses retry at most twice, preserving final status', async () => {
  const requestHead = jest.fn().mockResolvedValue({ status: 503 });
  const sleep = jest.fn();
  const result = await verifyRecord(record, { requestHead, sleep });
  expect(requestHead).toHaveBeenCalledTimes(3);
  expect(sleep.mock.calls).toEqual([[250], [500]]);
  expect(result).toMatchObject({ http_status: 503, verification_result: 'ERROR' });
});

test('transient network failures can recover; TLS errors are not retried', async () => {
  const requestHead = jest.fn().mockRejectedValueOnce(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }))
    .mockResolvedValue({ status: 200 });
  expect((await verifyRecord(record, { requestHead, sleep: jest.fn() })).verification_result).toBe('VERIFIED');
  const denied = jest.fn().mockRejectedValue(Object.assign(new Error('certificate failure'), { code: 'CERT_HAS_EXPIRED' }));
  const result = await verifyRecord(record, { requestHead: denied });
  expect(denied).toHaveBeenCalledTimes(1);
  expect(result).toMatchObject({ http_status: '', verification_result: 'ERROR' });
  expect(result.error_details).toContain('CERT_HAS_EXPIRED');
});

test('HEAD uses no auth, destroys response without consuming it, and never follows redirects', async () => {
  const response = { statusCode: 302, headers: { location: 'https://evil.example/' }, destroy: jest.fn() };
  const req = new EventEmitter();
  req.end = () => queueMicrotask(() => callback(response));
  let callback;
  const transport = { request: jest.fn((url, options, cb) => { callback = cb; return req; }) };
  expect(await head(target + 'zips/a.zip', { transport })).toEqual({ status: 302 });
  expect(transport.request).toHaveBeenCalledTimes(1);
  expect(transport.request.mock.calls[0][1]).toEqual({ method: 'HEAD', agent: false,
    headers: { 'User-Agent': 'LMP-module-url-verifier/1.0' } });
  expect(response.destroy).toHaveBeenCalledTimes(1);
});

test('absolute request timeout aborts HEAD', async () => {
  jest.useFakeTimers();
  try {
    const req = new EventEmitter();
    req.end = jest.fn();
    req.destroy = error => req.emit('error', error);
    const pending = head(target + 'zips/a.zip', { timeoutMs: 10, transport: { request: () => req } });
    const assertion = expect(pending).rejects.toMatchObject({ code: 'ETIMEDOUT' });
    jest.advanceTimersByTime(10);
    await assertion;
  } finally { jest.useRealTimers(); }
});

test('work is bounded to four in-flight requests and report ordering stays stable', async () => {
  let active = 0, maximum = 0;
  const records = Array.from({ length: 11 }, (_, i) => ({ ...record, module_id: String(i + 1) }));
  const results = await verifyRecords(records, { requestHead: async () => {
    maximum = Math.max(maximum, ++active);
    await new Promise(setImmediate);
    active--;
    return { status: 200 };
  } });
  expect(maximum).toBe(4);
  expect(results.map(row => row.module_id)).toEqual(records.map(row => row.module_id));
  expect(summary(results).VERIFIED).toBe(11);
});

test('CSV report includes all fields and safely quotes commas, quotes and newlines', async () => {
  const result = await verifyRecord(record, { requestHead: async () => ({ status: 403 }) });
  result.error_details = 'review, "denied"\nnext';
  const report = reportCsv([result]);
  expect(report).toContain('"module_id","original_url","proposed_https_url","http_status","verification_result","error_details"\r\n');
  expect(report).toContain(`"399","${record.original_url}","${target}zips/Measles.zip","403","ACCESS_DENIED"`);
  expect(report).toContain('"review, ""denied""\nnext"');
  expect(summary([result])).toEqual({ VERIFIED: 0, ACCESS_DENIED: 1, NOT_FOUND: 0, REDIRECT: 0, ERROR: 0, DRY_RUN: 0 });
});

test('CLI dry-run writes a report without HTTP, rejects count mismatch and refuses overwrite', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'module-url-verifier-'));
  const input = path.join(dir, 'input.csv');
  const output = path.join(dir, 'report.csv');
  const request = jest.spyOn(require('node:https'), 'request').mockImplementation(() => {
    throw new Error('Live HTTP forbidden in tests');
  });
  const log = jest.spyOn(console, 'log').mockImplementation(() => {});
  try {
    await fs.writeFile(input, `module_id,original_url\n399,${record.original_url}\n`);
    const args = ['--input', input, '--output', output, '--dry-run'];
    await expect(main([...args, '--expected-count', '157'])).rejects.toThrow('count');
    await expect(fs.stat(output)).rejects.toMatchObject({ code: 'ENOENT' });
    await main([...args, '--expected-count', '1']);
    const report = await fs.readFile(output, 'utf8');
    expect(report).toContain('"DRY_RUN"');
    expect(report).toContain(target + 'zips/Measles.zip');
    await expect(main(args)).rejects.toMatchObject({ code: 'EEXIST' });
    expect(await fs.readFile(output, 'utf8')).toBe(report);
    expect(request).not.toHaveBeenCalled();
  } finally {
    request.mockRestore();
    log.mockRestore();
    // Only remove the explicit files created by this test.
    await fs.unlink(input);
    await fs.unlink(output).catch(() => {});
    await fs.rmdir(dir);
  }
});
