'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const { ErrorDialog, ServerLogErrors, inferErrorServers, ipcErrorServers } = require('../errorReporting');
const { decodeLogChunk, stripTerminalControl } = require('../allLogs');

function setupDialog() {
  const html = fs.readFileSync(path.join(__dirname, '../index.html'), 'utf8');
  function element(tag) {
    const listeners = new Map();
    return {
      tag, children: [], textContent: '', open: false, modalCalls: 0, style: {}, dataset: {},
      addEventListener(type, callback) { listeners.set(type, callback); },
      dispatch(type, event = {}) { listeners.get(type)?.(event); },
      replaceChildren() { this.children = []; },
      append(...children) { this.children.push(...children); },
      appendChild(child) { this.children.push(child); },
      setAttribute() {},
      showModal() { assert.equal(this.tag, 'dialog'); this.open = true; this.modalCalls += 1; },
      close() { this.open = false; this.dispatch('close'); }
    };
  }
  const elements = Object.fromEntries([...html.matchAll(/<([\w-]+)\b[^>]*\bid="([^"]+)"/g)]
    .map(([, tag, id]) => [id, element(tag)]));
  let copied;
  const document = {
    getElementById: id => elements[id], createElement: element
  };
  const notifications = new ErrorDialog(document, { writeText(text) { copied = text; } });
  return { notifications, elements, document, copied: () => copied };
}

function setupRenderer(invoke, options = {}) {
  const { elements, document } = setupDialog();
  const rendererPath = path.resolve(__dirname, '../renderer.js');
  const rendererRequire = createRequire(rendererPath);
  const listeners = new Map();
  const windowListeners = new Map();
  let initialize;
  document.addEventListener = (type, callback) => { if (type === 'DOMContentLoaded') initialize = callback; };
  document.querySelector = selector => selector.includes('.close') ? document.createElement('span') : null;
  const logs = [];
  const logger = Object.fromEntries(['info', 'debug', 'error', 'warn'].map(level => [level, (...args) => {
    logs.push({ level, text: args.join(' ') });
  }]));
  const mocks = {
    electron: { ipcRenderer: { on: (channel, callback) => listeners.set(channel, callback), invoke, send() {} }, clipboard: { writeText() {} } },
    './logger': { createLogger: () => logger, setLogSink() {} },
    '@xterm/xterm': {}, '@xterm/addon-fit': {}, jsoneditor: {}
  };
  const context = vm.createContext({
    __dirname: path.dirname(rendererPath), document, global: { fetch: options.fetch }, AbortController,
    window: { addEventListener: (type, callback) => windowListeners.set(type, callback) },
    setTimeout: () => 0, setInterval: () => 0, clearTimeout() {},
    require: name => mocks[name] || rendererRequire(name)
  });
  vm.runInContext(fs.readFileSync(rendererPath, 'utf8'), context, { filename: rendererPath });
  vm.runInContext("config = { Sulphur: { host: 'sulphur' } }; loadPaths = loadConfig = async () => {}; renderServers = () => {};", context);
  return { context, elements, listeners, windowListeners, logs, initialize: () => initialize() };
}

