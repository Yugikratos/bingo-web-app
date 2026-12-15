// End-to-end game tests: drives two real browsers (host + guest) through every mode
// over the real PeerJS cloud signalling server.
//
//   npm run build && npm run preview -- --port 4317 --strictPort   (in one terminal)
//   npm run test:e2e                                                (in another)
//   npm run test:e2e -- https://your-deploy.example.com tie solo   (URL + scenario filter)
//
// Uses an installed Chrome/Edge via playwright-core. Override with E2E_BROWSER=<path>.
const { chromium } = require('playwright-core');
const BASE = (process.argv[2] || 'http://localhost:4317').replace(/\/$/, '');
const ONLY = process.argv.slice(3);
const LAUNCH = process.env.E2E_BROWSER
  ? { executablePath: process.env.E2E_BROWSER }
  : { channel: process.platform === 'win32' ? 'msedge' : 'chrome' };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let browser;
const results = [];

async function newPlayer(tag) {
  const ctx = await browser.newContext({ viewport: { width: 420, height: 900 } });
  const page = await ctx.newPage();
  page.errors = [];
  page.on('pageerror', (e) => page.errors.push(`${tag}: ${e.message}`));
  page.tag = tag;
  return page;
}

async function st(page) {
  return page.$eval('[data-screen]', (el) => ({
    screen: el.dataset.screen,
    role: el.dataset.role,
    myTurn: el.dataset.myTurn === 'true',
    locked: el.dataset.locked === 'true',
    score: el.dataset.score,
    round: Number(el.dataset.round),
    calls: Number(el.dataset.calls)
  }));
}

async function waitFor(fn, ms = 15000, what = 'condition') {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(150);
  }
  throw new Error(`timeout waiting for ${what}`);
}

function assert(cond, msg) {
  if (!cond) throw new Error(`ASSERT: ${msg}`);
}

const flip = (s) => s.split('-').reverse().join('-');

async function clickText(page, re) {
  await page.getByText(re).first().click();
}

async function selectSeries(page, label) {
  await page.getByRole('button', { name: new RegExp(`^${label}`) }).first().click();
}

async function randomLock(page) {
  await clickText(page, /^Random/);
  await sleep(250);
  await clickText(page, /Lock Board & Ready/);
  await waitFor(async () => (await st(page)).locked, 5000, `${page.tag} lock`);
}

// Real pointer click at the element's centre (respects overlays, ignores pulse animations)
async function mouseClick(page, handle) {
  await handle.scrollIntoViewIfNeeded().catch(() => {});
  const box = await handle.boundingBox();
  if (!box) return;
  await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
}

async function tapUncalled(page) {
  const tiles = await page.$$('.bingo-grid button[data-called="false"]:not([disabled])');
  if (!tiles.length) return false;
  const tile = tiles[Math.floor(Math.random() * tiles.length)];
  // Fail if something on top of the tile would swallow a real finger tap
  const covered = await tile.evaluate((b) => {
    const r = b.getBoundingClientRect();
    const top = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
    return top && top !== b && !b.contains(top) ? `${top.tagName}.${String(top.className).slice(0, 50)}` : '';
  });
  if (covered) throw new Error(`tile #${await tile.getAttribute('data-num')} covered by ${covered}`);
  await tile.evaluate((b) => b.click());
  return true;
}

// Play turns until neither page is on 'playing'
async function playRoundToEnd(pages, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const states = await Promise.all(pages.map(st));
    if (states.every((s) => s.screen !== 'playing')) return states;
    for (let i = 0; i < pages.length; i++) {
      const s = states[i];
      if (s.screen === 'playing' && s.locked && s.myTurn) {
        await tapUncalled(pages[i]);
        await sleep(250);
        break;
      }
    }
    await sleep(150);
  }
  const states = await Promise.all(pages.map(st));
  throw new Error(`round did not finish: ${JSON.stringify(states)}`);
}

