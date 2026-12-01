const { operatorOrigin, operatorPaths } = require('./operatorControls');

function uvvisTarget(card) {
  return card?.instrument_controls?.uvvis === true &&
    /^AFL\.automation\.instrument\.SeabreezeUVVis(?:\s+-i)?$/.test(card.server_module || '')
    ? operatorOrigin(card) : null;
}

function rawExposure(value) {
  const seconds = Number(value);
  return Number.isSafeInteger(Math.floor(seconds * 1e6)) && seconds >= 1e-6 ? seconds : null;
}

// Fixed UV–Vis commands and readback, serialized into the existing operator guest.
// The login and token stay in that guest; nothing is sent to a navigated page.
async function uvvisGuestRequest(origin, acquisition = null) {
  const onPage = () => location.origin === origin && ['/', '/new'].includes(location.pathname) && !location.search && !location.hash;
  const blocked = {kind:'blocked'};
  if (!onPage()) return blocked;
  let task;
  if (acquisition !== null) {
    const {mode, exposure, frames} = acquisition;
    // This function runs in the guest and cannot share renderer helpers.
    if (!['raw', 'dark', 'ref'].includes(mode) || typeof exposure !== 'number' ||
        exposure < 1e-6 || !Number.isSafeInteger(Math.floor(exposure * 1e6)) ||
        !Number.isSafeInteger(frames) || frames < 1) return blocked;
    task = mode === 'raw' ? {task_name: 'measure_raw'} : {
      task_name: 'save_reference', reference_name: mode === 'dark' ? 'dark' : 'reference'
    };
    Object.assign(task, {n_frames: frames, exposure});
  }
  const get = route => fetch(`${origin}${route}`, {method:'GET', cache:'no-store', redirect:'error', signal:AbortSignal.timeout(4000)});
  try {
    let response = await get('/uvvis_history');
    if (response.status === 404) response = await get('/personal_uvvis_history');
    if (!response.ok) return {kind:'unavailable'};
    const history = await response.json();
    if (!task) return {kind:'history', history};
    if (!onPage() || typeof login !== 'function' || history.state !== 'Ready' || history.can_acquire !== true) return blocked;
    let timeout;
    const auth = await Promise.race([login(), new Promise(resolve => { timeout = setTimeout(resolve, 4000); })])
      .finally(() => clearTimeout(timeout));
    if (typeof auth !== 'string' || !auth || !onPage()) return blocked;
    const queue = await get('/queue_state');
    if (!queue.ok || (await queue.text()).trim() !== 'Ready' || !onPage()) return blocked;
    try {
      const receipt = await fetch(`${origin}/enqueue`, {
        method:'POST', redirect:'error', signal:AbortSignal.timeout(4000),
        headers:{'Content-Type':'application/json', Authorization:`Bearer ${auth}`},
        body:JSON.stringify(task)
      });
      if ([401, 422].includes(receipt.status)) return blocked;
      const uid = receipt.ok ? (await receipt.text()).trim() : '';
      if (/^QD-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(uid)) return {kind:'queued', uid};
    } catch { /* A POST can succeed without a delivered response. */ }
    return {kind:'unknown'};
  } catch { return task ? blocked : {kind:'unavailable'}; }
}

