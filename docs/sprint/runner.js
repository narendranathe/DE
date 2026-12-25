/* One module worker per attempt. Only the runtime comes from the CDN.
 * Learner code runs locally. A worker separates runs, it is not a security
 * sandbox for untrusted code. The UI must display results as plain text.
 *
 * explore(kind, item, source, onStatus) executes exactly the submitted script
 * or one read-only query against item.setup. It never grades or calls solve.
 * Python uses one-based lines. Each "line" precedes execution, "call" shows
 * bound arguments, "return" includes a short result (also for generator
 * yields), and "exception" records an error even when a later handler catches
 * it. Frames are outermost first, with the current frame last. Output is the
 * stdout prefix through that event. A successful run ends in "done" with
 * final module locals. Runtime failures retain the trace, syntax errors have
 * no executed steps. Limits are 400 steps, roughly 1 MB of trace, 10 frames,
 * 24 locals per frame, 180 characters per displayed value and 4,096 stdout
 * characters. When truncated, the last step can skip intervening work.
 * SQL preserves column position and order, even for duplicate column names.
 * Blobs, non-finite numbers and integers beyond JS precision become strings.
 */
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
from contextlib import closing, redirect_stdout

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

def explore_sql(task):
    import math, sqlite3
    clipped = False

    def cell(value):
        nonlocal clipped
        if isinstance(value, bytes):
            if len(value) > 148:
                clipped = True
                return "X'" + value[:148].hex() + "…'"
            return "X'" + value.hex() + "'"
        if isinstance(value, float) and not math.isfinite(value):
            return str(value)
        if isinstance(value, int) and abs(value) > 2**53 - 1:
            return str(value)
        if isinstance(value, str) and len(value) > 300:
            clipped = True
            return value[:299] + '…'
        return value

    with closing(sqlite3.connect(':memory:')) as db:
        db.executescript(task['setup'])
        db.execute('PRAGMA query_only = ON')
        db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 1048576)
        allowed = {sqlite3.SQLITE_SELECT, sqlite3.SQLITE_READ, sqlite3.SQLITE_FUNCTION, sqlite3.SQLITE_RECURSIVE}
        def authorize(action, table, column, database, trigger):
            if action not in allowed or (action == sqlite3.SQLITE_FUNCTION and column == 'load_extension'):
                return sqlite3.SQLITE_DENY
            return sqlite3.SQLITE_OK
        db.set_authorizer(authorize)
        cursor = db.execute(task['source'])
        if cursor.description is None:
            raise ValueError('Write a single query that returns rows.')
        clipped = len(cursor.description) > 40
        columns = [cell(col[0]) for col in cursor.description[:40]]
        rows = []
        for row in cursor:
            if len(rows) == 100:
                clipped = True
                break
            rows.append([cell(value) for value in row[:40]])
        message = f"{len(rows)} row{'s' if len(rows) != 1 else ''} returned."
        if clipped:
            message = 'Preview limited to 100 rows, 40 columns and 300 characters per cell.'
        return dict(ok=True, message=message, columns=columns, rows=rows, truncated=clipped)

def explore_python(task):
    import io, sys, types
    from collections import deque
    from itertools import islice
    trace, output, clipped = [], '', False
    budget = 1000000
    scope = {'__name__': '__main__', '__file__': 'script.py'}
    last_line, raised = 1, None

    class Console(io.TextIOBase):
        def write(self, text):
            nonlocal output, clipped
            remaining = 4096 - len(output)
            if len(text) > remaining:
                clipped = True
            output += text[:remaining]
            return len(text)

    def shorten(text, limit=180):
        nonlocal clipped
        if len(text) <= limit:
            return text
        clipped = True
        return text[:limit-1] + '…'

    def describe(value, depth=3):
        # Inspect bounded portions of built-ins. Calling a learner's __repr__
        # or consuming an iterator here could change the program being traced.
        nonlocal clipped
        kind = type(value)
        if kind in (str, bytes):
            if len(value) > 180:
                clipped = True
            return shorten(repr(value[:180]))
        if kind is int and value.bit_length() > 600:
            clipped = True
            return f'<integer of {value.bit_length()} bits>'
        if kind in (int, float, bool, complex, range, type(None)):
            return shorten(repr(value))
        if kind in (types.FunctionType, types.BuiltinFunctionType, types.ModuleType):
            return shorten(f'<{kind.__name__} {value.__name__}>')
        brackets = {list: ('[', ']'), tuple: ('(', ')'), dict: ('{', '}'),
                    set: ('{', '}'), deque: ('deque([', '])')}
        if kind not in brackets:
            return shorten(f'<{kind.__name__}>')
        if kind is set and not value:
            return 'set()'
        left, right = brackets[kind]
        if not depth and value:
            clipped = True
            return left + '…' + right
        if kind is dict:
            parts = [describe(k, depth-1) + ': ' + describe(v, depth-1)
                     for k, v in islice(value.items(), 8)]
        else:
            parts = [describe(v, depth-1) for v in islice(value, 8)]
        if len(value) > 8:
            clipped = True
            parts.append('…')
        if kind is tuple and len(value) == 1:
            right = ',)'
        return shorten(left + ', '.join(parts) + right)

    def snapshot(name, line, bindings):
        nonlocal clipped
        values = {}
        for key, value in bindings.items():
            if not isinstance(key, str) or key in ('__name__', '__builtins__', '__file__', '__doc__'):
                continue
            if len(values) == 24:
                clipped = True
                break
            values[shorten(key, 80)] = describe(value)
        return dict(name=shorten(name, 80), line=max(1, line or 1), locals=values)

    def observe(frame, event, arg):
        nonlocal last_line, raised, clipped, budget
        if frame.f_code.co_filename != 'script.py':
            return None
        module = frame.f_code.co_name == '<module>'
        last_line = max(1, frame.f_lineno or 1)
        if module and event in ('call', 'return'):
            return observe
        # A propagating exception also signals a return with a None argument.
        if event == 'return' and raised == id(frame):
            return observe
        raised = id(frame) if event == 'exception' else None
        if len(trace) >= 399 or budget <= 0:
            clipped = True
            return observe
        stack = []
        cursor = frame
        while cursor:
            if cursor.f_code.co_filename == 'script.py':
                name = cursor.f_code.co_name
                if len(stack) < 9 or name == '<module>':
                    stack.append(snapshot('module' if name == '<module>' else name,
                                          cursor.f_lineno, cursor.f_locals))
                else:
                    clipped = True
            cursor = cursor.f_back
        step = dict(line=last_line, event=event, frames=stack[::-1], output=output)
        if event == 'return':
            step['result'] = describe(arg)
        if event == 'exception':
            step['result'] = shorten(f'{arg[0].__name__}: {arg[1]}')
        trace.append(step)
        budget -= len(json.dumps(step))
        return observe

    code = compile(task['source'], 'script.py', 'exec', optimize=0)
    previous = sys.gettrace()
    ok, message = True, 'Script finished.'
    try:
        with redirect_stdout(Console()):
            sys.settrace(observe)
            try:
                exec(code, scope)
            finally:
                sys.settrace(previous)
    except BaseException as error:
        ok = False
        # Propagation ends at the outer call site. Point the summary at the
        # innermost line in the learner's script where the error occurred.
        failed_line = last_line
        tb = error.__traceback__
        while tb:
            if tb.tb_frame.f_code.co_filename == 'script.py':
                failed_line = tb.tb_lineno
            tb = tb.tb_next
        message = f'Line {failed_line} · {type(error).__name__}: {error}'[:2000]
    if ok or not trace or trace[-1]['event'] != 'exception' or budget <= 0 or len(trace) >= 399:
        final = dict(line=last_line, event='done' if ok else 'exception',
                     frames=[snapshot('module', last_line, scope)], output=output)
        if not ok:
            final['result'] = shorten(message)
        trace.append(final)
    if ok and clipped:
        message = 'Script finished. Some steps, values or output were shortened.'
    return dict(ok=ok, message=message, trace=trace, output=output, truncated=clipped)

