import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import express from 'express';
import { createJsonBodyParser, expressErrorHandler } from './httpMiddleware.js';

function sendRawRequest(port, { method = 'POST', path = '/api/test', headers = {}, body = '' }) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path,
        method,
        headers,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      }
    );
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

test('route-scoped JSON body parser and error handler reject malformed, gzipped, and oversized bodies cleanly', async () => {
  const app = express();
  const jsonBodyParser = createJsonBodyParser();
  app.post('/api/test', jsonBodyParser, (req, res) => {
    res.json({ ok: true, received: req.body });
  });
  app.use(expressErrorHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const port = server.address().port;

  const loggedErrors = [];
  const origConsoleError = console.error;
  console.error = (...args) => loggedErrors.push(args);

  try {
    // 1. Valid JSON POST
    const valid = await sendRawRequest(port, {
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'Hello', count: 2 }),
    });
    assert.equal(valid.status, 200);
    assert.deepEqual(JSON.parse(valid.body), { ok: true, received: { title: 'Hello', count: 2 } });

    // 2. Malformed JSON with bad escape sequence
    const malformed = await sendRawRequest(port, {
      headers: { 'Content-Type': 'application/json' },
      body: '{"a":"bad\\xescape"}',
    });
    assert.equal(malformed.status, 400);
    assert.deepEqual(JSON.parse(malformed.body), { error: 'Invalid JSON body' });

    // 3. Gzipped JSON POST rejected without gunzipping
    const gzipped = zlib.gzipSync(Buffer.from('{"a":"bad\\xescape"}'));
    const gzipRes = await sendRawRequest(port, {
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Content-Length': String(gzipped.length),
      },
      body: gzipped,
    });
    assert.equal(gzipRes.status, 415);
    assert.deepEqual(JSON.parse(gzipRes.body), { error: 'Unsupported Content-Encoding' });

    // 4. Oversized JSON POST (> 64kb)
    const huge = JSON.stringify({ data: 'x'.repeat(70 * 1024) });
    const hugeRes = await sendRawRequest(port, {
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(Buffer.byteLength(huge)),
      },
      body: huge,
    });
    assert.equal(hugeRes.status, 413);
    assert.deepEqual(JSON.parse(hugeRes.body), { error: 'Request body too large' });

    // 5. Gzipped malformed JSON POST to unrelated path returns 404 without invoking body-parser
    const scanRes = await sendRawRequest(port, {
      path: '/wp-admin',
      headers: {
        'Content-Type': 'application/json',
        'Content-Encoding': 'gzip',
        'Content-Length': String(gzipped.length),
      },
      body: gzipped,
    });
    assert.equal(scanRes.status, 404);

    assert.equal(loggedErrors.length, 0, '4xx body-parser rejections must not spam console.error');
  } finally {
    console.error = origConsoleError;
    await new Promise((resolve) => server.close(resolve));
  }
});
