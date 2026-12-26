// One fixed line per failure. Every value comes from this file: nothing is
// copied from an error (message, stack, name), a request or a reply, because
// those can carry codes, tokens or addresses.
const TYPES = [TypeError, RangeError, SyntaxError, ReferenceError, URIError, EvalError, Error];
const EVENTS = ['request_failed', 'sleeper_failed', 'admin_token_missing_or_short'];

export function logFailure(event, error) {
  try {
    console.error(JSON.stringify({
      event: EVENTS.find(e => e === event) ?? 'other',
      error: TYPES.find(type => error instanceof type)?.name ?? 'other'
    }));
  } catch { /* nowhere left to report it */ }
}
