import express from 'express';

export function createJsonBodyParser() {
  return express.json({ limit: '64kb', inflate: false });
}

export function expressErrorHandler(err, _req, res, next) {
  if (res.headersSent) {
    return next(err);
  }
  if (
    err?.type === 'entity.parse.failed' ||
    (err instanceof SyntaxError && err?.status === 400 && 'body' in err)
  ) {
    return res.status(400).json({ error: 'Invalid JSON body' });
  }
  if (err?.type === 'encoding.unsupported') {
    return res.status(415).json({ error: 'Unsupported Content-Encoding' });
  }
  if (err?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Request body too large' });
  }
  if (Number.isInteger(err?.status) && err.status >= 400 && err.status < 500) {
    return res.status(err.status).json({ error: err.message || 'Bad request' });
  }
  console.error('[server] Unhandled error:', err?.message || err);
  return res.status(500).json({ error: 'Internal server error' });
}
