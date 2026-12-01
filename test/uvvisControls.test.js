const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const vm = require('node:vm');
const { mountUvvisControls, uvvisGuestRequest } = require('../uvvisControls');

const origin = 'http://spectrometer.invalid:5051';
const uid = 'QD-12345678-abcd-abcd-abcd-123456789abc';
const newer = 'QD-22345678-abcd-abcd-abcd-123456789abc';
const html = readFileSync(path.join(__dirname, '../index.html'), 'utf8');
const card = { active: true, host: 'spectrometer.invalid', httpPort: 5051, instrument_controls: {uvvis: true},
  server_type: 'module', server_module: 'AFL.automation.instrument.SeabreezeUVVis -i' };
const flush = () => new Promise(resolve => setImmediate(resolve));

function fixture(t) {
  t.mock.timers.enable({apis: ['setTimeout']});
  const state = { traces: [], historyState: 'Ready', queueState: 'Ready', canAcquire: true,
    records: [], available: true, auth: 'fixture-token', receipt: uid, url: origin + '/new' };
  const requests = [];
  function element() {
    return { hidden: false, disabled: false, value: '', children: [], attrs: {}, style: {}, textContent: '',
      setAttribute(key, value) { this.attrs[key] = String(value); },
      toggleAttribute(key, value) { this[key] = value; },
      append(...children) { this.children.push(...children); },
      prepend(...children) { this.children.unshift(...children); },
      replaceChildren() { this.children = []; this.textContent = ''; },
      addEventListener(type, callback) { this[type] = callback; } };
  }
  const nodes = Object.fromEntries([...html.matchAll(/<[^>]+\bid="((?:uvvis-controls|uvvis-[^"]+))"[^>]*>/g)].map(([tag, id]) => {
    const node = element();
    node.value = tag.match(/\bvalue="([^"]*)"/)?.[1] ?? '';
    node.disabled = /\bdisabled\b/.test(tag);
    node.hidden = /\bhidden\b/.test(tag);
    return [id, node];
  }));
  nodes['uvvis-exposure'].value = '4';
  nodes['uvvis-frames'].value = '5';
  const document = Object.assign(element(), { getElementById: id => nodes[id], createElementNS: element, createElement: element });
  const webview = Object.assign(element(), {
    getURL: () => state.url,
    executeJavaScript: script => vm.runInNewContext(script, {
      location: new URL(state.url), AbortSignal, setTimeout, clearTimeout,
      login: async () => state.auth,
      fetch: async (url, options) => {
        const parsed = new URL(url, origin);
        assert.equal(parsed.origin, origin);
        requests.push({ path: parsed.pathname, method: options.method ?? 'GET',
          body: options.body && JSON.parse(options.body), auth: options.headers?.Authorization });
        if (parsed.pathname === '/uvvis_history') return {ok: state.available, json: async () => ({
          state: state.historyState, can_acquire: state.canAcquire, traces: state.traces
        })};
        if (parsed.pathname === '/queue_state') return {ok: true, text: async () => state.queueState};
        if (parsed.pathname === '/get_queue') return {ok: true, json: async () => [state.records, [], []]};
        if (parsed.pathname === '/enqueue') return {ok: true, text: async () => state.receipt};
        throw new Error('Unexpected mock route: ' + parsed.pathname);
      }
    })
  });
  const controller = mountUvvisControls(document, webview);
  const show = () => { controller.show(card); webview['dom-ready'](); };
  const posts = () => requests.filter(request => request.method === 'POST');
  const poll = async () => { t.mock.timers.tick(2000); await flush(); };
  return { state, requests, nodes, document, controller, show, posts, poll };
}

