'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { loadPyodide } = require('pyodide');
const lessons = require('../docs/sprint/lessons.json');
let runtime;
const engineForTests = () => (runtime ??= loadPyodide());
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
  const engine = await engineForTests();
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

test('explore traces real Python calls, loop iterations, output and final values without grading', async () => {
  const { runner } = browser(startWith(await engineForTests()));
  const source = [
    'def solve(n):',
    '    seen = []',
    '    for i in range(n):',
    '        seen.append(i)',
    '        print(i, end="!")',
    '    return seen',
    'if __name__ == "__main__":',
    '    found = solve(3)',
    '    print(found)',
  ].join('\n');
  const result = await runner.explore('python', { tests: 'assert False' }, source);
  assert.equal(result.ok, true, result.message);
  assert.equal(result.truncated, false);
  const trace = result.trace;
  assert.equal(trace[0].event, 'line');
  assert.equal(trace[0].line, 1);
  assert.deepEqual(trace[0].frames[0].locals, {});
  const call = trace.find(step => step.event === 'call');
  assert.deepEqual(call.frames.map(frame => [frame.name, frame.line]), [['module', 8], ['solve', 1]]);
  assert.deepEqual(call.frames[1].locals, { n: '3' });
  const steps = trace.filter(step => step.line === 4 && step.event === 'line');
  assert.deepEqual(steps.map(step => step.frames[1].locals.seen), ['[]', '[0]', '[0, 1]']);
  assert.deepEqual(steps.map(step => step.output), ['', '0!', '0!1!']);
  assert.equal(trace.find(step => step.event === 'return').result, '[0, 1, 2]');
  assert.equal(trace.at(-1).event, 'done');
  assert.equal(trace.at(-1).frames[0].locals.found, '[0, 1, 2]');
  assert.equal(trace.at(-1).output, '0!1!2![0, 1, 2]\n');
  assert.equal(result.output, trace.at(-1).output);
});

test('explore retains caught and uncaught exceptions and handles syntax errors and fresh scopes', async () => {
  const engine = await engineForTests();
  const { runner } = browser(startWith(engine));
  const trace = code => runner.explore('python', null, code);
  const caught = await trace('try:\n    1 / 0\nexcept ZeroDivisionError:\n    recovered = True');
  assert.equal(caught.ok, true, caught.message);
  assert.match(caught.trace.find(s => s.event === 'exception').result, /ZeroDivisionError/);
  assert.equal(caught.trace.at(-1).frames[0].locals.recovered, 'True');
  const failed = await trace('def bad(n):\n    print(n)\n    return 1 / n\nbad(0)');
  assert.equal(failed.ok, false);
  assert.match(failed.message, /Line 3 .*ZeroDivisionError/);
  assert.equal(failed.output, '0\n');
  const thrown = failed.trace.find(s => s.event === 'exception');
  assert.equal(thrown.line, 3);
  assert.equal(thrown.frames.at(-1).locals.n, '0');
  assert.equal(failed.trace.at(-1).event, 'exception');
  assert.equal(failed.trace.some(s => s.event === 'return'), false);
  const syntax = await trace('if x');
  assert.equal(syntax.ok, false);
  assert.match(syntax.message, /SyntaxError/);
  assert.equal(syntax.trace.length, 0);
  const fresh = await trace('print("recovered" in globals())');
  assert.equal(fresh.output, 'False\n');
  assert.equal(engine.runPython('import sys\nsys.gettrace() is None'), true);
});

test('explore limits trace size without stopping normal execution or invoking custom repr', async () => {
  const { runner } = browser(startWith(await engineForTests()));
  const result = await runner.explore('python', {}, [
    'class Example:',
    '    def __repr__(self):',
    '        raise RuntimeError("unexpected repr")',
    'obj = Example()',
    'print("x" * 5000)',
    'for i in range(2000):',
    '    last = i',
    'final = last + 1',
  ].join('\n'));
  assert.equal(result.ok, true, result.message);
  assert.equal(result.truncated, true);
  assert.ok(result.trace.length <= 400);
  assert.equal(result.output.length, 4096);
  assert.equal(result.trace.at(-1).event, 'done');
  assert.equal(result.trace.at(-1).frames[0].locals.final, '2000');
  assert.equal(result.trace.at(-1).frames[0].locals.obj, '<Example>');
});

