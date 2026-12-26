import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { HttpError } from './http.mjs';

const sha256 = (text) => createHash('sha256').update(text).digest();

// ---- Commissioner -------------------------------------------------------
// Sent as "Authorization: Bearer <token>". The setting has a new name so the
// old token, which used to travel in page links, can never work here.
export function requireAdmin(req) {
  const real = process.env.KEEPER_COMMISSIONER_TOKEN || '';
  if (real.length < 32) {
    console.error('KEEPER_COMMISSIONER_TOKEN is missing or shorter than 32 characters; admin is off');
    throw new HttpError(401, 'Invalid admin token');
  }
  const match = /^Bearer (\S+)$/.exec(req.headers.get('authorization') || '');
  if (!match || !timingSafeEqual(sha256(match[1]), sha256(real))) throw new HttpError(401, 'Invalid admin token');
}

// ---- Manager codes ------------------------------------------------------
// 12 random characters (60 bits), so guessing isn't practical even without
// the rate limit. Only a hash is stored, tied to one manager in one league.
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'; // no I, L, O or U

export function newCode() {
  const chars = Array.from(randomBytes(12), b => ALPHABET[b & 31]).join('');
  return chars.replace(/(.{4})(?=.)/g, '$1-');
}

function normalize(code) {
  return String(code).toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
}

export function hashCode(leagueId, ownerId, code) {
  return sha256(`keeper-code:${leagueId}:${ownerId}:${normalize(code)}`).toString('hex');
}

export function checkCode(record, leagueId, ownerId, code) {
  const saved = record && record.codes && Object.hasOwn(record.codes, ownerId) ? record.codes[ownerId].hash : null;
  const given = Buffer.from(hashCode(leagueId, ownerId, typeof code === 'string' ? code.slice(0, 64) : ''), 'hex');
  const expected = saved ? Buffer.from(saved, 'hex') : Buffer.alloc(32);
  if (!timingSafeEqual(given, expected) || !saved) {
    throw new HttpError(401, 'That code doesn’t match this team. Ask the commissioner if you need a new one.', { needsCode: true });
  }
}