test('queued errors block through Copy, Escape and backdrop clicks until Clear Errors', () => {
  const { notifications, elements, copied } = setupDialog();
  const exact = 'OSError: [Errno 98] Address already in use\n  <script>alert("error")</script>';
  notifications.report('Sulphur', exact, 1000);
  notifications.report('Sulphur', exact, 1001);
  notifications.report('worker', 'Permission denied', 1002);
  notifications.initialize();
  const dialog = elements['error-dialog'];
  assert.equal(dialog.open, true);
  assert.equal(dialog.modalCalls, 1);
  const entries = elements['error-list'].children;
  assert.equal(entries.length, 2);
  assert.equal(entries[0].children[0].textContent, 'Sulphur');
  assert.equal(entries[0].children[2].textContent, exact);
  assert.deepEqual(entries[0].children[2].children, []);

  let prevented = false;
  dialog.dispatch('cancel', { preventDefault() { prevented = true; } });
  dialog.dispatch('click', { target: dialog });
  assert.equal(prevented, true);
  assert.equal(dialog.open, true);
  elements['copy-errors'].dispatch('click');
  assert.equal(copied(), '[1970-01-01T00:00:01.000Z] Sulphur\n' + exact + '\n\n[1970-01-01T00:00:01.002Z] worker\nPermission denied');
  assert.equal(dialog.open, true);
  assert.equal(notifications.errors.size, 2);
  // Even an unexpected close cannot leave unresolved errors hidden.
  dialog.close();
  assert.equal(dialog.open, true);
  elements['clear-errors'].dispatch('click');
  assert.equal(dialog.open, false);
  assert.equal(notifications.errors.size, 0);
  notifications.report('Sulphur', exact);
  assert.equal(dialog.open, true);
});

test('acknowledged polling failures stay acknowledged until recovery or a different error', () => {
  const { notifications, elements } = setupDialog();
  notifications.initialize();
  notifications.reportOnce('health:Sulphur', 'Sulphur', 'Connection refused');
  notifications.clear();
  notifications.reportOnce('health:Sulphur', 'Sulphur', 'Connection refused');
  assert.equal(elements['error-dialog'].open, false);
  notifications.reportOnce('health:Sulphur', 'Sulphur', 'Request timed out');
  assert.equal(elements['error-dialog'].open, true);
  notifications.clear();
  notifications.resolve('health:Sulphur');
  notifications.reportOnce('health:Sulphur', 'Sulphur', 'Request timed out');
  assert.equal(elements['error-dialog'].open, true);
});

test('clipboard failures retain the original error and keep Andon blocked', () => {
  const { notifications, elements } = setupDialog();
  notifications.initialize();
  notifications.report('Sulphur', 'Original error');
  notifications.clipboard.writeText = () => { throw new Error('Clipboard unavailable'); };
  notifications.copy();
  assert.equal(notifications.errors.size, 2);
  assert.equal(elements['error-dialog'].open, true);
  assert.ok([...notifications.errors.values()].some(entry => entry.text.includes('Clipboard unavailable')));
});

test('tracebacks survive chunk boundaries and concurrent server output without alteration', () => {
  const errors = [];
  const collector = new ServerLogErrors((serverName, text) => errors.push({ serverName, text }));
  const remainders = new Map();
  function feed(serverName, data) {
    const decoded = decodeLogChunk(remainders.get(serverName), stripTerminalControl(data));
    remainders.set(serverName, decoded.remainder);
    collector.consume(serverName, decoded.lines);
  }
  feed('Sulphur', 'Traceback (most recent ca');
  feed('worker', '[2026-11-05] WARNING in driver: continuing\n');
  feed('Sulphur', 'll last):\r\n  File "/app/launcher.py", line 244\r\n    server.run()\r\nOSE');
  assert.equal(errors.length, 0);
  feed('worker', '\u001b[31mERROR:driver:Permission denied\u001b[0m\n');
  feed('Sulphur', 'rror: [Errno 98] Address already in use\r\n');
  assert.deepEqual(errors, [
    { serverName: 'worker', text: 'ERROR:driver:Permission denied' },
    { serverName: 'Sulphur', text: 'Traceback (most recent call last):\n  File "/app/launcher.py", line 244\n    server.run()\nOSError: [Errno 98] Address already in use' }
  ]);
});

test('error levels and bare exceptions are collected while warnings and ordinary text remain logs', () => {
  const errors = [];
  const collector = new ServerLogErrors((server, text) => errors.push(text));
  collector.consume('Sulphur', [
    '[2026-11-05 16:15:51] ERROR in driver: exact message',
    '[ERROR] [driver] exact message',
    '2026-11-05 16:15:51,000 - driver - CRITICAL - exact message',
    'ValueError: invalid input',
    '/app/start.sh: line 10: python: command not found',
    'UserWarning: CUDA driver is old',
    'INFO:driver:No errors found',
    'The error rate is zero'
  ]);
  assert.equal(errors.length, 5);
  collector.consume('Andon', ['[ERROR] Application errors arrive separately']);
  assert.equal(errors.length, 5);
});