def execute(task):
    if not task['explore']:
        ok, message = grade(task)
        return dict(ok=ok, message=message)
    try:
        return explore_python(task) if task['kind'] == 'python' else explore_sql(task)
    except BaseException as error:
        return dict(ok=False, message=''.join(traceback.format_exception_only(error)).strip()[:2000])

json.dumps(execute(json.loads(_exercise_json)))
`));
        if (output && !exercise.explore) result.message += '\n\nOutput\n' + output;
        port.postMessage({ type: 'done', ...result });
      } catch (err) {
        port.postMessage({ type: 'failed', message: running ? String(err).slice(-1200) : '' });
      }
    };
  }

  const script = '(' + workerMain.toString() + ')()';
  function stop() {
    if (cancel) cancel();
  }

  function execute(kind, item, source, onStatus, explore) {
    stop();
    const nonempty = value => typeof value === 'string' && value.trim().length > 0;
    const empty = !explore ? {} : kind === 'python' ? { trace: [], output: '', truncated: false } :
      { columns: [], rows: [], truncated: false };
    const invalid = message => Promise.resolve({ ...empty, ok: false, message });
    if (!nonempty(source)) return invalid('Write an answer first.');
    const exercise = { kind, source, explore };
    if (kind === 'python' && (explore || (item && nonempty(item.tests)))) {
      if (!explore) exercise.tests = item.tests;
    } else if (kind === 'sql' && item && typeof item.setup === 'string' &&
               (explore || (nonempty(item.setup) && Array.isArray(item.expected) &&
               item.expected.length && item.expected.every(Array.isArray)))) {
      exercise.setup = item.setup;
      if (!explore) exercise.expected = item.expected;
    } else {
      return invalid('Missing or invalid exercise data. Reload and try again.');
    }

    return new Promise(resolve => {
      let worker, url, port, timer, running = false, finished = false;
      function finish(ok, message, details = empty) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        if (port) port.close();
        if (worker) worker.terminate();
        if (url) URL.revokeObjectURL(url);
        cancel = null;
        resolve({ ...details, ok, message });
      }
      function status(text) {
        if (typeof onStatus === 'function') onStatus(text);
      }
      function failed() {
        finish(false, running ? 'The worker stopped before execution finished.' : loadFailure);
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
            status(explore ? (kind === 'sql' ? 'Running SQLite…' : 'Tracing Python…') :
              (kind === 'sql' ? 'Checking SQLite results…' : 'Running the Python assertions…'));
          } else if (running && data && data.type === 'done' && typeof data.ok === 'boolean' && nonempty(data.message)) {
            if (!explore) return finish(data.ok, data.message);
            const { trace, output, rows, columns, truncated } = data;
            if (kind === 'python' && Array.isArray(trace) && typeof output === 'string') {
              finish(data.ok, data.message, { trace, output, truncated: !!truncated });
            } else if (kind === 'sql' && Array.isArray(columns) && Array.isArray(rows)) {
              finish(data.ok, data.message, { rows, columns, truncated: !!truncated });
            } else if (!data.ok) finish(false, data.message);
            else failed();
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

  window.SprintRunner = {
    run: (kind, item, source, onStatus) => execute(kind, item, source, onStatus, false),
    explore: (kind, item, source, onStatus) => execute(kind, item, source, onStatus, true),
    stop,
  };
})();
