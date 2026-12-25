'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadPyodide } = require('pyodide');
const lessons = require('../docs/sprint/lessons.json');
const version = require('../package.json').devDependencies.pyodide;
const src = fs.readFileSync(path.join(__dirname, '../docs/sprint/runner.js'), 'utf8');

// Execute the actual page and worker scripts. Substitute only the browser's
// Blob loading and CDN import. Use the pinned local WASM engine across cases.
function browser(start, timers = { setTimeout, clearTimeout }) {
  const workers = [], urls = new Map();
  class Worker {
    constructor(url, options) {
      assert.equal(options.type, 'module');
      this.body = urls.get(url);
      workers.push(this);
    }
    postMessage(data) {
      this.data = data;
      start(this);
    }
    terminate() {
      this.stopped = true;
      this.data.port.close();
    }
  }
  const window = { location: { protocol: 'https:' } };
  const URL = {
    createObjectURL(blob) { const url = 'blob:' + workers.length; urls.set(url, blob.body); return url; },
    revokeObjectURL(url) { urls.delete(url); },
  };
  class Blob { constructor(parts) { this.body = parts.join(''); } }
  vm.runInNewContext(src, { window, Worker, Blob, URL, MessageChannel, ...timers });
  return { runner: window.SprintRunner, workers, urls };
}

function startWith(engine) {
  return worker => {
    const self = {};
    const localImport = async url => {
      assert.equal(url, 'https://cdn.jsdelivr.net/pyodide/v' + version + '/full/pyodide.mjs');
      return { loadPyodide: () => engine };
    };
    const script = worker.body.replace('await import(', 'await localImport(');
    vm.runInNewContext(script, { self, localImport, TextDecoder });
    self.onmessage({ data: worker.data }).catch(worker.onerror);
  };
}

test('sprint runs all 60 answers and reports real SQL and Python failures in Pyodide', async () => {
  const engine = await loadPyodide();
  const { runner, workers, urls } = browser(startWith(engine));
  assert.equal(lessons.length, 30);
  for (const lesson of lessons) {
    for (const kind of ['sql', 'python']) {
      const item = lesson[kind];
      const status = [];
      const result = await runner.run(kind, item, item.solution, s => status.push(s));
      assert.equal(result.ok, true, lesson.day + ' ' + kind + ' ' + result.message);
      assert.equal(status.length, 2);
      assert.equal(workers.at(-1).stopped, true);
      assert.equal(urls.size, 0);
    }
  }
  const { python, sql } = lessons[0];
  async function fails(kind, item, source, reason) {
    const result = await runner.run(kind, item, source);
    assert.equal(result.ok, false, source);
    assert.match(result.message, reason);
  }
  await fails('python', python, python.starter, /Failed check.*assert solve/);
  await fails('python', python, 'print("passed!")', /Define a function/);
  await fails('python', python, 'def solve(ids):\n    raise ValueError("oops")', /Line 2 in solve.*\nValueError: oops/);
  await fails('python', python, 'raise SystemExit(0)', /SystemExit/);
  await fails('python', { tests: '# empty' }, python.solution, /assertions/);
  await fails('sql', sql, 'SELECT 1', /Received/);
  await fails('sql', sql, 'DELETE FROM cinemas', /readonly/);
  await fails('sql', sql, 'SELECT 1; SELECT 2', /one statement/);
  await fails('sql', { setup: 'CREATE TABLE t(n); INSERT INTO t VALUES (1),(2);', expected: [[1], [2]] },
    'SELECT n FROM t', /scan order/);
});

test('sprint handles bad inputs, superseded attempts, cancellation and disconnected workers', async () => {
  const { runner, workers, urls } = browser(() => {});
  const { python } = lessons[0];
  assert.equal((await runner.run('python', python, '   ')).ok, false);
  assert.equal((await runner.run('sql', {}, 'SELECT 1')).ok, false);
  assert.equal(workers.length, 0);
  const first = runner.run('python', python, python.solution);
  const second = runner.run('python', python, python.solution);
  assert.equal((await first).ok, false);
  runner.stop();
  runner.stop();
  assert.match((await second).message, /Stopped/);
  const offline = runner.run('python', python, python.solution);
  workers.at(-1).onerror();
  assert.match((await offline).message, /connection/);
  const early = runner.run('python', python, python.solution);
  workers.at(-1).data.port.postMessage({ type: 'done', ok: true, message: 'premature' });
  assert.equal((await early).ok, false);
  assert.ok(workers.every(w => w.stopped));
  assert.equal(urls.size, 0);
});

test('sprint limits execution separately from runtime loading', async () => {
  const timers = new Map();
  const { runner, workers } = browser(() => {}, {
    setTimeout(fn, ms) { timers.set(ms, fn); return ms; },
    clearTimeout(ms) { timers.delete(ms); },
  });
  const { python } = lessons[0];
  const loading = runner.run('python', python, python.solution);
  timers.get(60000)();
  assert.equal((await loading).ok, false);
  let started;
  const ready = new Promise(resolve => { started = resolve; });
  const running = runner.run('python', python, 'while True: pass', s => {
    if (s.includes('assertions')) started();
  });
  workers.at(-1).data.port.postMessage({ type: 'running' });
  await ready;
  assert.equal(timers.has(60000), false);
  timers.get(5000)();
  const result = await running;
  assert.equal(result.ok, false);
  assert.match(result.message, /Time limit/);
  assert.equal(workers.at(-1).stopped, true);
  assert.equal(timers.size, 0);
});
