const test = require('node:test');
const assert = require('node:assert/strict');
const { loaderTarget, configuredDestinations, mountLoaderSelector, submitInLoaderPage } = require('../loaderSelector');

const moduleName = 'AFL.automation.loading.PneumaticPressureSampleCell';
const stopperClass = 'AFL.automation.loading.LoadStopperDriver.LoadStopperDriver';
const makeConfig = (...labels) => JSON.stringify({ _classname: `${moduleName}.PneumaticPressureSampleCell`,
  load_stopper: labels.map(sensorlabel => ({ _classname: stopperClass, sensorlabel })) });
const card = { active: true, instrument_controls: { loader: { tuning_destination: 'afterUVVis' } }, server_type: 'module', server_module: moduleName, host: 'loader.invalid', httpPort: 5000,
  config_file_location: require('node:path').resolve('fixture', 'loader.json') };
const target = { origin: 'http://loader.invalid:5000', tuningDestination: 'afterUVVis', configPath: require('node:path').resolve('fixture', 'loader.json') };

test('selector is limited to pneumatic loader cards with a matching operator page and a local config', () => {
  assert.deepEqual(loaderTarget(card), target);
  assert.deepEqual(loaderTarget({ ...card, webview_url: `${target.origin}/new` }), target);
  for (const changes of [{ instrument_controls: undefined }, { server_module: 'UVVis' }, { server_type: 'tiled' }, { active: false },
    { config_file_location: '' }, { webview_url: 'http://other.invalid:5000/' }, { webview_url: `${target.origin}/old` }]) {
    assert.equal(loaderTarget({ ...card, ...changes }), null);
  }
});

test('configured labels are exact and legacy substring ambiguities fail closed', () => {
  assert.deepEqual(configuredDestinations(makeConfig('afterUVVis', 'afterTurb')), ['afterUVVis', 'afterTurb']);
  for (const labels of [[], [''], ['afterUVVis', ''], ['afterUVVis', 'afterUVVis'], ['afterUV', 'afterUVVis'],
    ['LOAD', 'afterTurb'], ['afterUVVis afterTurb'], [' afterTurb'], ['afterTurb\n']]) {
    assert.throws(() => configuredDestinations(makeConfig(...labels)), /destination/i);
  }
  assert.throws(() => configuredDestinations('{}'), /destination/i);
  assert.throws(() => configuredDestinations('not JSON'), /destination/i);
});

function el() {
  return { value: '', children: [], listeners: {}, addEventListener(type, fn) { this.listeners[type] = fn; },
    replaceChildren(...children) { this.children = children; this.value = children[0]?.value || ''; },
    async fire(type = 'click') { if (type === 'click' && this.disabled) return; await this.listeners[type](); } };
}
function fixture(quickbar) {
  const panel = el(), select = el(), load = el(), refresh = el(), status = el(), requests = [];
  const baseline = el(), samplingWindow = el(), sustain = el();
  sustain.value = '0';
  let capability;
  baseline.value = '2.0';
  samplingWindow.value = '50';
  const tuning = el();
  let supportsBaseline = true, supportsWindow = true;
  let config = makeConfig('afterUVVis', 'afterTurb'), queue = 'Ready', login = true, receipt = 'QD-12345678-1234-1234-1234-123456789abc';
  const fetch = async (url, options) => {
    requests.push([String(url), options?.method || 'GET', options?.body && JSON.parse(options.body)]);
    switch (new URL(url).pathname) {
      case '/get_quickbar': return Response.json(quickbar ? quickbar() : { loadSample: { kwargs: [['cellname', 'cell'], ['sampleVolume', null], ['load_dest_label', ''], ...(supportsBaseline ? [['preclose_baseline_s', null]] : []), ...(supportsWindow ? [['sampling_window_reads', null]] : [])] } });
      case '/get_load_trigger_capabilities': return capability === undefined ? new Response('', { status: 404 }) :
        capability === 'bad-json' ? new Response('invalid json') : Response.json(capability);
      case '/queue_state': return new Response(queue);
      case '/enqueue': assert.equal(options.headers.Authorization, 'Bearer fixture'); return new Response(receipt);
      default: throw new Error('Unexpected route');
    }
  };
  const webview = el();
  webview.getURL = () => `${target.origin}/`;
  webview.executeJavaScript = async code => {
    const vm = require('node:vm');
    return vm.runInNewContext(code, { location: new URL(webview.getURL()), AbortSignal, fetch,
      login: async () => login ? 'fixture' : undefined });
  };
  const controller = mountLoaderSelector({ panel, select, load, refresh, status, webview, fetch, tuning, baseline, samplingWindow, sustain,
    createOption: (text, value) => ({ text, value }), readConfig: async path => { assert.equal(path, target.configPath); return config; } });
  return { panel, select, load, refresh, status, requests, controller, webview, tuning, baseline, samplingWindow, sustain,
    setCapability: v => capability = v,
    setSupport: (b, w) => { supportsBaseline = b; supportsWindow = w; },
    setConfig: v => config = v, setQueue: v => queue = v, setLogin: v => login = v, setReceipt: v => receipt = v };
}