function drawHistory(document, plot, legend, traces) {
  const svg = (name, attrs, text) => {
    const el = document.createElementNS('http://www.w3.org/2000/svg', name);
    for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, value);
    if (text !== undefined) el.textContent = text;
    return el;
  };
  plot.replaceChildren();
  legend.replaceChildren();
  plot.toggleAttribute('hidden', !traces.length);
  if (!traces.length) return;
  let xmin = Infinity, xmax = -Infinity, ymin = Infinity, ymax = -Infinity;
  for (const trace of traces) {
    for (const x of trace.wavelength) { xmin = Math.min(xmin,x); xmax = Math.max(xmax,x); }
    for (const y of trace.counts) if (Number.isFinite(y)) { ymin = Math.min(ymin,y); ymax = Math.max(ymax,y); }
  }
  if (xmin === xmax) { xmin -= 1; xmax += 1; }
  if (ymin === ymax) { ymin -= 1; ymax += 1; }
  const px = x => 74 + (x-xmin)/(xmax-xmin)*642;
  const py = y => 151 - (y-ymin)/(ymax-ymin)*131;
  plot.append(svg('path',{d:'M74 20 V151 H716', fill:'none', stroke:'currentColor'}));
  for (let i=0; i<=4; i++) {
    const x=xmin+(xmax-xmin)*i/4, y=ymin+(ymax-ymin)*i/4;
    plot.append(svg('text',{x:px(x),y:167,'text-anchor':'middle'}, Number(x.toPrecision(5))),
                svg('text',{x:69,y:py(y)+4,'text-anchor':'end'}, Number(y.toPrecision(5))));
  }
  plot.append(svg('text',{x:395,y:187,'text-anchor':'middle'}, 'Wavelength (nm)'),
              svg('text',{transform:'translate(13 86) rotate(-90)','text-anchor':'middle'}, 'Raw counts'));
  const traceOpacity = age => age ? Math.max(.17,.65*.8**(age-1)) : 1;
  const traceSummary = trace => [
    'Raw counts', typeof trace.ended === 'string' && trace.ended.trim() ? `Completed ${trace.ended.trim()}` : 'completion time unknown',
    trace.exposure == null ? 'integration time unknown' : `${trace.exposure} s`,
    trace.frames == null ? 'frames unknown' : `${trace.frames} frame${trace.frames === 1 ? '' : 's'}`
  ].join(' · ');
  traces.forEach((trace,i) => {
    const age = traces.length-i-1;
    const opacity = traceOpacity(age);
    const group = svg('g',{'data-uid':trace.uid,opacity,stroke:'#00a8e8',fill:'#00a8e8'});
    group.append(svg('title', {}, traceSummary(trace)));
    let path='', drawing=false;
    trace.counts.forEach((count,j) => {
      if (!Number.isFinite(count)) { drawing=false; return; }
      const x=px(trace.wavelength[j]), y=py(count);
      if (!drawing && !Number.isFinite(trace.counts[j+1])) group.append(svg('circle',{cx:x,cy:y,r:2}));
      path += `${drawing?'L':'M'}${x.toFixed(2)},${y.toFixed(2)} `;
      drawing = true;
    });
    group.append(svg('path',{d:path,fill:'none','stroke-width':age?1.4:2.5}));
    plot.append(group);
  });
  [...traces].reverse().forEach((trace, age) => {
    const item = document.createElement('li');
    const swatch = document.createElement('span');
    swatch.setAttribute('aria-hidden', 'true');
    swatch.style.color = '#00a8e8';
    swatch.style.opacity = String(traceOpacity(age));
    swatch.textContent = '━ ';
    item.textContent = `${age === 0 ? 'Newest · ' : ''}${traceSummary(trace)}`;
    item.prepend(swatch);
    legend.append(item);
  });
}

