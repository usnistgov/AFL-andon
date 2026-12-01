const path = require('node:path');
const { operatorOrigin } = require('./operatorControls');

const driverModule = 'AFL.automation.loading.PneumaticPressureSampleCell';
const stopperClass = 'AFL.automation.loading.LoadStopperDriver.LoadStopperDriver';
const tuningArgs = ['preclose_baseline_s', 'sampling_window_reads'];
const unsupported = 'Loader must advertise both tuning arguments for the configured tuned destination.';
const invalidTuning = 'Enter positive baseline seconds and a positive whole number of reads.';
const unsupportedSustain = 'Loader does not advertise support for a positive Sustain time. Use 0 or blank, or refresh after the loader is updated.';
const invalidSustain = 'Enter a Sustain time between 0 and 10 seconds, or leave it blank.';

function loaderTarget(card) {
  const option = card?.instrument_controls?.loader;
  if (!option || typeof option !== 'object' || card.server_module !== driverModule ||
      typeof card.config_file_location !== 'string' || !path.isAbsolute(card.config_file_location)) return null;
  const origin = operatorOrigin(card);
  if (!origin) return null;
  const tuningDestination = option.tuning_destination;
  if (tuningDestination !== undefined && (typeof tuningDestination !== 'string' || !/^[A-Za-z0-9_-]+$/.test(tuningDestination))) return null;
  return { origin, configPath: card.config_file_location, tuningDestination };
}

function configuredDestinations(configText) {
  const error = 'Cannot verify unambiguous destinations in the local loader launch config.';
  let config;
  try { config = JSON.parse(configText); } catch { throw new Error(error); }
  if (config?._classname !== `${driverModule}.PneumaticPressureSampleCell`) throw new Error(error);
  const stoppers = Array.isArray(config.load_stopper) ? config.load_stopper : [config.load_stopper];
  const labels = stoppers.map(s => s?._classname === stopperClass ? s.sensorlabel : undefined);
  // The legacy callback matches anywhere in the full state, not just its suffix.
  const prefix = 'LOAD IN PROGRESS to ';
  if (!labels.length || labels.some(label => typeof label !== 'string' || !/^[A-Za-z0-9_-]+$/.test(label) || /\s/.test(label)) ||
      labels.some((label, i) => prefix.includes(label) || labels.some((other, j) => i !== j && (prefix + other).includes(label)))) {
    throw new Error(error);
  }
  return labels;
}

