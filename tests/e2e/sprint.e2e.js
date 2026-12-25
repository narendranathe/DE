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
const mime = {
  '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.mjs': 'text/javascript',
  '.json': 'application/json', '.wasm': 'application/wasm', '.zip': 'application/zip',
};

async function serve(t) {
  const server = http.createServer((req, res) => {
    const url = req.url.split('?')[0];
    const name = url === '/sprint/' ? 'index.html' : url.slice('/sprint/'.length);
    if (!url.startsWith('/sprint/') || !/^(index\.html|app\.js|style\.css|runner\.js|sync\.js|lessons\.json)$/.test(name)) {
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
  const rows = { '01': { progress: 'Ready', recallNotes: '', sqlDone: false, sqlCode: '' },
    '02': { progress: 'Ready', recallNotes: '', designDone: false, designNotes: '' } };
  const calls = [];
  return {
    rows, calls, offline: false,
    reply(request) {
      const batch = request.postDataJSON();
      calls.push(batch);
      if (this.offline) return { status: 503, json: { error: 'Unavailable. Changes queued.' } };
      const conflicts = [];
      for (const { day, key, base, value } of batch.changes) {
        const current = rows[day][key];
        if (current !== value && current !== base) conflicts.push([day, key]);
      }
      if (!conflicts.length) {
        for (const { day, key, value } of batch.changes) rows[day][key] = value;
      }
      return { json: { rows, conflicts, links: {}, commit: conflicts.length ? null : '12345678' } };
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

  async function open(sub, { paired = true, clock = false, remote = companion() } = {}) {
    const page = await browser.newPage({ serviceWorkers: 'block' });
    const errors = [];
    sub.after(async () => {
      await page.close();
      assert.deepEqual(errors, []);
    });
    page.setDefaultTimeout(10000);
    page.on('pageerror', err => errors.push(err.message));
    if (clock) await page.clock.install();
    await page.route('**/*', async route => {
      const request = route.request(), url = request.url();
      if (url.startsWith(origin + '/sprint/')) return route.continue();
      if (url === api) {
        const headers = { 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type' };
        if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
        if (request.method() === 'POST' && request.headers().authorization === 'Bearer ' + pair) {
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
    await page.goto(origin + '/sprint/?day=01' + (paired ? '#pair=' + pair : ''));
    await field(page, 'recallNotes').waitFor();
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
    assert.equal(edits.length, 2);
    assert.equal(remote.rows['01'].recallNotes, '');
    await page.reload();
    await mode(page, 'error');
    assert.equal(await field(page, 'recallNotes').inputValue(), 'Keep this draft');
    assert.match(await page.innerText('#pending'), /2 pending/);
    remote.offline = false;
    await page.clock.fastForward(15001);
    await mode(page, 'ok');
    assert.deepEqual(remote.calls.at(-1), { reason: 'retry', changes: edits });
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
    assert.deepEqual(remote.calls.at(-1).changes, []);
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
    const query = lessons[0].sql.solution;
    await field(page, 'sqlCode').fill(query);
    await page.getByRole('button', { name: 'Run checks' }).click();
    await page.locator('.result.good').waitFor({ timeout: 70000 });
    await mode(page, 'ok');
    assert.equal(await field(page, 'sqlDone').isChecked(), true);
    assert.equal(remote.calls.length, 2);
    assert.deepEqual(remote.calls[1], { reason: 'checkpoint', changes: [
      { day: '01', key: 'progress', base: 'Ready', value: 'In progress' },
      { day: '01', key: 'sqlCode', base: '', value: query },
      { day: '01', key: 'sqlDone', base: false, value: true },
    ] });
    await field(page, 'sqlCode').fill('SELECT 1');
    assert.equal(await page.isVisible('.result.good'), false);
    assert.equal(await field(page, 'sqlDone').isChecked(), true);
  });
});
