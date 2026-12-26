import { randomUUID } from 'node:crypto';
import { HttpError, handle, readBody, sleeperId } from '../lib/http.mjs';
import { CODES_STORE, PICKS_STORE, openStore, preparePicks, publicEntry, readRecord, updateRecord, withHistory } from '../lib/store.mjs';
import { checkCode } from '../lib/auth.mjs';
import { MAX_KEEPERS, checkPicks } from '../lib/rules.mjs';

function checkDeadline(record) {
  if (record && record.deadline && Date.now() > Date.parse(record.deadline)) {
    throw new HttpError(403, 'The keeper deadline has passed. No further changes are accepted.');
  }
}

export default handle('POST', async (req, context) => {
  const body = await readBody(req);
  const leagueId = sleeperId(body.leagueId, 'leagueId');
  const ownerId = sleeperId(body.ownerId, 'ownerId');
  if (!Array.isArray(body.playerIds) || !body.playerIds.every(p => typeof p === 'string' && /^[A-Za-z0-9]{1,12}$/.test(p))) {
    throw new HttpError(400, 'playerIds is missing or invalid');
  }
  const playerIds = [...new Set(body.playerIds)];
  if (playerIds.length > MAX_KEEPERS) throw new HttpError(400, `You can keep at most ${MAX_KEEPERS} players`);

  // The code is checked first, so nothing else runs for anyone without one.
  checkCode(await readRecord(openStore(CODES_STORE, req, context), leagueId), leagueId, ownerId, body.code);

  const store = openStore(PICKS_STORE, req, context);
  checkDeadline(await readRecord(store, leagueId));
  const managerLabel = await checkPicks(leagueId, ownerId, playerIds);

  const revision = randomUUID();
  return updateRecord(store, leagueId, (record) => {
    checkDeadline(record); // again, in case it was set or passed meanwhile
    const { picks } = preparePicks(record, leagueId);
    picks[ownerId] = {
      managerLabel, playerIds, status: 'pending', submittedAt: new Date().toISOString(), reviewedAt: null, revision,
      history: withHistory(picks[ownerId])
    };
    return publicEntry(picks[ownerId]);
  });
});

export const config = {
  path: '/api/keeper-picks-submit',
  rateLimit: { windowSize: 60, windowLimit: 20, aggregateBy: ['ip', 'domain'] }
};