test('server names are matched independently of overlapping names and IPC hosts', () => {
  const config = { tiled: { host: 'localhost' }, 'tiled NAS': { host: 'nas' }, Sulphur: { host: '192.0.2.20' } };
  assert.deepEqual(inferErrorServers('tiled NAS: failed', config), ['tiled NAS']);
  assert.deepEqual(inferErrorServers('Failed to connect to 192.0.2.20', config), ['Sulphur']);
  assert.deepEqual(inferErrorServers('Application failed', config), ['Andon']);
  assert.deepEqual(ipcErrorServers('get-batch-server-status', ['192.0.2.20', 'Sulphur'], config), ['Sulphur']);
  assert.deepEqual(ipcErrorServers('update-server', [{ serverName: 'Sulphur' }], config), ['Sulphur']);
  assert.deepEqual(ipcErrorServers('start-server', ['missing'], config), ['missing']);
});

test('the renderer receives errors before initialization and on every tab, with replay protection', async () => {
  const event = { sequence: 1, serverName: 'Sulphur', type: 'error', error: 'Exact startup error' };
  const { context, elements, listeners, windowListeners, initialize } = setupRenderer(async () => ({ events: [event], latestSequence: 1 }));
  listeners.get('server-log-stream')({}, event);
  await initialize();
  assert.equal(elements['error-dialog'].open, true);
  assert.equal(elements['error-list'].children[0].children[2].textContent, event.error);
  elements['clear-errors'].dispatch('click');
  listeners.get('server-log-stream')({}, event);
  assert.equal(elements['error-dialog'].open, false);
  vm.runInContext("activeTab = 'settings';", context);
  listeners.get('server-log-stream')({}, { ...event, sequence: 2, error: 'New server failure' });
  assert.equal(elements['error-dialog'].open, true);
  elements['clear-errors'].dispatch('click');
  windowListeners.get('unhandledrejection')({ reason: new Error('Renderer failure') });
  assert.equal(elements['error-dialog'].open, true);
  assert.match(elements['error-list'].children[0].children[2].textContent, /Renderer failure/);
});

test('failed server controls use the blocking dialog with the exact returned error and output', async () => {
  const { context, elements, initialize } = setupRenderer(async channel => channel === 'get-session-log-events'
    ? { events: [] } : { success: false, error: 'Exact authentication failure', output: 'SSH diagnostic output' });
  await initialize();
  await context.controlServer('Sulphur', 'start');
  assert.equal(elements['error-dialog'].open, true);
  assert.deepEqual(elements['error-list'].children.map(entry => entry.children[2].textContent), [
    'Exact authentication failure', 'SSH diagnostic output'
  ]);
});

test('queue health warnings do not block Andon and repeat only after recovery or a changed reason', async () => {
  const { context, elements, logs, initialize } = setupRenderer(async () => ({ events: [] }));
  await initialize();
  vm.runInContext("startedServers.add('Sulphur');", context);
  elements['Sulphur-http-status'] = {};
  const screen = { success: true, status: true };
  const unavailable = { ok: false, state: null, reason: 'Cannot reach queue_state: fetch failed' };
  context.updateServerStatusUI('Sulphur', screen, unavailable);
  context.updateServerStatusUI('Sulphur', screen, unavailable);
  assert.equal(elements['Sulphur-http-status'].textContent, 'SERVER DOWN');
  assert.equal(elements['Sulphur-http-status'].title, unavailable.reason);
  assert.equal(logs.filter(entry => entry.level === 'warn').length, 1);
  context.updateServerStatusUI('Sulphur', screen, { ok: true, state: 'ready' });
  context.updateServerStatusUI('Sulphur', screen, unavailable);
  context.updateServerStatusUI('Sulphur', screen, { ...unavailable, reason: 'Request timed out' });
  assert.equal(logs.filter(entry => entry.level === 'warn').length, 3);
  assert.equal(logs.some(entry => entry.level === 'error'), false);
  assert.equal(elements['error-dialog'].open, false);
  assert.equal(elements['error-list'].children.length, 0);
});

