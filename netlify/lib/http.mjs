import { logFailure } from './log.mjs';

// Its message is shown to the caller, so it must always be fixed text.
export class HttpError extends Error {
  constructor(status, message, extra) {
    super(message);
    this.status = status;
    this.extra = extra || {};
  }
}

export function json(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }
  });
}

// Runs a handler and turns errors into JSON. Unexpected ones get a plain 500.
export function handle(method, fn) {
  return async (req, context) => {
    try {
      if (req.method !== method) throw new HttpError(405, 'Method not allowed');
      return json(200, await fn(req, context));
    } catch (e) {
      if (e instanceof HttpError) return json(e.status, { error: e.message, ...e.extra });
      logFailure('request_failed', e);
      return json(500, { error: 'Something went wrong. Please try again.' });
    }
  };
}

export async function readBody(req) {
  const text = await req.text();
  if (text.length > 10000) throw new HttpError(413, 'Request is too large');
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new HttpError(400, 'Invalid JSON body');
  return body;
}

// Sleeper IDs are numbers. Anything else is refused, because these IDs become
// part of storage and Sleeper addresses.
export function sleeperId(value, label) {
  if (typeof value !== 'string' || !/^\d{1,25}$/.test(value)) throw new HttpError(400, label + ' is missing or invalid');
  return value;
}