test('all five controls share one non-wrapping row above the inline SVG', () => {
  const row = html.match(/<div id="uvvis-controls">([\s\S]*?)<\/div>/)?.[1];
  assert.ok(row, 'missing controls row');
  assert.match(row, /Integration time \(s\)[\s\S]*Frames[\s\S]*>Raw<[\s\S]*>Dark<[\s\S]*>Ref</);
  assert.match(html, /#uvvis-controls\s*\{[^}]*flex-wrap:\s*nowrap/);
  assert.ok(html.indexOf('id="uvvis-history-plot"') > html.indexOf('id="uvvis-controls"'));
  assert.match(html, /manual(?:ly)?[\s\S]*shutter|shutter[\s\S]*manual(?:ly)?/i);
});

for (const [id, payload, label] of [
  ['uvvis-take', { task_name: 'measure_raw' }, 'Raw'],
  ['uvvis-dark', { task_name: 'save_reference', reference_name: 'dark' }, 'Dark'],
  ['uvvis-ref', { task_name: 'save_reference', reference_name: 'reference' }, 'Ref']
]) {
  test(`${label} enqueues only on click, with numeric settings and no path`, async t => {
    const f = fixture(t);
    f.show(); await flush();
    assert.deepEqual(f.posts(), []);
    assert.equal(f.nodes[id].disabled, false);
    await f.nodes[id].click();
    assert.deepEqual(f.posts(), [{ path: '/enqueue', method: 'POST', auth: 'Bearer fixture-token',
      body: { ...payload, exposure: 4, n_frames: 5 } }]);
    assert.match(f.nodes['uvvis-action-status'].textContent, /Queued/);
    for (const button of ['uvvis-take', 'uvvis-dark', 'uvvis-ref']) assert.equal(f.nodes[button].disabled, true);
    await f.nodes['uvvis-ref'].click();
    assert.equal(f.posts().length, 1);
    if (label === 'Raw') f.state.traces = [{uid, wavelength: [400, 500], counts: [4, 7], exposure: 4, frames: 5}];
    else f.state.records = [{uuid: uid, meta: {exit_state: 'Success!'}}];
    await f.poll();
    assert.match(f.nodes['uvvis-action-status'].textContent, label === 'Raw' ? /Raw spectrum completed/ : /save task completed/);
    assert.equal(f.nodes[id].disabled, false);
  });
}

test('invalid integration time or frame count disables every acquisition', async t => {
  const f = fixture(t);
  f.show(); await flush();
  const time = f.nodes['uvvis-exposure'];
  const frames = f.nodes['uvvis-frames'];
  for (const [seconds, count] of [['', '5'], ['0.0000001', '5'], ['Infinity', '5'], ['4', ''], ['4', '0'], ['4', '2.5'], ['4', '9007199254740992']]) {
    time.value = seconds; frames.value = count; frames.input();
    for (const id of ['uvvis-take', 'uvvis-dark', 'uvvis-ref']) {
      assert.equal(f.nodes[id].disabled, true);
      await f.nodes[id].click();
    }
  }
  assert.deepEqual(f.posts(), []);
});

test('queue readiness is rechecked and a failed save is not reported complete', async t => {
  const f = fixture(t);
  f.show(); await flush();
  const button = f.nodes['uvvis-dark'];
  f.state.queueState = 'Active';
  await button.click();
  assert.deepEqual(f.posts(), []);
  f.state.queueState = 'Ready';
  await button.click();
  f.state.historyState = 'Paused';
  f.state.records = [{uuid: newer, meta: {exit_state: 'Success!'}}];
  await f.poll();
  assert.match(f.nodes['uvvis-action-status'].textContent, /Queue paused/);
  f.state.records.push({uuid: uid, meta: {exit_state: 'Error!'}});
  await f.poll();
  assert.match(f.nodes['uvvis-action-status'].textContent, /Dark save task failed/);
  assert.equal(button.disabled, true);
  assert.equal(f.posts().length, 1);
});

test('unknown receipts block all controls without retry', async t => {
  const f = fixture(t);
  f.show(); await flush();
  f.state.receipt = 'unrecognized';
  await f.nodes['uvvis-dark'].click();
  assert.match(f.nodes['uvvis-action-status'].textContent, /outcome unknown/i);
  await f.poll();
  assert.equal(f.nodes['uvvis-ref'].disabled, true);
  assert.equal(f.posts().length, 1);
});

test('plot refresh is read-only, fades old traces, preserves fields and stops on tab hide', async t => {
  const f = fixture(t);
  f.show(); await flush();
  const plot = f.nodes['uvvis-history-plot'];
  assert.equal(plot.hidden, true);
  f.nodes['uvvis-exposure'].value = '0.25';
  f.nodes['uvvis-frames'].value = '8';
  f.state.traces.push({uid, wavelength: [400, 500], counts: [4, 7], exposure: 4, frames: 5, ended: '11/25/26 10:00:01'});
  await f.poll();
  assert.equal(plot.hidden, false);
  f.state.traces.push({uid: newer, wavelength: [400, 500], counts: [6, 9], ended: '11/25/26 10:00:05'});
  await f.nodes['uvvis-history-refresh'].click(); await flush();
  const legend = f.nodes['uvvis-history-legend'].children.map(node => node.textContent);
  assert.match(legend[0], /Newest.*Raw counts.*10:00:05.*integration time unknown.*frames unknown/);
  assert.match(legend[1], /Raw counts.*10:00:01.*4 s.*5 frames/);
  assert.doesNotMatch(legend.join(' '), /shutter|measure_raw/);
  const groups = plot.children.filter(node => node.attrs['data-uid']);
  assert.deepEqual(groups.map(node => node.attrs['data-uid']), [uid, newer]);
  assert.ok(Number(groups[0].attrs.opacity) < 1);
  assert.equal(groups[1].attrs.opacity, '1');
  assert.equal(f.nodes['uvvis-exposure'].value, '0.25');
  assert.equal(f.nodes['uvvis-frames'].value, '8');
  f.controller.show({...card, instrument_controls: undefined});
  assert.equal(f.nodes['uvvis-panel'].hidden, true);
  const count = f.requests.length;
  await f.poll();
  assert.equal(f.requests.length, count);
  assert.deepEqual(f.posts(), []);
});

test('guest rejects off-origin and non-allowlisted or malformed acquisitions before fetching', async () => {
  const run = (url, request) => vm.runInNewContext(`(${uvvisGuestRequest})(${JSON.stringify(origin)}, ${JSON.stringify(request)})`, {
    location: new URL(url), fetch: () => assert.fail('unexpected network request')
  });
  assert.equal((await run('http://example.invalid/new', {mode: 'raw', exposure: 4, frames: 5})).kind, 'blocked');
  assert.equal((await run(origin + '/elsewhere', {mode: 'dark', exposure: 4, frames: 5})).kind, 'blocked');
  assert.equal((await run(origin + '/new', {mode: 'arbitrary', exposure: 4, frames: 5})).kind, 'blocked');
  assert.equal((await run(origin + '/new', {mode: 'ref', exposure: '4', frames: '5'})).kind, 'blocked');
});