for (const action of ['start', 'restart']) {
  test(`${action} with unreachable HTTP remains usable without activating Clear Errors`, async () => {
    const warning = 'Server process started but HTTP is not reachable at http://localhost:5000/queue_state: fetch failed';
    const { context, elements, logs, initialize } = setupRenderer(async channel => {
      if (channel === `${action}-server`) return { success: true, degraded: true, warning, output: 'Server launch output' };
      if (channel === 'activate-server-log-stream') return { success: true, status: 'connected', chunks: [] };
      if (channel === 'get-server-status') return { success: true, status: true };
      return { events: [] };
    }, { fetch: async () => { throw new Error('fetch failed'); } });
    await initialize();
    await context.controlServer('Sulphur', action);
    assert.equal(vm.runInContext("startedServers.has('Sulphur')", context), true);
    assert.equal(elements['error-dialog'].open, false);
    assert.equal(elements['error-list'].children.length, 0);
    assert.ok(logs.some(entry => entry.level === 'warn' && entry.text.includes(warning)));
    assert.equal(logs.some(entry => entry.level === 'error'), false);
  });
}

test('a rejected Tiled health request becomes a nonblocking queue warning', async () => {
  const { context, elements, logs, initialize } = setupRenderer(async channel => {
    if (channel === 'tiled-ping') throw new Error('fetch failed');
    if (channel === 'get-server-status') return { success: true, status: true };
    return { events: [] };
  });
  await initialize();
  vm.runInContext("config.Sulphur.server_type = 'tiled'; startedServers.add('Sulphur');", context);
  await context.updateServerStatus('Sulphur');
  assert.ok(logs.some(entry => entry.level === 'warn' && entry.text.includes('fetch failed')));
  assert.equal(logs.some(entry => entry.level === 'error'), false);
  assert.equal(elements['error-dialog'].open, false);
});

test('an SSH status error still blocks even when HTTP health is unavailable', async () => {
  const { context, elements, initialize } = setupRenderer(async () => ({ events: [] }));
  await initialize();
  vm.runInContext("startedServers.add('Sulphur');", context);
  context.updateServerStatusUI('Sulphur', { success: false, error: 'SSH authentication failed' },
    { ok: false, reason: 'fetch failed' });
  assert.equal(elements['error-dialog'].open, true);
  assert.equal(elements['error-list'].children[0].children[2].textContent, 'SSH authentication failed');
});

function restFixture(overrides = {}) {
  return { host: 'workstation', httpPort: 5005, username: 'operator', active: true,
    server_type: 'module', server_module: 'AFL.automation.prepare.OT2Prepare -i', ...overrides };
}

async function setupRestDashboard(config, fetch, extraIpc) {
  const calls = [];
  const requests = [];
  const harness = setupRenderer(async (channel, ...args) => {
    calls.push([channel, ...args]);
    const reply = extraIpc?.(channel, ...args);
    if (reply !== undefined) return reply;
    if (channel === 'get-servers-by-host') return { workstation: Object.keys(config) };
    if (channel.includes('server-status')) return { success: false, sshDown: true, error: 'SSH command timed out' };
    return { events: [] };
  }, { fetch: async (url, options) => { requests.push(String(url)); return fetch(String(url), options); } });
  await harness.initialize();
  calls.length = 0;
  harness.context.fixtureConfig = config;
  vm.runInContext('config = fixtureConfig;', harness.context);
  for (const name of Object.keys(config)) {
    harness.elements[`${name}-screen-status`] = { textContent: 'SSH UP' };
    harness.elements[`${name}-http-status`] = {};
  }
  return { ...harness, calls, requests };
}