test('explore executes a single read-only SQLite query and caps the result preview', async () => {
  const { runner } = browser(startWith(await engineForTests()));
  const query = source => runner.explore('sql', lessons[0].sql, source);
  const result = await query("SELECT id AS x, cents AS x FROM tickets WHERE id IN (11,12) ORDER BY id");
  assert.equal(result.ok, true, result.message);
  assert.equal(result.truncated, false);
  assert.deepEqual(result.columns, ['x', 'x']);
  assert.deepEqual(result.rows, [[11, 900], [12, null]]);
  const precise = await query("SELECT 9223372036854775807, x'ABCD', 0.5");
  assert.deepEqual(precise.rows, [['9223372036854775807', "X'abcd'", 0.5]]);
  const many = await query('WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n < 150) SELECT n FROM t');
  assert.equal(many.ok, true, many.message);
  assert.equal(many.rows.length, 100);
  assert.equal(many.truncated, true);
  const wide = await query("SELECT printf('%0400d',1)," + Array(45).fill('2').join(','));
  assert.equal(wide.columns.length, 40);
  assert.equal(wide.rows[0].length, 40);
  assert.equal(wide.rows[0][0].length, 300);
  assert.equal(wide.truncated, true);
  for (const sql of ['DELETE FROM tickets', 'DROP TABLE cinemas', 'CREATE TABLE tmp(n)',
    'SELECT 1; SELECT 2', 'PRAGMA query_only=OFF', "ATTACH ':memory:' AS other"]) {
    const bad = await query(sql);
    assert.equal(bad.ok, false, sql);
    assert.equal(bad.columns.length, 0);
    assert.equal(bad.rows.length, 0);
  }
});

test('exploration shares cancellation and never grants a pass without a trace or result', async () => {
  const { runner, workers } = browser(() => {});
  const pending = runner.explore('python', null, 'while True: pass');
  runner.stop();
  const stopped = await pending;
  assert.equal(stopped.ok, false);
  assert.equal(stopped.trace.length, 0);
  assert.equal(stopped.output, '');
  const missing = runner.explore('sql', lessons[0].sql, 'SELECT 1');
  workers.at(-1).data.port.postMessage({ type: 'running' });
  workers.at(-1).data.port.postMessage({ type: 'done', ok: true, message: 'missing rows' });
  assert.equal((await missing).ok, false);
});

test('each of the 30 walkthroughs runs in the same engine as the challenges', async () => {
  const { runner } = browser(startWith(await engineForTests()));
  const python = require('../docs/sprint/python-guides.json');
  const sql = require('../docs/sprint/sql-guides.json');
  const samples = require('../docs/sprint/samples.json');
  for (const { day, python: pyTask, sql: sqlTask } of lessons) {
    const py = python[day], queries = sql[day].steps;
    assert.equal(queries.length, 3);
    assert.ok(samples[day].tables.length && samples[day].calls.length);
    for (const part of [py, ...queries]) {
      assert.ok(part.question && part.why && part.choices[part.correct]);
      assert.equal(new Set(part.choices).size, part.choices.length);
    }
    const trace = await runner.explore('python', pyTask, py.source);
    assert.equal(trace.ok, true, day + ' ' + trace.message);
    assert.equal(trace.trace.at(-1).event, 'done');
    assert.equal(trace.output.trim(), py.choices[py.correct], day);
    const demo = await runner.explore('python', pyTask, pyTask.solution + '\n' + samples[day].calls[0]);
    assert.equal(demo.ok, true, day + ' ' + demo.message);
    for (const { source } of queries) {
      const result = await runner.explore('sql', sqlTask, source);
      assert.equal(result.ok, true, day + ' ' + result.message);
      assert.ok(result.columns.length && result.rows.every(r => r.length === result.columns.length));
      assert.equal(result.truncated, false);
    }
  }
});