test('opt-in panel starts blank, reads only on discovery, and sends exactly the selected label to legacy loadSample', async () => {
  const f = fixture();
  await f.controller.show(card);
  assert.equal(f.panel.hidden, false);
  assert.equal(f.tuning.hidden, true);
  assert.deepEqual(f.select.children.map(o => o.text), ['Choose destination…', 'afterUVVis', 'afterTurb']);
  assert.equal(f.load.disabled, true);
  assert.ok(f.requests.every(([,method]) => method === 'GET'));
  for (const label of ['afterUVVis', 'afterTurb']) {
    f.select.value = label;
    await f.select.fire('change');
    assert.equal(f.tuning.hidden, label !== 'afterUVVis');
    await f.load.fire();
    assert.deepEqual(f.requests.at(-1), [`${target.origin}/enqueue`, 'POST', { task_name: 'loadSample', load_dest_label: label,
      ...(label === 'afterUVVis' ? { preclose_baseline_s: 2, sampling_window_reads: 50 } : {}) }]);
    assert.match(f.status.textContent, /Queued QD-/);
    assert.equal(f.load.disabled, true);
  }
  await f.controller.show({ ...card, server_module: 'UVVis' });
  assert.equal(f.panel.hidden, true);
});

test('selection is rejected without enqueue when configuration goes stale, queue is not Ready, or auth fails', async () => {
  for (const breakIt of [f => f.setConfig(makeConfig('afterTurb')), f => f.setQueue('Paused'), f => f.setLogin(false),
    f => { f.webview.getURL = () => 'http://other.invalid/'; }]) {
    const f = fixture();
    await f.controller.show(card);
    f.select.value = 'afterUVVis';
    await f.select.fire('change');
    breakIt(f);
    await f.load.fire();
    assert.equal(f.requests.filter(([,method]) => method === 'POST').length, 0);
    assert.equal(f.load.disabled, true);
  }
});

test('a tab switch during revalidation cancels a pending submit before dispatch', async () => {
  const f = fixture();
  await f.controller.show(card);
  f.select.value = 'afterUVVis';
  await f.select.fire('change');
  const pending = f.load.fire();
  await f.controller.show(null);
  await pending;
  assert.equal(f.panel.hidden, true);
  assert.ok(f.requests.every(([,method]) => method === 'GET'));
});

test('an unexpected enqueue receipt is reported as unknown and never automatically retried', async () => {
  const f = fixture();
  await f.controller.show(card);
  f.select.value = 'afterUVVis';
  await f.select.fire('change');
  f.setReceipt('not a queue UUID');
  await f.load.fire();
  assert.equal(f.requests.filter(([,method]) => method === 'POST').length, 1);
  assert.match(f.status.textContent, /Check the queue/);
  assert.equal(f.load.disabled, true);
});

test('guest guard rejects a navigation during login without posting', async () => {
  const location = new URL(`${target.origin}/`);
  const vm = require('node:vm');
  const result = await vm.runInNewContext(`(${submitInLoaderPage.toString()})(${JSON.stringify(target.origin)}, 'afterUVVis')`, {
    location, AbortSignal, fetch: () => assert.fail('must not post on navigation'),
    login: async () => { location.pathname = '/old'; return 'fixture'; }
  });
  assert.equal(result.kind, 'blocked');
});


test('only an explicit UV–Vis load sends edited tuning values, as numbers', async () => {
  const f = fixture();
  await f.controller.show(card);
  f.select.value = 'afterUVVis';
  await f.select.fire('change');
  f.baseline.value = '3.25';
  f.samplingWindow.value = '72';
  await f.baseline.fire('input');
  await f.samplingWindow.fire('input');
  assert.ok(f.requests.every(([, method]) => method === 'GET'));
  await f.load.fire();
  assert.deepEqual(f.requests.at(-1)[2], { task_name: 'loadSample', load_dest_label: 'afterUVVis',
    preclose_baseline_s: 3.25, sampling_window_reads: 72 });
});

test('blank, nonfinite, nonpositive, or noninteger tuning cannot submit a UV–Vis load', async () => {
  const f = fixture();
  await f.controller.show(card);
  f.select.value = 'afterUVVis';
  await f.select.fire('change');
  for (const [baseline, reads] of [['', '50'], ['1e309', '50'], ['0', '50'], ['-1', '50'],
    ['2', ''], ['2', 'Infinity'], ['2', '0'], ['2', '-1'], ['2', '1.5'], ['2', '9007199254740993']]) {
    f.baseline.value = baseline;
    f.samplingWindow.value = reads;
    await f.baseline.fire('input');
    await f.samplingWindow.fire('input');
    assert.equal(f.load.disabled, true, `${baseline} / ${reads}`);
    await f.load.listeners.click(); // Even if the click handler is invoked directly.
  }
  assert.ok(f.requests.every(([, method]) => method === 'GET'));
});