for (const [body, label] of [['Paused', 'SERVER PAUSED'], ['Active', 'SERVER BUSY'], ['Busy', 'SERVER BUSY'], ['Ready', 'SERVER READY']]) {
  test(`individual REST refresh displays ${body} without probing SSH`, async () => {
    const { context, calls, requests, elements } = await setupRestDashboard({ ot2: restFixture() },
      async () => ({ ok: true, text: async () => body }));
    await context.updateServerStatus('ot2');
    assert.deepEqual(calls, []);
    assert.deepEqual(requests, ['http://workstation:5005/queue_state']);
    assert.equal(elements['ot2-http-status'].textContent, label);
    assert.equal(elements['ot2-screen-status'].hidden, true);
    assert.equal(elements['error-dialog'].open, false);
  });
}

for (const [kind, label, fetch] of [
  ['no reply', 'API NOT RESPONDING', async () => { throw new Error('fetch failed'); }],
  ['timeout', 'API NOT RESPONDING', async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); }],
  ['HTTP error', 'API HTTP 503', async () => ({ ok: false, status: 503 })],
  ['empty body', 'API STATE UNKNOWN', async () => ({ ok: true, text: async () => '' })]
]) {
  test(`REST ${kind} is visible without an SSH probe or modal`, async () => {
    const { context, calls, elements } = await setupRestDashboard({ ot2: restFixture() }, fetch);
    await context.batchUpdateServerStatuses();
    assert.deepEqual(calls, []);
    assert.equal(elements['ot2-http-status'].textContent, label);
    assert.equal(elements['ot2-screen-status'].hidden, true);
    assert.equal(elements['error-dialog'].open, false);
  });
}

test('mixed polling probes only non-REST SSH cards and isolates their failures', async () => {
  const { context, calls, requests, elements } = await setupRestDashboard({
    ot2: restFixture(), uv: restFixture({ status_url: 'http://workstation:5051/queue_state', device: true }),
    inactive: restFixture({ active: false, httpPort: 5006 }),
    simple: restFixture({ device: true, status_url: 'http://workstation:8080/health' }),
    tiled: restFixture({ server_type: 'tiled', status_url: 'http://workstation:8001/healthz' })
  }, async () => ({ ok: true, text: async () => 'Paused' }));
  vm.runInContext("['ot2', 'simple', 'tiled'].forEach(name => startedServers.add(name));", context);
  await context.batchUpdateServerStatuses();
  assert.deepEqual(calls, [['get-servers-by-host'], ['get-batch-server-status', 'workstation', 'simple']]);
  assert.deepEqual(requests.sort(), ['http://workstation:5005/queue_state', 'http://workstation:5051/queue_state']);
  assert.equal(elements['ot2-http-status'].textContent, 'SERVER PAUSED');
  assert.equal(elements['uv-http-status'].textContent, 'SERVER PAUSED');
  assert.equal(elements['simple-screen-status'].textContent, 'SSH DOWN');
  assert.equal(elements['tiled-http-status'].textContent, 'SERVER DOWN');
  assert.deepEqual(elements['error-list'].children.map(entry => entry.children[0].textContent).sort(), ['simple', 'tiled']);
});

for (const action of ['start', 'stop', 'restart', 'log']) {
  test(`REST ${action} still reports explicit SSH management errors`, async () => {
    const channel = action === 'log' ? 'get-server-log' : `${action}-server`;
    const { context, calls, elements } = await setupRestDashboard({ ot2: restFixture() },
      async () => { throw new Error('unneeded fetch'); },
      name => name === channel ? { success: false, sshDown: true, error: 'Exact management failure' } : undefined);
    if (action === 'log') await context.viewServerLog('ot2');
    else await context.controlServer('ot2', action);
    assert.deepEqual(calls, [action === 'log' ? [channel, 'ot2', 200] : [channel, 'ot2']]);
    assert.equal(elements['error-dialog'].open, true);
    assert.equal(elements['error-list'].children[0].children[2].textContent, 'Exact management failure');
    assert.equal(elements['ot2-screen-status'].hidden, action === 'log' ? undefined : true);
  });
}


