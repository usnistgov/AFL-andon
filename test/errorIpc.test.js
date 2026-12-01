'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const mainPath = path.resolve(__dirname, '../main.js');
const source = fs.readFileSync(mainPath, 'utf8');
const mainRequire = createRequire(mainPath);

async function setup(options = {}) {
  const handlers = new Map();
  const events = [];
  const streamCallbacks = new Map();
  const startupCalls = [];
  let sink;
  let operations;
  const app = Object.assign(new EventEmitter(), {
    whenReady: () => Promise.resolve(), exit(code) { startupCalls.push(['exit', code]); }, quit() {}
  });
  const runtime = Object.assign(new EventEmitter(), {
    pid: 200, ppid: 100, platform: 'linux', argv: [], env: {}, versions: {},
    stdin: {}, stdout: {}, stderr: {}
  });
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      startupCalls.push(['window']);
      this.webContents = { isDestroyed: () => false, send: (channel, payload) => events.push(payload) };
    }
    async loadFile() {}
  }
  class SSHOperations {
    constructor() {
      operations = this;
      this.config = options.config || { Sulphur: { host: 'sulphur' }, worker: { host: 'worker' } };
    }
    async initialize() {}
    async prepareTiledServer() {}
    async getServerLogSize() { return { success: true, size: 0 }; }
    async streamServerLog(name, offset, callbacks) {
      streamCallbacks.set(name, callbacks);
      return { offset, close() {} };
    }
  }
  class CombinedLogWriter {
    async append() {}
    async flush() {}
  }
  const logger = Object.fromEntries(['info', 'warn', 'error', 'debug'].map(level => [level, (...args) =>
    sink?.({ level, moduleName: 'main', text: args.join(' '), observedAt: Date.now() })
  ]));
  const mocks = {
    electron: {
      app, BrowserWindow, dialog: {
        showOpenDialog: async () => ({ canceled: true }),
        showErrorBox: (title, message) => startupCalls.push(['error', title, message])
      },
      ipcMain: { handle: (channel, callback) => handlers.set(channel, callback), on() {} }
    },
    './logger': { createLogger: () => logger, setLogSink: callback => { sink = callback; } },
    './sshOperations': SSHOperations,
    './installation': { async installAndon() { if (options.setupError) throw options.setupError; } },
    './combinedLog': { CombinedLogWriter },
    './termination': { signalExitCodes: {}, registerTerminationHandlers() {} }
  };
  if (options.profile) mocks['./tiled/profile'] = { loadTiledProfile: async () => options.profile };
  vm.runInNewContext(source, {
    require: name => mocks[name] || mainRequire(name),
    __dirname: path.dirname(mainPath), process: runtime, console, setTimeout, clearTimeout, URL,
    fetch: options.fetch, AbortSignal
  }, { filename: mainPath });
  await new Promise(resolve => setImmediate(resolve));
  const invoke = (channel, ...args) => handlers.get(channel)({ sender: {} }, ...args);
  return { operations, logger, streamCallbacks, invoke, events, startupCalls, errors: () => events.filter(event => event.type === 'error') };
}

test('a first-run setup failure displays the error and exits before creating a window', async () => {
  const failure = new Error('SSH setup check failed: connection refused');
  const { operations, startupCalls } = await setup({ setupError: failure });
  assert.equal(operations, undefined);
  assert.deepEqual(startupCalls, [
    ['error', 'AFL Andon setup failed', failure.message], ['exit', 1]
  ]);
});

test('failed SSH results preserve exact errors and command output with the affected server', async () => {
  const { operations, invoke, errors } = await setup();
  operations.startServer = async () => ({ success: false, sshDown: true, error: 'All configured authentication methods failed', output: 'Exact command output' });
  const result = await invoke('start-server', 'Sulphur');
  assert.equal(result.error, 'All configured authentication methods failed');
  assert.deepEqual(errors().map(event => [event.serverName, event.error]), [
    ['Sulphur', 'All configured authentication methods failed'], ['Sulphur', 'Exact command output']
  ]);
});

test('the bundled Tiled browser uses the local AFL proxy endpoint for health and search', async () => {
  const requests = [];
  const { invoke } = await setup({
    config: { tiled: {
      server_type: 'tiled', host: 'localhost', httpPort: 8001,
      config_file_location: '/profiles/http.yml', tiled_management: { type: 'afl_proxy' }
    } },
    profile: { mode: 'proxy', uri: 'http://tiled.example:8000/', apiKey: 'test-key' },
    fetch: async (url, options) => {
      requests.push({ url: String(url), headers: options.headers });
      return { ok: true, status: 200, json: async () => ({ data: [], meta: { count: 0 } }) };
    }
  });
  assert.equal((await invoke('tiled-ping', 'tiled')).ok, true);
  assert.equal((await invoke('tiled-search', 'tiled', {})).success, true);
  assert.ok(requests.length >= 3);
  assert.ok(requests.every(request => request.url.startsWith('http://localhost:8001/api/v1/')));
  assert.ok(requests.every(request => request.headers.Authorization === 'Apikey test-key'));
});

test('concurrent server operations attach their log errors to the correct server', async () => {
  const { operations, logger, invoke, errors } = await setup();
  const finish = {};
  operations.startServer = async name => {
    await new Promise(resolve => { finish[name] = resolve; });
    logger.error('socket: Permission denied');
    return { success: false, error: 'socket: Permission denied' };
  };
  const sulphur = invoke('start-server', 'Sulphur');
  const worker = invoke('start-server', 'worker');
  finish.worker();
  finish.Sulphur();
  await Promise.all([sulphur, worker]);
  assert.deepEqual(new Set(errors().map(event => event.serverName)), new Set(['Sulphur', 'worker']));
});