test('missing or withdrawn backend capability blocks UV–Vis instead of downgrading to a legacy load', async () => {
  const f = fixture();
  f.setSupport(false, false);
  await f.controller.show(card);
  f.select.value = 'afterUVVis';
  await f.select.fire('change');
  assert.equal(f.load.disabled, true);
  assert.match(f.status.textContent, /both tuning arguments/);
  assert.ok(f.requests.every(([, method]) => method === 'GET'));
  f.select.value = 'afterTurb';
  await f.select.fire('change');
  await f.load.fire();
  assert.deepEqual(f.requests.at(-1)[2], { task_name: 'loadSample', load_dest_label: 'afterTurb' });
  for (const support of [[true, false], [false, true]]) {
    f.setSupport(true, true);
    await f.refresh.fire();
    f.select.value = 'afterUVVis';
    await f.select.fire('change');
    assert.equal(f.load.disabled, false);
    f.setSupport(...support);
    await f.load.fire();
    assert.match(f.status.textContent, /both tuning arguments/);
  }
  assert.equal(f.requests.filter(([, method]) => method === 'POST').length, 1);
});


const sustainCapability = { sustain_s: { min: 0, max: 10 } };
async function selectUvvis(f, target = card) {
  await f.controller.show(target);
  f.select.value = 'afterUVVis';
  await f.select.fire('change');
}

test('positive sustain is per-load, revalidated by GET, and posts numeric seconds only on click', async () => {
  const f = fixture();
  f.setCapability(sustainCapability);
  await selectUvvis(f);
  assert.equal(f.sustain.disabled, false);
  f.sustain.value = '1.25';
  await f.sustain.fire('input');
  assert.ok(f.requests.every(([, method]) => method === 'GET'));
  await f.load.fire();
  assert.equal(f.requests.filter(([url]) => url.endsWith('/get_load_trigger_capabilities')).length, 2);
  assert.deepEqual(f.requests.at(-1)[2], { task_name: 'loadSample', load_dest_label: 'afterUVVis',
    preclose_baseline_s: 2, sampling_window_reads: 50, sustain_s: 1.25 });
  f.select.value = 'afterTurb';
  await f.select.fire('change');
  assert.equal(f.sustain.disabled, true);
  await f.load.fire();
  assert.deepEqual(f.requests.at(-1)[2], { task_name: 'loadSample', load_dest_label: 'afterTurb' });
});

test('unsupported or malformed sustain capability blocks positive UV–Vis without blocking zero', async () => {
  for (const capability of [undefined, 'bad-json', {}, { sustain_s: true }, { sustain_s: { min: '0', max: 10 } }, { sustain_s: { min: 0, max: 5 } }]) {
    const f = fixture();
    f.setCapability(capability);
    await selectUvvis(f);
    f.sustain.value = '1';
    await f.sustain.fire('input');
    assert.equal(f.load.disabled, true);
    assert.match(f.status.textContent, /does not advertise.*Sustain/i);
    await f.load.listeners.click();
    assert.ok(f.requests.every(([, method]) => method === 'GET'));
    f.sustain.value = '0';
    await f.sustain.fire('input');
    await f.load.fire();
    assert.deepEqual(f.requests.at(-1)[2], { task_name: 'loadSample', load_dest_label: 'afterUVVis',
      preclose_baseline_s: 2, sampling_window_reads: 50 });
  }
});

test('positive sustain is not silently dropped when capability disappears before dispatch', async () => {
  const f = fixture();
  f.setCapability(sustainCapability);
  await selectUvvis(f);
  f.sustain.value = '10';
  await f.sustain.fire('input');
  assert.equal(f.load.disabled, false);
  f.setCapability(undefined);
  await f.load.fire();
  assert.match(f.status.textContent, /does not advertise.*Sustain/i);
  assert.ok(f.requests.every(([, method]) => method === 'GET'));
});

test('blank sustain omits the override; out-of-range or nonfinite input blocks dispatch', async () => {
  const f = fixture();
  f.setCapability(sustainCapability);
  await selectUvvis(f);
  for (const value of ['-0.1', '10.01', '1e309', 'NaN', '0x1', 'abc']) {
    f.sustain.value = value;
    await f.sustain.fire('input');
    assert.equal(f.load.disabled, true, value);
    await f.load.listeners.click();
  }
  f.sustain.value = '';
  f.sustain.validity = { badInput: true };
  await f.sustain.fire('input');
  assert.equal(f.load.disabled, true);
  await f.load.listeners.click();
  assert.ok(f.requests.every(([, method]) => method === 'GET'));
  f.sustain.validity.badInput = false;
  await f.sustain.fire('input');
  await f.load.fire();
  assert.equal(Object.hasOwn(f.requests.at(-1)[2], 'sustain_s'), false);
});