function mountUvvisControls(document, webview) {
  const panel = document.getElementById('uvvis-panel');
  const box = document.getElementById('uvvis-exposure');
  const framesBox = document.getElementById('uvvis-frames');
  const controls = [
    ['raw', 'Raw spectrum', document.getElementById('uvvis-take')],
    ['dark', 'Dark save task', document.getElementById('uvvis-dark')],
    ['ref', 'Ref save task', document.getElementById('uvvis-ref')]
  ];
  const status = document.getElementById('uvvis-history-status');
  const action = document.getElementById('uvvis-action-status');
  const reread = document.getElementById('uvvis-history-refresh');
  const plot = document.getElementById('uvvis-history-plot');
  const legend = document.getElementById('uvvis-history-legend');
  let target, generation = 0, timer, history, ready = false, busy = false, signature;
  const submissions = new Map();
  const currentSubmission = () => submissions.get(target);
  const setSubmission = (value, origin = target) => value ? submissions.set(origin, value) : submissions.delete(origin);
  const visible = () => Boolean(target && !document.hidden && ready);
  const settings = () => {
    const exposure = rawExposure(box.value);
    const frames = Number(framesBox.value);
    return exposure !== null && Number.isSafeInteger(frames) && frames > 0 ? {exposure, frames} : null;
  };
  const updateButtons = () => {
    const disabled = !visible() || busy || Boolean(currentSubmission()) ||
      history?.state !== 'Ready' || history?.can_acquire !== true || !settings();
    for (const [, , button] of controls) button.disabled = disabled;
  };
  const guest = acquisition => {
    const url = new URL(webview.getURL());
    if (url.origin !== target || (!operatorPaths.includes(url.pathname) || url.search || url.hash)) return Promise.resolve({kind:'blocked'});
    return webview.executeJavaScript(`(${uvvisGuestRequest})(${JSON.stringify(target)}, ${JSON.stringify(acquisition)})`);
  };
  async function refresh() {
    const id = generation;
    if (!visible()) return;
    reread.disabled = true;
    try {
      const result = await guest(null);
      if (id !== generation || !visible()) return;
      if (result?.kind !== 'history' || !Array.isArray(result.history?.traces)) throw new Error('history unavailable');
      history = result.history;
      const traces = history.traces.filter(trace => typeof trace?.uid === 'string' &&
        Array.isArray(trace.wavelength) && Array.isArray(trace.counts) &&
        trace.wavelength.length > 0 && trace.wavelength.length === trace.counts.length &&
        trace.wavelength.every(Number.isFinite) && trace.counts.some(Number.isFinite));
      const next = JSON.stringify(traces);
      if (next !== signature) { drawHistory(document, plot, legend, traces); signature = next; }
      status.textContent = `${history.state === 'Ready' ? '' : `Queue: ${history.state}. `}${
        traces.length ? '' : 'No completed raw spectra in this driver session. '}${
        history.unavailable ? `${history.unavailable} recent result(s) unavailable. ` : ''}${
        history.can_acquire ? '' : 'Raw acquisition is not available on this driver.'}`;
      const pending = currentSubmission();
      if (pending?.mode === 'raw' && traces.some(t => t.uid === pending.uid)) {
        action.textContent = `Raw spectrum completed (${pending.uid}).`;
        setSubmission(null);
      } else if (pending?.uid && ['Ready', 'Paused'].includes(history.state)) {
        // Saves do not enter the raw plot. Match a completed queue record by receipt;
        // a paused queue or the receipt alone does not prove the save ran.
        const {uid, label} = pending;
        const got = await webview.executeJavaScript(`(async () => {
          if (location.origin !== ${JSON.stringify(target)} || (!['/','/new'].includes(location.pathname) || location.search || location.hash)) return null;
          const r = await fetch('/get_queue', {cache:'no-store', redirect:'error', signal:AbortSignal.timeout(4000)});
          return r.ok ? (await r.json())[0].find(t => t.uuid === ${JSON.stringify(uid)})?.meta?.exit_state : null;
        })()`);
        if (id !== generation || !visible()) return;
        if (got) {
          const outcome = got === 'Success!' ? 'completed' : got === 'Error!' ? 'failed' : 'did not confirm completion';
          action.textContent = `${label} ${outcome} (${uid}).${got === 'Success!' ? '' : ' See the queue for details.'}`;
          setSubmission(null);
        } else if (history.state === 'Paused') {
          action.textContent = `Queue paused after submitting ${uid}. Check the queue for its outcome.`;
        }
      }
    } catch {
      if (id !== generation || !visible()) return;
      status.textContent = `Spectrum history unavailable.${signature && signature !== '[]' ? ' Showing the last update.' : ''}`;
      history = null;
    } finally {
      if (id === generation && visible()) {
        reread.disabled = false;
        updateButtons();
        timer = setTimeout(refresh, 2000);
      }
    }
  }
  function resetPoll() {
    generation++;
    clearTimeout(timer);
    history = null;
    reread.disabled = true;
    updateButtons();
    if (visible()) void refresh();
  }
  reread.addEventListener('click', () => { if (!reread.disabled && visible()) resetPoll(); });
  for (const input of [box, framesBox]) input.addEventListener('input', updateButtons);
  const unknownSubmission = origin => {
    setSubmission({ disputed: true }, origin);
    if (target === origin) action.textContent = 'Submission outcome unknown. Check the queue before attempting another acquisition.';
  };
  for (const [mode, label, button] of controls) button.addEventListener('click', async () => {
    const values = settings();
    if (button.disabled || !visible() || busy || currentSubmission() || !values) return;
    busy = true;
    const origin = target;
    updateButtons();
    action.textContent = `Checking the queue for ${label.toLowerCase()}…`;
    try {
      const result = await guest({mode, ...values});
      if (result?.kind === 'queued') {
        const pending = {mode, label, uid: result.uid};
        setSubmission(pending, origin);
        if (target === origin) action.textContent = `Queued ${label.toLowerCase()} (${pending.uid}). Waiting for completion.`;
      } else if (['blocked','unavailable'].includes(result?.kind)) {
        if (target === origin) action.textContent = 'Not queued. Open the UV–Vis operator page and check that the queue is Ready.';
      } else {
        unknownSubmission(origin);
      }
    } catch {
      unknownSubmission(origin);
    } finally { busy = false; updateButtons(); }
  });
  document.addEventListener('visibilitychange', resetPoll);
  webview.addEventListener('did-start-navigation', event => {
    const {isMainFrame, isInPlace, isSameDocument} = event;
    if (isMainFrame && !isInPlace && !isSameDocument) { ready = false; resetPoll(); }
  });
  webview.addEventListener('dom-ready', () => { ready = true; resetPoll(); });
  return { show(card) {
    const next = uvvisTarget(card);
    if (target === next) return;
    target = next;
    drawHistory(document, plot, legend, []);
    signature = undefined;
    const previous = currentSubmission();
    action.textContent = previous?.disputed ? 'Submission outcome unknown. Reconcile the queue before reopening Andon.' : previous?.uid ? `Waiting for completion (${previous.uid}).` : '';
    panel.hidden = !target;
    resetPoll();
  } };
}

module.exports = {uvvisTarget, rawExposure, uvvisGuestRequest, mountUvvisControls};
