/* One module worker per attempt. Only the runtime comes from the CDN.
 * Learner code runs locally. A worker separates runs, it is not a security
 * sandbox for untrusted code. The UI must display messages as plain text. */
(function () {
  'use strict';

  const PY_VER = '314.0.7';
  const base = 'https://cdn.jsdelivr.net/pyodide/v' + PY_VER + '/full/';
  const loadFailure = 'Could not load the browser runtime. Check your connection to cdn.jsdelivr.net and retry.';
  let cancel = null;

  // This function is copied into a fresh module worker. Its message port stays
  // private so prints and ordinary worker messages cannot signal a pass.
  function workerMain() {
    self.onmessage = async function (event) {
      self.onmessage = null;
      const { port, base, exercise } = event.data;
      let running = false;
      try {
        const { loadPyodide } = await import(base + 'pyodide.mjs');
        const py = await loadPyodide({ indexURL: base });
        // Pyodide 314 includes sqlite3 in the standard library.
        if (exercise.kind === 'sql') py.runPython('import sqlite3');
        py.globals.set('_exercise_json', JSON.stringify(exercise));
        let output = '';
        const decoder = new TextDecoder();
        const capture = { write(bytes) {
          if (output.length < 2000) output += decoder.decode(bytes.subarray(0, 2000 - output.length), { stream: true });
          return bytes.length;
        } };
        py.setStdout(capture);
        py.setStderr(capture);
        port.postMessage({ type: 'running' });
        running = true;
        const result = JSON.parse(py.runPython(String.raw`
import ast, json, traceback
from contextlib import closing

def check_sql(task):
    import sqlite3
    expected = task['expected']
    with closing(sqlite3.connect(':memory:')) as db:
        db.executescript(task['setup'])
        db.execute('PRAGMA query_only = ON')
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 1048576)
        for reverse in (0, 1):
            db.execute(f'PRAGMA reverse_unordered_selects = {reverse}')
            cursor = db.execute(task['source'])
            if cursor.description is None:
                return False, 'Write a single query that returns rows.'
            # One extra row is enough to detect an overlong or infinite result.
            got = [list(r) for r in cursor.fetchmany(len(expected) + 1)]
            if got != expected:
                reason = ('Changing scan order changed the result. Check ORDER BY and tie breakers.'
                          if reverse else 'The rows differ. Check the values and order.')
                if len(got) > len(expected):
                    reason += ' Showing only the first extra row.'
                return False, f'{reason}\nExpected {str(expected)[:800]}\nReceived {str(got)[:800]}'
    return True, f'All {len(expected)} sample rows matched in both scan orders.'

def check_python(task):
    tests = task['tests']
    checks = ast.parse(tests).body
    if not checks or not all(isinstance(stmt, ast.Assert) for stmt in checks):
        return False, 'The sample assertions are missing or invalid.'
    suite = compile(tests, 'checks.py', 'exec', optimize=0)
    scope = {'__name__': 'practice_solution'}
    exec(compile(task['source'], 'solve.py', 'exec', optimize=0), scope)
    if not callable(scope.get('solve')):
        return False, 'Define a function named solve with the given arguments.'
    exec(suite, {'solve': scope['solve']})
    return True, f'All {len(checks)} sample assertions passed.'

def grade(task):
    try:
        if task['kind'] == 'sql':
            return check_sql(task)
        if task['kind'] == 'python':
            return check_python(task)
        return False, 'Unknown exercise.'
    except BaseException as error:
        lines = []
        for frame in traceback.extract_tb(error.__traceback__):
            if frame.filename == 'checks.py':
                lines.append('Failed check  ' + task['tests'].splitlines()[frame.lineno - 1])
            if frame.filename == 'solve.py':
                lines.append(f'Line {frame.lineno} in {frame.name}')
        lines.append(''.join(traceback.format_exception_only(error)).strip())
        return False, '\n'.join(lines)[:2000]

json.dumps(grade(json.loads(_exercise_json)))
`));
        const [ok, message] = result;
        port.postMessage({ type: 'done', ok, message: output ? message + '\n\nOutput\n' + output : message });
      } catch (err) {
        port.postMessage({ type: 'failed', message: running ? String(err).slice(-1200) : '' });
      }
    };
  }

  const script = '(' + workerMain.toString() + ')()';
  function stop() {
    if (cancel) cancel();
  }

  function run(kind, item, source, onStatus) {
    stop();
    const nonempty = value => typeof value === 'string' && value.trim().length > 0;
    if (!nonempty(source)) return Promise.resolve({ ok: false, message: 'Write an answer first.' });
    const exercise = { kind, source };
    if (kind === 'python' && item && nonempty(item.tests)) {
      exercise.tests = item.tests;
    } else if (kind === 'sql' && item && nonempty(item.setup) && Array.isArray(item.expected) &&
               item.expected.length && item.expected.every(Array.isArray)) {
      exercise.setup = item.setup;
      exercise.expected = item.expected;
    } else {
      return Promise.resolve({ ok: false, message: 'Missing or invalid exercise data. Reload and try again.' });
    }

    return new Promise(resolve => {
      let worker, url, port, timer, running = false, finished = false;
      function finish(ok, message) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (port) port.close();
        if (worker) worker.terminate();
        if (url) URL.revokeObjectURL(url);
        cancel = null;
        resolve({ ok, message });
      }
      function status(text) {
        if (typeof onStatus === 'function') onStatus(text);
      }
      function failed() {
        finish(false, running ? 'The worker stopped before the checks finished.' : loadFailure);
      }
      cancel = () => finish(false, 'Stopped. Run again when ready.');
      try {
        const channel = new MessageChannel();
        port = channel.port1;
        const file = window.location.protocol === 'file:';
        if (!file) url = URL.createObjectURL(new Blob([script], { type: 'text/javascript' }));
        worker = new Worker(url || 'data:text/javascript;charset=utf-8,' + encodeURIComponent(script), { type: 'module' });
        worker.onerror = worker.onmessageerror = port.onmessageerror = failed;
        port.onmessage = ({ data }) => {
          if (finished) return;
          if (data && data.type === 'running' && !running) {
            running = true;
            clearTimeout(timer);
            timer = setTimeout(() => finish(false, 'Time limit of 5 seconds reached. Check for an endless loop or query.'), 5000);
            status(kind === 'sql' ? 'Checking SQLite results…' : 'Running the Python assertions…');
          } else if (running && data && data.type === 'done' && typeof data.ok === 'boolean' && nonempty(data.message)) {
            finish(data.ok, data.message);
          } else if (running && data && data.type === 'failed' && nonempty(data.message)) {
            finish(false, data.message);
          } else {
            failed();
          }
        };
        timer = setTimeout(failed, 60000);
        worker.postMessage({ port: channel.port2, base, exercise }, [channel.port2]);
        status('Loading ' + (kind === 'sql' ? 'SQLite' : 'Python') + ' in this browser. The first run needs a connection.');
      } catch (_) {
        finish(false, 'Could not start the worker. Enable module workers in a modern browser and retry.');
      }
    });
  }

  window.SprintRunner = { run, stop };
})();
