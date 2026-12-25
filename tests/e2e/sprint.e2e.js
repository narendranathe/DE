'use strict';
// Exercise the published sprint unchanged. Only localhost serves assets.
// The companion, GitHub, Notion and the CDN receive no real requests.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const lessons = require('../../docs/sprint/lessons.json');
const root = path.join(__dirname, '../..');
const cdn = 'https://cdn.jsdelivr.net/pyodide/v' + require('../../package.json').devDependencies.pyodide + '/full/';
const api = 'http://127.0.0.1:8765/api/sync';
const pair = 'x'.repeat(43);
const device = 'd'.repeat(43);
const mime = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm', '.zip': 'application/zip',
};

async function serve(t) {
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const name = url === '/sprint/' ? 'index.html' : url.slice('/sprint/'.length);
    if (!url.startsWith('/sprint/') || !/^(index\.html|app\.js|style\.css|runner\.js|sync\.js|lessons\.json|workshop\.js|workshop\.css|samples\.json|(?:python|sql)-guides\.json)$/.test(name)) {
      res.writeHead(404).end();
      return;
    }
    res.setHeader('content-type', mime[path.extname(name)]);
    res.end(fs.readFileSync(path.join(root, 'docs/sprint', name)));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return 'http://127.0.0.1:' + server.address().port;
}

// Match the companion's all-or-nothing comparison of submitted base values.
function companion() {
  const rows = { resume: { location: null }, '01': { progress: 'Ready', recallNotes: '', sqlDone: false, sqlCode: '', pythonDone: false, pythonCode: '' },
    '02': { progress: 'Ready', recallNotes: '', designDone: false, designNotes: '' } };
  const calls = [];
  return {
    rows, calls, offline: false, issued: false, loggedOut: false,
    reply(request) {
      const batch = request.postDataJSON();
      calls.push(batch);
      if (this.offline) return { status: 503, json: { error: 'Unavailable. Changes queued.' } };
      const conflicts = [];
      for (const { day, key, base, value } of batch.changes) {
        const current = rows[day][key];
        if (day !== 'resume' && current !== value && current !== base) conflicts.push([day, key]);
      }
      if (!conflicts.length) {
        for (const { day, key, value } of batch.changes) rows[day][key] = value;
      }
      return { json: { rows, conflicts, links: {}, commit: conflicts.length ? null : 'af00ca5e'.repeat(5) } };
    },
  };
}

const mode = (page, value) => page.locator('#dot[data-mode="' + value + '"]').waitFor({ state: 'attached' });
const field = (page, name) => page.locator('[data-key="' + name + '"]');
const step = (page, label) => page.locator('#steps button').filter({ hasText: label }).click();

