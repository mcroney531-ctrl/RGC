import { handle, sleeperId } from '../lib/http.mjs';
import { openLeagues, publicRecord, readRecord } from '../lib/store.mjs';

// Public on purpose: the league board shows everyone's current picks.
export default handle('GET', async (req, context) => {
  const leagueId = sleeperId(new URL(req.url).searchParams.get('league'), 'league');
  return publicRecord(await readRecord(openLeagues(req, context), leagueId), leagueId);
});

export const config = { path: '/api/keeper-picks-get' };
