// Submit Picks must never sit under the tab bar or its raised Home button.
// It loads the real index.html with made-up league data; nothing reaches the internet.
// BROWSER=webkit runs it in Safari's engine (default: chromium).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import * as playwright from 'playwright';

const engine = process.env.BROWSER || 'chromium';
const root = new URL('../', import.meta.url);
const SITE = 'https://rgc.example';
const MIN_GAP = 6; // px between Submit and Home

// 22 players, so the list is long enough for Submit to be pinned.
const ids = Array.from({ length: 22 }, (_, i) => String(i + 1));
const players = Object.fromEntries(ids.map(id => [id, { player_id: id, full_name: 'Player ' + id, position: 'WR', team: 'PHI' }]));
const rosters = [{ roster_id: 1, owner_id: '1001', players: ids }];
const users = [{ user_id: '1001', display_name: 'ann', metadata: { team_name: 'Team Ann' } }];
const league = { league_id: '1369936246280826880', name: 'Test', season: '2026', previous_league_id: '1246152272367341568', settings: {} };

function sleeper(path) {
  if (path.endsWith('/players/nfl')) return players;
  if (path.endsWith('/rosters')) return rosters;
  if (path.endsWith('/users')) return users;
  if (/\/(transactions|drafts|picks)/.test(path)) return [];
  return league;
}

let browser;
before(async () => { browser = await playwright[engine].launch(); });
after(async () => { if (browser) await browser.close(); });

async function openPicks(t, { width, height, homeBar }) {
  const context = await browser.newContext({ viewport: { width, height }, isMobile: true, hasTouch: true });
  t.after(() => context.close());
  const page = await context.newPage();
  page.setDefaultTimeout(10000);
  const seen = { submits: 0, errors: [] };
  page.on('pageerror', e => seen.errors.push(e.message));
  if (homeBar) {
    const cdp = await context.newCDPSession(page);
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { bottom: homeBar } });
  }
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.host === 'api.sleeper.app') return route.fulfill({ json: sleeper(url.pathname), headers: { 'access-control-allow-origin': '*' } });
    if (url.origin !== SITE) return route.abort();
    if (url.pathname === '/api/keeper-picks-get') return route.fulfill({ json: { leagueId: url.searchParams.get('league'), deadline: null, picks: {} } });
    if (url.pathname === '/api/keeper-picks-submit') { seen.submits++; return route.fulfill({ status: 401, json: { error: 'Test refusal' } }); }
    const file = new URL('.' + (url.pathname === '/' ? '/index.html' : url.pathname), root);
    return existsSync(file) ? route.fulfill({ path: fileURLToPath(file) }) : route.fulfill({ status: 404, body: '' });
  });
  await page.goto(SITE + '/');
  await page.locator('[data-tab="picks"]').click();
  await page.locator('#picksContent').getByText('Team Ann').first().click();
  await page.locator('#submitPicksBtn').waitFor();
  if (homeBar) {
    const padding = await page.evaluate(() => parseFloat(getComputedStyle(document.querySelector('.tabbar-wrap')).paddingBottom));
    assert.equal(padding, 10 + homeBar, 'the simulated home bar should be in effect');
  }
  return { page, seen };
}

// How much of Submit really receives a tap, and how far it is from Home.
async function measure(page) {
  await page.evaluate(() => window.scrollTo(0, 200));
  await page.waitForTimeout(100);
  return page.evaluate(() => {
    const submit = document.getElementById('submitPicksBtn');
    const box = submit.getBoundingClientRect();
    const wrap = submit.closest('.pick-submit-wrap');
    const natural = wrap.nextElementSibling.getBoundingClientRect().top;
    let hit = 0, total = 0;
    for (let x = box.left + 6; x < box.right - 6; x += 4) {
      for (let y = box.top + 3; y < box.bottom - 3; y += 2) {
        total++;
        if (submit.contains(document.elementFromPoint(x, y))) hit++;
      }
    }
    return {
      pinned: natural - wrap.getBoundingClientRect().bottom > 50,
      tappable: hit / total,
      gapToHome: document.querySelector('.tab-btn-center').getBoundingClientRect().top - box.bottom
    };
  });
}

function check(m, when) {
  assert.ok(m.pinned, when + ': Submit should be pinned, or this test proves nothing');
  assert.equal(m.tappable, 1, when + ': all of Submit should be tappable');
  assert.ok(m.gapToHome >= MIN_GAP, `${when}: Submit is ${m.gapToHome}px from Home, expected at least ${MIN_GAP}px`);
}

const sizes = [[320, 568], [360, 740], [390, 844], [430, 932], [844, 390]];
for (const homeBar of [0, 34]) {
  for (const [width, height] of sizes) {
    // Only Chromium can simulate the iPhone home bar.
    const skip = homeBar && engine !== 'chromium' ? 'needs Chromium' : false;
    test(`${engine} ${width}x${height}, home bar ${homeBar}px: Submit Picks is clear of Home`, { skip }, async t => {
      const { page, seen } = await openPicks(t, { width, height, homeBar });
      check(await measure(page), 'before submitting');

      await page.locator('#managerCodeInput').fill('AAAA-BBBB-CCCC');
      await page.locator('.pick-row.selectable').first().click();
      check(await measure(page), 'after choosing a player');
      const box = await page.locator('#submitPicksBtn').boundingBox();
      await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      await page.getByText('Test refusal').waitFor();
      assert.equal(seen.submits, 1, 'one tap should submit once');
      check(await measure(page), 'with an error showing');
      assert.deepEqual(seen.errors, []);
    });
  }
}