// Serialized into the existing operator-page guest. Do not pass credentials,
// tokens, privileged IPC, or general-purpose request access across the boundary.
async function submitInLoaderPage(origin, label, tuning = {}) {
  const isOperatorPage = () => location.origin === origin && ['/', '/new'].includes(location.pathname) && !location.search && !location.hash;
  if (!isOperatorPage() || typeof login !== 'function') return { kind: 'blocked' };
  const auth = await Promise.race([login(), new Promise(resolve => {
    AbortSignal.timeout(4000).addEventListener('abort', () => resolve(null), { once: true });
  })]).catch(() => null);
  if (!isOperatorPage() || typeof auth !== 'string' || !auth) return { kind: 'blocked' };
  try {
    const response = await fetch(`${origin}/enqueue`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(4000),
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth}` },
      body: JSON.stringify({ task_name: 'loadSample', load_dest_label: label, ...tuning })
    });
    if (response.status === 401 || response.status === 422) return { kind: 'blocked' };
    const uuid = response.ok ? await response.text() : '';
    return /^QD-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(uuid) ? { kind: 'queued', uuid } : { kind: 'unknown' };
  } catch {
    return { kind: 'unknown' }; // An accepted POST may have lost its response.
  }
}

function mountLoaderSelector({ panel, select, load, refresh, status, webview, fetch, createOption, readConfig, tuning, baseline, samplingWindow, sustain }) {
  let target = null, revision = 0, labels = [], busy = false, canTune = false, canSustain = false;
  const unresolved = new Set();
  const details = 'From this card’s local launch config. Running monitors, tubing, and sample arrival are not verified.';
  const readSustain = () => {
    if (sustain.validity?.badInput) return NaN;
    const value = sustain.value;
    if (value === '') return 0;
    if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value)) return NaN;
    const seconds = Number(value);
    return Number.isFinite(seconds) && seconds >= 0 && seconds <= 10 ? seconds : NaN;
  };
  const tuningIssue = () => {
    if (!canTune) return unsupported;
    if (!readTuning()) return invalidTuning;
    const duration = readSustain();
    if (Number.isNaN(duration)) return invalidSustain;
    return duration > 0 && !canSustain ? unsupportedSustain : '';
  };
  const readTuning = () => {
    const seconds = Number(baseline.value), reads = Number(samplingWindow.value);
    if (!Number.isFinite(seconds) || seconds <= 0 || !Number.isSafeInteger(reads) || reads <= 0) return null;
    return { preclose_baseline_s: seconds, sampling_window_reads: reads };
  };
  const clear = () => {
    labels = [];
    canTune = canSustain = false;
    tuning.hidden = true;
    select.replaceChildren(createOption('Choose destination…', ''));
    select.disabled = true;
    load.disabled = true;
  };
  const updateButton = () => {
    const selected = labels.includes(select.value);
    const tuned = selected && select.value === target?.tuningDestination;
    tuning.hidden = !tuned;
    baseline.disabled = samplingWindow.disabled = sustain.disabled = busy || !tuned || !canTune;
    load.disabled = busy || unresolved.has(target?.origin) || !selected || (tuned && Boolean(tuningIssue()));
    load.textContent = load.disabled ? 'Load to selected destination' : `Load to ${select.value}`;
  };
  const get = async (target, route) => {
    const response = await fetch(`${target.origin}${route}`, { redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(3000) });
    if (!response.ok) throw new Error(`Loader did not accept ${route} (HTTP ${response.status}).`);
    return response;
  };
  // No quickbar/doc fallback for this optional argument. The dedicated endpoint
  // is read-only and must advertise the exact numeric range supported by this UI.
  const supportsSustain = async current => {
    try {
      const { sustain_s: limits } = await (await get(current, '/get_load_trigger_capabilities')).json();
      return limits?.min === 0 && limits?.max === 10;
    } catch {
      return false;
    }
  };
  const discover = async current => {
    let text;
    try { text = await readConfig(current.configPath); } catch { throw new Error('Unable to read the local loader launch config.'); }
    const found = configuredDestinations(text);
    const quickbar = await (await get(current, '/get_quickbar')).json();
    const metadata = quickbar?.loadSample;
    const args = metadata?.kwargs;
    const hasArg = name => Array.isArray(args) && args.some(k => Array.isArray(k) && k[0] === name);
    if (!hasArg('load_dest_label')) {
      throw new Error('Loader did not advertise the legacy load destination argument.');
    }
    return { labels: found, canTune: tuningArgs.every(hasArg) };
  };
  const refreshChoices = async () => {
    if (!target || busy) return;
    const current = target, id = ++revision;
    busy = refresh.disabled = true;
    clear();
    status.textContent = 'Reading the local launch config and checking the loader API…';
    try {
      const capabilities = await discover(current);
      if (id !== revision) return;
      const advertised = capabilities.canTune && capabilities.labels.includes(current.tuningDestination) && await supportsSustain(current);
      if (id !== revision) return;
      ({ labels, canTune } = capabilities);
      canSustain = advertised;
      select.replaceChildren(createOption('Choose destination…', ''), ...labels.map(label => createOption(label, label)));
      select.disabled = false;
      status.textContent = unresolved.has(current.origin) ? 'Submission outcome unknown. Reconcile the queue before reopening Andon.' : details;
    } catch (error) {
      if (id === revision) status.textContent = `Load unavailable: ${error.message}`;
    } finally {
      if (id === revision) {
        busy = refresh.disabled = false;
        updateButton();
      }
    }
  };
  const edit = () => {
    updateButton();
    if (busy || !labels.length || unresolved.has(target?.origin)) return;
    const hint = select.value === target?.tuningDestination ? (tuningIssue() || (!canSustain ? unsupportedSustain : '')) : '';
    status.textContent = hint ? `${hint} ${details}` : details;
  };
  select.addEventListener('change', edit);
  baseline.addEventListener('input', edit);
  samplingWindow.addEventListener('input', edit);
  sustain.addEventListener('input', edit);
  refresh.addEventListener('click', refreshChoices);
  load.addEventListener('click', async () => {
    const label = select.value, current = target;
    if (!current || busy || unresolved.has(current.origin) || !labels.includes(label)) return;
    const overrides = label === target?.tuningDestination ? readTuning() : {};
    if (label === target?.tuningDestination) {
      if (tuningIssue()) return;
      const duration = readSustain();
      if (duration > 0) overrides.sustain_s = duration;
    }
    const id = revision;
    busy = refresh.disabled = select.disabled = true;
    updateButton();
    status.textContent = 'Rechecking the selected destination and queue…';
    let attempted = false;
    try {
      const latest = await discover(current);
      if (!latest.labels.includes(label)) throw new Error('The selected destination is no longer in the local launch config.');
      if (label === target?.tuningDestination && !latest.canTune) throw new Error(unsupported);
      if (id !== revision) return;
      if (overrides.sustain_s > 0 && !(await supportsSustain(current))) throw new Error(unsupportedSustain);
      if (id !== revision) return;
      if ((await (await get(current, '/queue_state')).text()).trim() !== 'Ready') throw new Error('The loader queue is not Ready.');
      if (id !== revision) return;
      const page = new URL(webview.getURL());
      if (page.origin !== current.origin || (!['/', '/new'].includes(page.pathname) || page.search || page.hash)) throw new Error('Open the loader operator page.');
      attempted = true;
      unresolved.add(current.origin);
      const result = await webview.executeJavaScript(`(${submitInLoaderPage.toString()})(${JSON.stringify(current.origin)}, ${JSON.stringify(label)}, ${JSON.stringify(overrides)})`);
      if (['blocked', 'queued'].includes(result?.kind)) unresolved.delete(current.origin);
      if (id !== revision) { updateButton(); return; }
      if (result?.kind === 'blocked') {
        clear();
        status.textContent = 'Load not queued. The loader operator page or its login was unavailable.';
      } else if (result?.kind === 'queued') {
        select.value = '';
        select.disabled = false;
        status.textContent = `Queued ${result.uuid} for ${label}. This does not confirm sample arrival.`;
      } else {
        clear();
        status.textContent = 'Submission outcome unknown. Check the queue before trying again.';
      }
    } catch (error) {
      if (id !== revision) return;
      clear();
      status.textContent = attempted ? 'Submission outcome unknown. Check the queue before trying again.' : `Load not queued: ${error.message}`;
    } finally {
      if (id === revision) {
        busy = refresh.disabled = false;
        updateButton();
      }
    }
  });
  return {
    async show(card) {
      ++revision;
      target = loaderTarget(card);
      panel.hidden = !target;
      busy = refresh.disabled = false;
      clear();
      if (target) await refreshChoices();
    }
  };
}

module.exports = { loaderTarget, configuredDestinations, mountLoaderSelector, submitInLoaderPage };