test('existing Tiled auto-checks and offers only Check connection; managed and legacy retain controls', async () => {
  const card = { server_type: 'tiled', host: 'localhost', httpPort: 8001, active: true };
  let health = { ok: false, statusCode: 403, reason: 'HTTP 403' };
  const { context, calls, elements } = await setupRestDashboard({
    observer: { ...card, tiled_mode: 'existing' }, managed: { ...card, tiled_mode: 'managed' }, legacy: card
  }, () => assert.fail('Tiled uses its native IPC'), channel => channel === 'tiled-ping' ? health : undefined);
  await context.batchUpdateServerStatuses();
  assert.deepEqual(calls.splice(0), [['tiled-ping', 'observer']]);
  assert.equal(elements['observer-http-status'].textContent, 'API HTTP 403');
  assert.equal(elements['observer-screen-status'].hidden, true);
  assert.equal(elements['error-dialog'].open, false);
  health = { ok: false, reason: 'fetch failed' };
  await context.updateServerStatus('observer');
  assert.deepEqual(calls.splice(0), [['tiled-ping', 'observer']]);
  assert.equal(elements['observer-http-status'].textContent, 'API NOT RESPONDING');
  health = { ok: true, statusCode: 200, state: 'ready' };
  for (const name of ['observer', 'managed', 'legacy']) {
    const buttons = context.createServerControls(name).children.find(child => child.className === 'controls').children;
    const expected = ['Check connection'];
    if (name !== 'observer') expected.push('Start', 'Stop', 'Restart', 'View Log', 'Join');
    assert.deepEqual(buttons.map(button => button.textContent), expected);
    await buttons[0].onclick();
    assert.deepEqual(calls.splice(0), [['tiled-ping', name]]);
    assert.equal(elements[`${name}-http-status`].textContent, 'SERVER READY');
    if (name !== 'observer') assert.equal(elements[`${name}-screen-status`].textContent, 'SSH UP');
  }
});

test('Tiled mode is selectable and restored when the Add/Edit form is reopened', async () => {
  const card = { server_type: 'tiled', host: 'localhost', httpPort: 8001, active: true, config_file_location: '/tiled.yml' };
  const saved = { legacy: card };
  const { context, elements } = await setupRestDashboard(saved, undefined, (channel, payload) => {
    if (!['add-server', 'update-server'].includes(channel)) return;
    saved[payload.serverName] = JSON.parse(JSON.stringify(payload.serverConfig));
    return { success: true };
  });
  const form = elements['server-form'];
  form.elements = elements;
  form.reset = () => {};
  context.documentForTest = elements;
  vm.runInContext(`
    document.querySelector = () => ({});
    for (const element of Object.values(documentForTest)) element.closest = () => ({ style: {} });
    Option = function () {};
  `, context);
  const mode = elements['server-tiled-mode'];
  context.openServerModal();
  assert.equal(elements['tiled-mode-group'].style.display, 'none');
  elements['server-type'].value = 'tiled';
  context.updateServerTypeFields();
  assert.equal(elements['tiled-mode-group'].style.display, 'block');
  assert.equal(mode.value, 'managed');
  mode.value = 'existing';
  elements['server-name'].value = 'observed';
  elements['server-config-file-location'].value = '/tiled.yml';
  await context.handleServerFormSubmit({ preventDefault() {}, target: form });
  assert.equal(saved.observed.tiled_mode, 'existing');
  context.openServerModal('observed');
  assert.equal(mode.value, 'existing');
  mode.value = 'managed';
  await context.handleServerFormSubmit({ preventDefault() {}, target: form });
  assert.equal(saved.observed.tiled_mode, 'managed');
  context.openServerModal('observed');
  assert.equal(mode.value, 'managed');
  context.openServerModal('legacy');
  assert.equal(mode.value, 'managed');
  assert.equal(saved.legacy.tiled_mode, undefined);
});