test('a startup traceback opens an error event before health checks finish or logs are activated', async () => {
  const { operations, streamCallbacks, invoke, errors } = await setup();
  let finishStartup;
  const gate = new Promise(resolve => { finishStartup = resolve; });
  operations.startServer = async (name, options) => {
    await options.onLaunched({ success: true, size: 0 });
    await gate;
    return { success: true };
  };
  const startup = invoke('start-server', 'Sulphur');
  await new Promise(resolve => setImmediate(resolve));
  const callbacks = streamCallbacks.get('Sulphur');
  callbacks.onData('Traceback (most recent call last):\n  File "/app/server.py", line 1\nOSE');
  assert.equal(errors().length, 0);
  callbacks.onData('rror: [Errno 98] Address already in use\n');
  assert.equal(errors().length, 1);
  assert.equal(errors()[0].serverName, 'Sulphur');
  assert.equal(errors()[0].error, 'Traceback (most recent call last):\n  File "/app/server.py", line 1\nOSError: [Errno 98] Address already in use');
  finishStartup();
  await startup;
});

test('status failures are reported once per incident and report again after recovery', async () => {
  const { operations, invoke, errors } = await setup();
  operations.getBatchServerStatus = async () => ({ success: false, error: 'Connection refused' });
  await invoke('get-batch-server-status', 'sulphur', 'Sulphur');
  await invoke('get-batch-server-status', 'sulphur', 'Sulphur');
  assert.equal(errors().length, 1);
  operations.getBatchServerStatus = async () => ({ success: true, sessions: [] });
  await invoke('get-batch-server-status', 'sulphur', 'Sulphur');
  operations.getBatchServerStatus = async () => ({ success: false, error: 'Connection refused' });
  await invoke('get-batch-server-status', 'sulphur', 'Sulphur');
  assert.equal(errors().length, 2);
});

test('rejected configuration changes report the full exception and server', async () => {
  const { operations, invoke, errors } = await setup();
  operations.updateServer = () => {};
  const failure = new Error('EACCES: permission denied, open launchers.json');
  operations.saveConfig = async () => { throw failure; };
  await assert.rejects(invoke('update-server', { serverName: 'Sulphur', serverConfig: {} }), /EACCES/);
  assert.equal(errors()[0].serverName, 'Sulphur');
  assert.equal(errors()[0].error, failure.stack);
});

test('canceling a file selection is not reported as an error', async () => {
  const { invoke, errors } = await setup();
  const result = await invoke('import-config');
  assert.equal(result.canceled, true);
  assert.equal(errors().length, 0);
});

for (const action of ['start', 'restart']) {
  test(`${action} with a live process and unavailable HTTP emits a warning without an error event`, async () => {
    const { operations, invoke, events, errors } = await setup();
    const warning = 'Server process started but HTTP is not reachable at http://localhost:5000/queue_state: fetch failed';
    operations[action === 'start' ? 'startServer' : 'restartServer'] = async () => ({
      success: true, degraded: true, warning, output: 'Server launch output'
    });
    const result = await invoke(`${action}-server`, 'Sulphur');
    assert.equal(result.success, true);
    assert.equal(result.degraded, true);
    assert.equal(errors().length, 0);
    assert.ok(events.some(event => event.type === 'data' && event.data.includes('[WARN]') && event.data.includes(warning)));
  });
}

test('unavailable Tiled health does not produce error events through the IPC boundary', async () => {
  const { invoke, errors } = await setup({
    config: { tiled: {
      server_type: 'tiled', host: 'localhost', httpPort: 8001,
      config_file_location: '/profiles/http.yml', tiled_management: { type: 'afl_proxy' }
    } },
    profile: { mode: 'proxy', uri: 'http://tiled.example:8000/', apiKey: 'test-key' },
    fetch: async () => { throw new Error('fetch failed'); }
  });
  const result = await invoke('tiled-ping', 'tiled');
  assert.equal(result.ok, false);
  assert.equal(errors().length, 0);
});


test('existing Tiled rejects raw lifecycle and SSH controls before touching the backend', async () => {
  const { operations, invoke } = await setup({ config: { observed: { server_type: 'tiled', tiled_mode: 'existing' } } });
  for (const name of ['startServer', 'stopServer', 'restartServer', 'getServerLog', 'joinServer', 'connectWithAvailableKeys']) {
    operations[name] = () => assert.fail(`unexpected backend operation ${name}`);
  }
  for (const channel of ['start-server', 'stop-server', 'restart-server', 'get-server-log', 'join-server', 'start-ssh-session', 'activate-server-log-stream']) {
    const result = await invoke(channel, 'observed');
    assert.equal(result.success, false);
    assert.match(result.error, /monitored only/);
  }
});

test('Tiled ping is a bounded metadata read and returns denial without an error modal', async () => {
  const { invoke, errors, operations } = await setup({
    config: { observed: { server_type: 'tiled', tiled_mode: 'existing', webview_url: 'http://127.0.0.1:8001/', config_file_location: '/profile.yml' } },
    profile: { mode: 'local', apiKey: 'test-key' },
    fetch: async (url, options) => {
      assert.equal(String(url), 'http://127.0.0.1:8001/api/v1/metadata/');
      assert.equal(options.method ?? 'GET', 'GET');
      assert.equal(options.headers.Authorization, 'Apikey test-key');
      assert.ok(options.signal instanceof AbortSignal);
      return { ok: false, status: 401 };
    }
  });
  operations.startServer = () => assert.fail('ping cannot start a service');
  const result = await invoke('tiled-ping', 'observed');
  assert.equal(result.statusCode, 401);
  assert.deepEqual(errors(), []);
});