async function createRoom(host, label = 'Best 3') {
  await host.goto(BASE, { waitUntil: 'networkidle' });
  await selectSeries(host, label);
  await clickText(host, /Create Room as Yugi/);
  await waitFor(async () => /Room is live/.test(await host.locator('body').innerText()), 15000, 'room live');
  const txt = await host.locator('body').innerText();
  return txt.match(/ROOM CODE\s*\n?\s*(\d{4})/i)[1];
}

async function joinRoom(guest, code) {
  await guest.goto(`${BASE}/?room=${code}`, { waitUntil: 'networkidle' });
  await clickText(guest, new RegExp(`Join Room #${code}`));
}

async function connectPair(label = 'Best 3') {
  const host = await newPlayer('host');
  const guest = await newPlayer('guest');
  const code = await createRoom(host, label);
  await joinRoom(guest, code);
  await waitFor(async () => (await st(host)).screen === 'playing' && (await st(guest)).screen === 'playing', 20000, 'both playing');
  return { host, guest };
}

// ---------------- scenarios ----------------
const scenarios = {
  async lobby() {
    const p = await newPlayer('lobby');
    await p.goto(BASE, { waitUntil: 'networkidle' });
    assert((await st(p)).screen === 'lobby', 'starts on lobby');
    await selectSeries(p, 'Best 5');
    assert(/First to 3 Wins/.test(await p.locator('body').innerText()), 'Best 5 => first to 3');
    await selectSeries(p, 'Single');
    assert(/First to 1 Win/.test(await p.locator('body').innerText()), 'Single => first to 1');
    return p;
  },

  async soloSeries() {
    const p = await newPlayer('solo');
    await p.goto(BASE, { waitUntil: 'networkidle' });
    await selectSeries(p, 'Best 3');
    await clickText(p, /Solo Practice vs Renia AI/);
    let rounds = 0;
    for (;;) {
      await waitFor(async () => (await st(p)).screen === 'playing', 5000, 'solo playing');
      await randomLock(p);
      const [s] = await playRoundToEnd([p]);
      rounds++;
      if (s.screen === 'series_over') break;
      assert(s.screen === 'round_over', `solo round end screen ${s.screen}`);
      await clickText(p, /Start Round/);
      assert(rounds < 10, 'too many rounds');
    }
    const s = await st(p);
    const [a, b] = s.score.split('-').map(Number);
    assert(Math.max(a, b) === 2, `solo winner has 2 wins (${s.score})`);
    // rematch
    await clickText(p, /Play Another Series/);
    await waitFor(async () => (await st(p)).screen === 'playing', 5000, 'solo rematch');
    const r = await st(p);
    assert(r.score === '0-0' && r.round === 1, `solo rematch reset ${r.score} r${r.round}`);
    // Second series round 1: bot may start
    await randomLock(p);
    await playRoundToEnd([p]);
    // leave
    await p.goto(BASE, { waitUntil: 'networkidle' });
    return p;
  },

  async soloNotInLedger() {
    // Practice games must not create Love Ledger debts or lifetime stats
    const p = await newPlayer('soloLedger');
    await p.goto(BASE, { waitUntil: 'networkidle' });
    await selectSeries(p, 'Single');
    await clickText(p, /Solo Practice vs Renia AI/);
    await randomLock(p);
    await playRoundToEnd([p]);
    const ledger = await p.evaluate(() => localStorage.getItem('bingo_wager_history_v1'));
    const statsRaw = await p.evaluate(() => localStorage.getItem('bingo_h2h_stats_v2'));
    const items = ledger ? JSON.parse(ledger) : [];
    const stats = statsRaw ? JSON.parse(statsRaw) : {};
    assert(items.length === 0, `solo created ${items.length} ledger debt(s)`);
    assert(!stats.totalRoundsPlayed, `solo counted ${stats.totalRoundsPlayed} lifetime rounds`);
    return p;
  },

  async multiSeries() {
    const { host, guest } = await connectPair('Best 3');
    let rounds = 0;
    for (;;) {
      await randomLock(host);
      await randomLock(guest);
      await playRoundToEnd([host, guest]);
      await sleep(600);
      const [h2, g2] = [await st(host), await st(guest)];
      rounds++;
      assert(h2.screen === g2.screen, `screens agree (${h2.screen} vs ${g2.screen})`);
      assert(h2.score === flip(g2.score), `scores agree host ${h2.score} guest ${g2.score}`);
      if (h2.screen === 'series_over') break;
      await clickText(host, /Start Round/);
      await waitFor(async () => (await st(guest)).screen === 'playing' && (await st(host)).screen === 'playing', 8000, 'next round');
      const [hr, gr] = [await st(host), await st(guest)];
      assert(hr.round === gr.round && hr.round === rounds + 1, `round numbers ${hr.round}/${gr.round}`);
      assert(hr.myTurn !== gr.myTurn, 'exactly one player has the turn');
      assert(rounds < 10, 'too many rounds');
    }
    const hs = await st(host);
    assert(Math.max(...hs.score.split('-').map(Number)) === 2, `series winner has 2 (${hs.score})`);
    // guest asks for rematch, host accepts
    await clickText(guest, /Play Another Series/);
    await waitFor(async () => /Accept Rematch/.test(await host.locator('body').innerText()), 5000, 'host sees rematch');
    await clickText(host, /Accept Rematch/);
    await waitFor(async () => (await st(host)).screen === 'playing' && (await st(guest)).screen === 'playing', 5000, 'rematch both playing');
    const [a, b] = [await st(host), await st(guest)];
    assert(a.score === '0-0' && b.score === '0-0' && a.round === 1 && b.round === 1, 'rematch reset');
    assert(a.myTurn !== b.myTurn, 'rematch: one player has the turn');
    // play one round of the new series
    await randomLock(host);
    await randomLock(guest);
    await playRoundToEnd([host, guest]);
    await sleep(600);
    const [c, d] = [await st(host), await st(guest)];
    assert(c.score === flip(d.score), `rematch round scores agree ${c.score}/${d.score}`);
    // host leaves -> guest back to lobby
    // round_over or series_over modal both offer a way out now
    await host.getByRole('button', { name: /^(Leave Game|Back to Lobby)$/ }).first().click();
    await waitFor(async () => (await st(host)).screen === 'lobby', 3000, 'host back in lobby');
    await waitFor(async () => (await st(guest)).screen === 'lobby', 6000, 'guest returned to lobby on leave');
    return [host, guest];
  },

  async readySync() {
    // Host must not be able to call numbers before the guest has locked a board
    const { host, guest } = await connectPair('Best 3');
    await randomLock(host);
    const hs = await st(host);
    const caller = hs.myTurn ? host : guest;
    if (caller === guest) {
      // guest has the turn, swap so caller is the locked one
      throw new Error('unexpected: guest starts round 1');
    }
    await tapUncalled(host);
    await sleep(800);
    const [h, g] = [await st(host), await st(guest)];
    assert(h.calls === 0 && g.calls === 0, `number called before opponent was ready (host calls=${h.calls}, guest calls=${g.calls})`);
    // after guest locks, host can call
    await randomLock(guest);
    await sleep(500);
    await tapUncalled(host);
    await waitFor(async () => (await st(guest)).calls === 1, 5000, 'call after both ready');
    return [host, guest];
  },

  async tie() {
    // Identical boards => the winning call completes both boards => tie on both screens
    const { host, guest } = await connectPair('Best 3');
    for (const p of [host, guest]) {
      const tiles = await p.$$('.bingo-grid button');
      for (const t of tiles) { await mouseClick(p, t); await sleep(40); }
      await clickText(p, /Lock Board & Ready/);
      await waitFor(async () => (await st(p)).locked, 5000, 'lock');
    }
    await sleep(400);
    await playRoundToEnd([host, guest]);
    await sleep(800);
    const [h, g] = [await st(host), await st(guest)];
    await sleep(1500);
    const ht = await host.locator(".glass-card").filter({ hasText: "Winner" }).innerText().catch((e) => "ERR " + e.message.slice(0, 80));
    const gt = await guest.locator(".glass-card").filter({ hasText: "Winner" }).innerText().catch((e) => "ERR " + e.message.slice(0, 80));
    assert(h.screen === 'round_over' && g.screen === 'round_over', `both round_over (${h.screen}/${g.screen})`);
    assert(h.score === '0-0' && g.score === '0-0', `tie keeps 0-0 (host ${h.score}, guest ${g.score})`);
    assert(/Both\s+Players/.test(ht) && /Both\s+Players/.test(gt), `both screens show tie: host="${ht.replace(/\s+/g, " ").slice(0, 90)}" guest="${gt.replace(/\s+/g, " ").slice(0, 90)}"`);
    const statsH = JSON.parse(await host.evaluate(() => localStorage.getItem('bingo_h2h_stats_v2')) || '{}');
    assert(statsH.totalRoundsPlayed === 1, `host counted ${statsH.totalRoundsPlayed} rounds for one tie`);
    return [host, guest];
  },

  async simultaneousRematch() {
    const { host, guest } = await connectPair('Single');
    await randomLock(host);
    await randomLock(guest);
    // Single = first to 1 win; ties don't count, so keep playing until the series ends
    for (let i = 0; i < 6; i++) {
      await playRoundToEnd([host, guest]);
      await sleep(600);
      if ((await st(host)).screen === 'series_over') break;
      await clickText(host, /Start Round/);
      await waitFor(async () => (await st(guest)).screen === 'playing', 5000, 'next round');
      await randomLock(host);
      await randomLock(guest);
    }
    await waitFor(async () => (await st(host)).screen === 'series_over' && (await st(guest)).screen === 'series_over', 5000, 'series over');
    await Promise.all([clickText(host, /Play Another Series/), clickText(guest, /Play Another Series/)]);
    await waitFor(async () => (await st(host)).screen === 'playing' && (await st(guest)).screen === 'playing', 6000, 'both playing after simultaneous rematch');
    return [host, guest];
  },

  async extras() {
    // Emotes, mute, stats + ledger modal after a real multiplayer series, cancel room
    const { host, guest } = await connectPair('Single');
    await randomLock(host);
    await randomLock(guest);
    await host.getByRole('button', { name: '❤️', exact: true }).click();
    await guest.getByRole('button', { name: '😘', exact: true }).click();
    await host.locator('button[title="Toggle Sound"]').first().click();
    await host.locator('button[title="Toggle Sound"]').first().click();
    for (let i = 0; i < 6; i++) {
      if ((await st(host)).screen === 'playing' && !(await st(host)).locked) {
        await randomLock(host);
        await randomLock(guest);
      }
      await playRoundToEnd([host, guest]);
      await sleep(600);
      if ((await st(host)).screen === 'series_over') break;
      await clickText(host, /Start Round/);
      await waitFor(async () => (await st(guest)).screen === 'playing', 5000, 'next round');
    }
    await waitFor(async () => (await st(guest)).screen === 'series_over', 5000, 'guest series over');
    // Both devices log the same debt in their Love Ledger
    const lh = JSON.parse(await host.evaluate(() => localStorage.getItem('bingo_wager_history_v1')) || '[]');
    const lg = JSON.parse(await guest.evaluate(() => localStorage.getItem('bingo_wager_history_v1')) || '[]');
    assert(lh.length === 1 && lg.length === 1, `ledger entries host=${lh.length} guest=${lg.length}`);
    assert(lh[0].loserName === lg[0].loserName, `ledger loser agrees (${lh[0].loserName} vs ${lg[0].loserName})`);
    // Polaroid + ledger buttons on the champion modal
    await clickText(host, /Polaroid/);
    await sleep(500);
    await host.keyboard.press('Escape');
    await host.goto(BASE, { waitUntil: 'networkidle' });
    await host.locator('button[title="Love Ledger & Wager Debts"]').click();
    await sleep(400);
    const txt = await host.locator('body').innerText();
    assert(/owes|pending|Pending/i.test(txt), 'ledger modal shows the debt');
    await host.goto(BASE, { waitUntil: 'networkidle' });
    // Create then cancel a room
    await clickText(host, /Create Room as Yugi/);
    await waitFor(async () => (await st(host)).screen === 'waiting', 5000, 'waiting');
    await clickText(host, /^Cancel$/);
    await waitFor(async () => (await st(host)).screen === 'lobby', 3000, 'cancel to lobby');
    return [host, guest];
  },

  async disconnect() {
    // Guest closes their tab mid-game: host is told and can leave cleanly
    const { host, guest } = await connectPair('Best 3');
    await randomLock(host);
    await randomLock(guest);
    await tapUncalled(host);
    await sleep(500);
    await guest.close();
    // Either the LEAVE packet lands (host returns to lobby) or the heartbeat flags the guest offline
    await waitFor(async () => (await st(host)).screen === 'lobby' || /seems offline|seems to be offline|disconnected/i.test(await host.locator('body').innerText()), 20000, 'host notified of disconnect');
    if ((await st(host)).screen !== 'lobby') {
      await host.locator('button[title="Leave Room"]').click();
      await waitFor(async () => (await st(host)).screen === 'lobby', 3000, 'host back to lobby');
    }
    return [host];
  },

  async heartbeat() {
    // Freeze the guest's JS (like a locked phone): host should flag offline, then recover
    const { host, guest } = await connectPair('Best 3');
    await randomLock(host);
    await randomLock(guest);
    const cdp = await guest.context().newCDPSession(guest);
    await cdp.send('Debugger.enable');
    await cdp.send('Debugger.pause');
    await waitFor(async () => /seems offline/i.test(await host.locator('body').innerText()), 20000, 'host flags guest offline');
    await cdp.send('Debugger.resume');
    await waitFor(async () => !/seems offline/i.test(await host.locator('body').innerText()), 10000, 'host sees guest back');
    assert((await st(host)).screen === 'playing', 'game continues after reconnect');
    await tapUncalled(host);
    await waitFor(async () => (await st(guest)).calls === 1, 5000, 'calls flow after recovery');
    return [host, guest];
  },

  async badRoom() {
    const g = await newPlayer('badroom');
    await g.goto(`${BASE}/?room=0001`, { waitUntil: 'networkidle' });
    await clickText(g, /Join Room #0001/);
    await waitFor(async () => /not found|Could not/i.test(await g.locator('body').innerText()), 20000, 'error message for bad room');
    return g;
  }
};

(async () => {
  browser = await chromium.launch({ ...LAUNCH, headless: true });
  for (const [name, fn] of Object.entries(scenarios)) {
    if (ONLY.length && !ONLY.some((o) => name.toLowerCase().includes(o.toLowerCase()))) continue;
    const t0 = Date.now();
    let pages = [];
    try {
      const r = await fn();
      pages = [].concat(r || []);
      const errs = pages.flatMap((p) => p.errors || []);
      if (errs.length) throw new Error(`page errors: ${[...new Set(errs)].join(' | ')}`);
      results.push(`PASS ${name} (${((Date.now() - t0) / 1000).toFixed(1)}s)`);
    } catch (e) {
      results.push(`FAIL ${name}: ${e.message.split("\n").filter((l) => /intercepts|waiting|not stable|not visible|resolved/.test(l)).slice(-4).join(" / ") || e.message.split("\n")[0]} @ ${(e.stack.match(/e2e.cjs:(\d+)/g) || []).join(",")}`); for (const p of browser.contexts().flatMap((c) => c.pages())) { try { console.log("   state", p.tag, JSON.stringify(await st(p)), (await p.locator("body").innerText()).replace(/\s+/g, " ").slice(0, 300)); } catch (x) {} }
    }
    for (const c of browser.contexts()) await c.close();
    console.log(results[results.length - 1]);
  }
  await browser.close();
  const failed = results.filter((r) => r.startsWith('FAIL')).length;
  console.log(`\n${results.length - failed}/${results.length} passed`);
  process.exit(failed ? 1 : 0);
})();