test('30-day sprint in an offline browser', { timeout: 180000 }, async t => {
  const origin = await serve(t);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH || undefined,
    proxy: { server: 'http://127.0.0.1:9', bypass: '127.0.0.1' },
  });
  t.after(() => browser.close());

  async function open(sub, { paired = true, clock = false, remote = companion(), query = '?day=01' } = {}) {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    const errors = [];
    sub.after(async () => {
      await context.close();
      assert.deepEqual(errors, []);
    });
    page.setDefaultTimeout(10000);
    page.on('pageerror', err => errors.push(err.message));
    if (clock) await page.clock.install();
    await page.context().route('**/*', async route => {
      const request = route.request(), url = request.url();
      if (url.startsWith(origin + '/sprint/')) return route.continue();
      if (url === api || url === api.replace('sync', 'session') || url === api.replace('sync', 'logout')) {
        const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type' };
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        const auth = request.headers().authorization;
        if (url.endsWith('/session') && auth === 'Bearer ' + pair && !remote.issued) {
          remote.issued = true;
          return route.fulfill({ headers, json: {login: 'tester', account: '1-'+'e'.repeat(64), device} });
        }
        if (url.endsWith('/logout') && auth === 'Bearer ' + device) {
          remote.loggedOut = true;
          return route.fulfill({ headers, json: {signedOut:true} });
        }
        if (url === api && request.method() === 'POST' && auth === 'Bearer ' + device && !remote.loggedOut) {
          return route.fulfill({ headers, ...remote.reply(request) });
        }
      }
      if (url.startsWith(cdn)) {
        const name = url.slice(cdn.length);
        if (/^[\w.-]+\.(mjs|json|wasm|zip)$/.test(name)) {
          return route.fulfill({ path: path.join(root, 'node_modules/pyodide', name),
            contentType: mime[path.extname(name)], headers: { 'Access-Control-Allow-Origin': '*' } });
        }
      }
      errors.push('Unexpected request ' + url);
      return route.abort();
    });
    await page.goto(origin + '/sprint/' + query + (paired ? '#pair=' + pair : ''));
    await page.locator('#panel textarea').waitFor();
    if (paired) {
      await mode(page, 'ok');
      assert.equal(new URL(page.url()).hash, '');
      assert.deepEqual(remote.calls, [{ reason: 'open', changes: [] }]);
    }
    return { page, remote };
  }

  await t.test('unpaired edits stay separate by day and survive reload', async sub => {
    const { page, remote } = await open(sub, { paired: false });
    await field(page, 'recallNotes').fill('A left join preserves each cinema.');
    await page.click('#next');
    assert.equal(await field(page, 'recallNotes').inputValue(), '');
    await field(page, 'recallNotes').fill('Use NOT EXISTS.');
    await page.click('#save');
    await page.reload();
    assert.equal(await field(page, 'recallNotes').inputValue(), 'Use NOT EXISTS.');
    await page.click('#prev');
    assert.equal(await field(page, 'recallNotes').inputValue(), 'A left join preserves each cinema.');
    assert.deepEqual(remote.calls, []);
  });

  await t.test('a new tab remembers the signed-in user, day, block and draft until sign-out', async sub => {
    const { page, remote } = await open(sub);
    await page.click('#next');
    await step(page, 'Design');
    await field(page, 'designNotes').fill('Private design draft');
    await page.click('#save');
    await mode(page, 'ok');
    const other = await page.context().newPage();
    other.setDefaultTimeout(8000);
    await other.goto(origin + '/sprint/');
    await mode(other, 'ok');
    assert.equal(await other.innerText('#account'), '@tester');
    assert.equal(await other.locator('#jump').inputValue(), '1');
    assert.equal(await field(other, 'designNotes').inputValue(), 'Private design draft');
    await other.click('#connect');
    await other.click('#disconnect');
    for (const tab of [page, other]) {
      await tab.waitForFunction(() => document.getElementById('account')?.textContent === 'Sign in'
        && document.getElementById('dot')?.dataset.mode === 'local', null, { timeout: 8000 });
      assert.equal(await tab.evaluate(() => localStorage.getItem('de.device.v2')), null);
      assert.equal(await tab.evaluate(() => JSON.stringify(localStorage).includes('Private design draft')), false);
    }
    assert.equal(remote.loggedOut, true);
    await other.close();
  });

  await t.test('a newly connected browser restores the remote location unless a day was requested', async sub => {
    const remote = companion();
    remote.rows.resume.location = '02:3';
    remote.rows['02'].designNotes = 'Across devices';
    const { page } = await open(sub, {remote, query:''});
    assert.equal(await field(page, 'designNotes').inputValue(), 'Across devices');
    await page.goto(origin + '/sprint/?day=01');
    await mode(page, 'ok');
    assert.equal(await page.locator('#jump').inputValue(), '0');
    assert.equal(await field(page, 'recallNotes').inputValue(), '');
  });

  await t.test('manual save batches both days and a checkbox checkpoints just the new edits', async sub => {
    const { page, remote } = await open(sub);
    await field(page, 'recallNotes').fill('First attempt');
    await field(page, 'recallNotes').fill('Final attempt');
    await page.click('#next');
    await field(page, 'recallNotes').fill('Different day');
    assert.equal(remote.calls.length, 1);
    await page.click('#save');
    await mode(page, 'ok');
    assert.deepEqual(remote.calls[1], { reason: 'manual', changes: [
      { day: 'resume', key: 'location', base: null, value: '02:0' },
      { day: '01', key: 'progress', base: 'Ready', value: 'In progress' },
      { day: '01', key: 'recallNotes', base: '', value: 'Final attempt' },
      { day: '02', key: 'progress', base: 'Ready', value: 'In progress' },
      { day: '02', key: 'recallNotes', base: '', value: 'Different day' },
    ] });
    await step(page, 'Design');
    await field(page, 'designNotes').fill('One row per customer');
    await field(page, 'designDone').check();
    await mode(page, 'ok');
    assert.equal(remote.calls.length, 3);
    assert.deepEqual(remote.calls[2], { reason: 'checkpoint', changes: [
      { day: 'resume', key: 'location', base: '02:0', value: '02:3' },
      { day: '02', key: 'designNotes', base: '', value: 'One row per customer' },
      { day: '02', key: 'designDone', base: false, value: true },
    ] });
    assert.match(await page.innerText('#checkpointCount'), /^1 \/ 4/);
  });

  await t.test('the five-minute interval saves edits and then checks for remote changes', async sub => {
    const { page, remote } = await open(sub, { clock: true });
    await field(page, 'recallNotes').fill('Timer draft');
    await page.clock.fastForward(240000);
    assert.equal(remote.calls.length, 1);
    await page.clock.fastForward(60000);
    await mode(page, 'ok');
    assert.equal(remote.calls[1].reason, 'interval');
    assert.equal(remote.rows['01'].recallNotes, 'Timer draft');
    remote.rows['01'].recallNotes = 'Edited elsewhere';
    await page.clock.fastForward(300000);
    await page.waitForFunction(() => document.querySelector('[data-key=recallNotes]').value === 'Edited elsewhere');
    assert.deepEqual(remote.calls[2], { reason: 'interval', changes: [] });
  });

  await t.test('a failed batch remains queued across reload and the automatic retry sends it intact', async sub => {
    const { page, remote } = await open(sub, { clock: true });
    remote.offline = true;
    await field(page, 'recallNotes').fill('Keep this draft');
    await page.click('#save');
    await mode(page, 'error');
    const edits = remote.calls.at(-1).changes;
    assert.equal(edits.length, 3);
    assert.equal(remote.rows['01'].recallNotes, '');
    await page.reload();
    await mode(page, 'error');
    assert.equal(await field(page, 'recallNotes').inputValue(), 'Keep this draft');
    assert.match(await page.innerText('#pending'), /3 pending/);
    remote.offline = false;
    await page.clock.fastForward(15001);
    await mode(page, 'ok');
    assert.equal(remote.calls.at(-1).reason, 'retry');
    assert.deepEqual(new Set(remote.calls.at(-1).changes), new Set(edits));
    assert.equal(remote.rows['01'].recallNotes, 'Keep this draft');
  });

  await t.test('conflicts remain explicit until the learner chooses either side', async sub => {
    const remote = companion();
    remote.rows['01'].progress = 'In progress';
    const { page } = await open(sub, { remote });
    const note = field(page, 'recallNotes');
    await note.fill('Local');
    remote.rows['01'].recallNotes = 'Remote';
    await page.click('#save');
    await mode(page, 'conflict');
    assert.equal(await note.inputValue(), 'Local');
    assert.equal(remote.rows['01'].recallNotes, 'Remote');
    await page.getByRole('button', { name: 'Use remote' }).click();
    await mode(page, 'ok');
    assert.equal(await note.inputValue(), 'Remote');
    assert.equal(remote.rows['01'].recallNotes,'Remote');
    await note.fill('Keep this one');
    remote.rows['01'].recallNotes = 'Another remote edit';
    await page.click('#save');
    await mode(page, 'conflict');
    await page.getByRole('button', { name: 'Keep mine' }).click();
    await mode(page, 'ok');
    assert.deepEqual(remote.calls.at(-1).changes, [
      { day: '01', key: 'recallNotes', base: 'Another remote edit', value: 'Keep this one' },
    ]);
    assert.equal(remote.rows['01'].recallNotes, 'Keep this one');
    assert.equal(await page.isVisible('#conflict'), false);
  });

  await t.test('a real SQLite worker checkpoints a passing answer with its source', async sub => {
    const { page, remote } = await open(sub);
    await step(page, 'SQL');
    await page.getByRole('button',{name:'Challenge',exact:true}).click();
    const query = lessons[0].sql.solution;
    await field(page, 'sqlCode').fill(query);
    await page.getByRole('button', { name: 'Run checks' }).click();
    await page.locator('.result.good').waitFor({ timeout: 70000 });
    await mode(page, 'ok');
    assert.equal(await field(page, 'sqlDone').isChecked(), true);
    assert.equal(remote.calls.length, 2);
    assert.deepEqual(remote.calls[1], { reason: 'checkpoint', changes: [
      { day: 'resume', key: 'location', base: null, value: '01:1' },
      { day: '01', key: 'progress', base: 'Ready', value: 'In progress' },
      { day: '01', key: 'sqlCode', base: '', value: query },
      { day: '01', key: 'sqlDone', base: false, value: true },
    ] });
    await field(page, 'sqlCode').fill('SELECT 1');
    assert.equal(await page.isVisible('.result.good'), false);
    assert.equal(await field(page, 'sqlDone').isChecked(), true);
  });

  await t.test('a Python prediction, timeline and variation leave the private answer untouched', async sub => {
    const { page, remote } = await open(sub, { query: '?day=01&block=2&mode=learn' });
    await page.locator('.guess-options button').nth(1).click();
    assert.match(await page.innerText('.guess-feedback'), /Correct/);
    await page.locator('.pad-input').press('Control+Enter');
    await page.locator('.timeline').waitFor({ timeout: 60000 });
    await page.locator('.trace-buttons .primary').click();
    assert.equal(await page.innerText('.gutter .hot-line'), '2');
    assert.match(await page.innerText('.frames'), /badges/);
    await page.getByRole('button', { name: 'Last', exact: true }).click();
    assert.equal((await page.innerText('.trace-output')).trim(), '[False, False, True]');
    assert.equal(await page.isVisible('.guess-feedback'), true);
    await page.locator('.trace-buttons button').first().click();
    assert.equal(await page.innerText('.trace-output'), 'No output yet');
    await page.locator('.pad-input').fill('def double(x):\n    y = x * 2\n    return y\nprint(double(4))');
    assert.equal(await page.isVisible('.timeline'), false);
    assert.match(await page.innerText('.prediction'), /variation/);
    await page.getByRole('button', { name: 'Trace code', exact: true }).click();
    await page.locator('.timeline').waitFor({ timeout: 60000 });
    for (let i = 0; i < 3; i++) await page.locator('.trace-buttons .primary').click();
    assert.match(await page.innerText('.frames'), /double\(\)/);
    await page.getByRole('button', { name: 'Last', exact: true }).click();
    assert.equal((await page.innerText('.trace-output')).trim(), '8');
    await page.click('#save');
    await mode(page, 'ok');
    assert.deepEqual(remote.calls.at(-1).changes.map(x => x.key), ['location']);
    assert.equal(remote.rows['01'].pythonDone, false);
    assert.equal(remote.rows['01'].pythonCode, '');
    await page.getByRole('button', { name: 'Challenge', exact: true }).click();
    assert.equal(await field(page, 'pythonCode').inputValue(), lessons[0].python.starter);
    await field(page, 'pythonCode').fill(lessons[0].python.solution);
    await page.getByLabel('Test input').selectOption('2');
    await page.getByRole('button', { name: 'Trace code', exact: true }).click();
    await page.locator('.timeline').waitFor({ timeout: 60000 });
    await page.getByRole('button', { name: 'Last', exact: true }).click();
    assert.equal((await page.innerText('.trace-output')).trim(), '0');
    assert.equal(await field(page, 'pythonDone').isChecked(), false);
    await page.getByRole('button', { name: 'Run checks' }).click();
    await page.locator('.result.good').waitFor({ timeout: 60000 });
    await mode(page, 'ok');
    assert.equal(remote.rows['01'].pythonDone, true);
    assert.equal(remote.rows['01'].pythonCode, lessons[0].python.solution);
    assert.ok(!JSON.stringify(remote.calls).includes('double(x)'));
  });

  await t.test('SQL shows actual input, last query and result, including NULL', async sub => {
    const { page, remote } = await open(sub, { query: '?day=01&block=1&mode=learn' });
    assert.equal(await page.locator('table[aria-label="cinemas"] tbody tr').count(), 4);
    const run = async () => {
      await page.getByRole('button', { name: 'Run query', exact: true }).click();
      await page.locator('table[aria-label="Result"]').waitFor({ timeout: 60000 });
    };
    await run();
    assert.deepEqual(await page.locator('.data-body td').allTextContents(), ['11','900','12','NULL']);
    await page.click('.lab-next');
    await page.locator('table[aria-label="Previous"]').waitFor();
    await run();
    assert.deepEqual(await page.locator('.data-body td').allTextContents(), ['2','14','refund','3','NULL','NULL']);
    await page.getByRole('button', { name: 'Previous', exact: true }).click();
    assert.deepEqual(await page.locator('.data-body td').allTextContents(), ['11','900','12','NULL']);
    await page.locator('.pad-input').fill('SELECT 1 AS one');
    await run();
    assert.equal(await page.innerText('.data-body td'), '1');
    assert.match(await page.innerText('.data-info'), /-1 vs previous/);
    await page.click('#save');
    await mode(page, 'ok');
    assert.equal(remote.rows['01'].sqlDone, false);
    assert.equal(remote.rows['01'].sqlCode, '');
    assert.ok(!JSON.stringify(remote.calls).includes('SELECT 1'));
  });

  await t.test('scratch, walkthrough and graded drafts survive navigation independently on mobile', async sub => {
    const { page } = await open(sub, { query: '?day=01&block=1&mode=challenge', paired:false });
    await page.setViewportSize({ width: 375, height: 812 });
    const view = name => page.getByRole('button', {name, exact:true}).click();
    const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
    await field(page, 'sqlCode').fill('SELECT 99');
    await fits();
    await view('Walkthrough');
    await fits();
    await page.locator('.pad-input').fill('SELECT 9');
    await view('Copy to scratchpad');
    assert.equal(await page.locator('.pad-input').inputValue(), 'SELECT 9');
    await page.locator('.pad-input').fill('SELECT 2');
    await fits();
    await page.reload();
    assert.equal(await page.locator('.pad-input').inputValue(), 'SELECT 2');
    await view('Challenge');
    assert.equal(await field(page, 'sqlCode').inputValue(), 'SELECT 99');
    await view('Walkthrough');
    assert.equal(await page.locator('.pad-input').inputValue(), 'SELECT 9');
    await step(page, 'Python');
    await fits();
    await view('Scratchpad');
    assert.equal(await page.locator('.pad-input').inputValue(), '');
    const data = await page.evaluate(() => JSON.parse(window.PracticeSync.snapshot()));
    assert.equal(data.practice['01.sql.scratch'], 'SELECT 2');
    assert.equal(data.fields.find(r => r.key === 'sqlCode').value, 'SELECT 99');
  });

  await t.test('passing a revised solution checkpoints the new code for an already completed task', async sub => {
    const remote = companion();
    Object.assign(remote.rows['01'], { sqlCode: lessons[0].sql.solution, sqlDone:true, progress:'In progress' });
    const {page} = await open(sub, {remote, query:'?day=01&block=1&mode=challenge'});
    const revised = '-- revision\n' + lessons[0].sql.solution;
    await field(page,'sqlCode').fill(revised);
    await page.getByRole('button', { name:'Run checks' }).click();
    await page.locator('.result.good').waitFor({ timeout:60000 });
    await mode(page, 'ok');
    assert.equal(remote.calls.at(-1).reason,'checkpoint');
    assert.equal(remote.rows['01'].sqlCode,revised);
  });

  await t.test('pairing skips guest practice code and clean logout warns before removing local edits', async sub => {
    const { page, remote } = await open(sub, { query:'?day=01&block=1&mode=pad', paired:false });
    await page.locator('.pad-input').fill('SELECT 12345');
    page.once('dialog', dialog => dialog.accept());
    await page.goto(origin + '/sprint/?day=01&block=1&mode=pad&signin=1#pair=' + pair);
    await mode(page, 'ok');
    assert.equal(await page.locator('.pad-input').inputValue(), '');
    assert.ok(!JSON.stringify(remote.calls).includes('SELECT 12345'));
    await page.locator('.pad-input').fill('SELECT 45678');
    await page.click('#connect');
    let warning = '';
    page.once('dialog', dialog => { warning=dialog.message(); return dialog.dismiss(); });
    await page.click('#disconnect');
    assert.match(warning, /Export progress/);
    assert.equal(remote.loggedOut, false);
    assert.equal(await page.locator('.pad-input').inputValue(),'SELECT 45678');
  });
});
