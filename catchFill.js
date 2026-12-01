const { ot2Origin, httpOrigin, operatorPaths: paths } = require('./operatorControls');

const receipt = /^QD-[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

function target(card) {
  const origin = ot2Origin(card);
  const c = card?.instrument_controls?.catch_fill;
  if (!origin || !c || typeof c !== 'object') return null;
  const loaderOrigin = httpOrigin(c.loader_origin);
  const slot = n => Number.isInteger(n) && n >= 1 && n <= 11;
  const dest = typeof c.destination === 'string' && /^(1[01]|[1-9])([A-H](?:1[0-2]|[1-9]))$/.exec(c.destination);
  const ident = x => typeof x === 'string' && /^[a-zA-Z0-9_.-]+$/.test(x);
  if (!loaderOrigin || loaderOrigin === origin || !dest || !slot(c.stock_slot) || !slot(c.tip_slot) ||
      new Set([c.stock_slot, c.tip_slot, Number(dest[1])]).size !== 3 ||
      ![c.stock_labware, c.tip_labware, c.destination_labware].every(ident) ||
      !/^p300_single_v[\d.]+$/.test(c.right_pipette || '')) return null;
  return { ...c, origin, loaderOrigin, destSlot: dest[1], destWell: dest[2] };
}

// Inspect only the existing deck view. The detached document is never mounted.
function parseDeck(html, layout) {
  const template = document.createElement('template');
  template.innerHTML = html;
  const d = template.content;
  const slots = [...d.querySelectorAll('.deck-grid .deck-slot')];
  const slot = n => {
    const matches = slots.filter(s => s.querySelector('.slot-number')?.textContent.trim() === n);
    return matches.length === 1 ? matches[0] : null;
  };
  const name = n => slot(n)?.querySelector('.slot-content')?.textContent.trim();
  const titles = n => [...(slot(n)?.querySelectorAll('.well-layout title') || [])].map(t => t.textContent.trim());
  const tips = titles(String(layout.tip_slot));
  const mounts = [...d.querySelectorAll('.pipette-item')].map(e => e.textContent.trim().replace(/\s+/g,' '));
  return {
    catch: Boolean(name(layout.destSlot)) && titles(layout.destSlot).length === 1 && titles(layout.destSlot)[0] === layout.destWell,
    stockWells: titles(String(layout.stock_slot)),
    tips: tips.filter(s => / - Available$/.test(s)).map(s => s.split(' ')[0]),
    used: tips.filter(s => / - Used$/.test(s)).map(s => s.split(' ')[0]),
    right: mounts.filter(m => /^Right Mount: P300 Single(?: Gen2)? Reset Tips$/.test(m)).length === 1 &&
      !!slot(String(layout.tip_slot))?.querySelector(`button[onclick="resetTipracks('right')"]`)
  };
}

function plan(rows, deck, name, input, layout, heldTip = null) {
  if (!layout || !Array.isArray(rows) || !deck?.catch || !deck.right || typeof name !== 'string' || !name.trim() ||
      typeof input !== 'string' || !/^\d{3}$/.test(input)) return null;
  const volume = Number(input);
  // Only the checked one-P300-stroke band (100–150 µL per stroke).
  if (volume < 100 || volume > 300 || (volume > 150 && volume < 200)) return null;
  const matches = rows.filter(s => s?.name === name);
  if (matches.length !== 1) return null;
  const [stock] = matches;
  if (!Array.isArray(stock.sources) || stock.sources.length !== 1 || !Array.isArray(stock.tip_location) ||
      !stock.tip_location.every(t => typeof t === 'string' && /^(?:1[01]|[1-9])[A-H](?:[1-9]|1[0-2])$/.test(t))) return null;
  const [source] = stock.sources;
  const sourceWell = typeof source?.location === 'string' && new RegExp(`^${layout.stock_slot}([A-H](?:1[0-2]|[1-9]))$`).exec(source.location);
  if (!sourceWell || !deck.stockWells.includes(sourceWell[1])) return null;
  const remaining = typeof source.remaining_volume === 'string' && /^(\d+(?:\.\d+)?)\s*(?:ul|µL)$/i.exec(source.remaining_volume);
  if (!remaining || !Number.isFinite(Number(remaining[1])) || Number(remaining[1]) < volume) return null;
  const tips = stock.tip_location.filter(t => new RegExp(`^${layout.tip_slot}[A-H]`).test(t));
  if (tips.length !== 1 || rows.some(s => s !== stock && (s?.tip_location?.includes?.(tips[0]) ||
      (Array.isArray(s?.sources) && s.sources.some(row => row?.location === source.location))))) return null;
  const [tip] = tips;
  const well = tip.slice(String(layout.tip_slot).length);
  if (heldTip ? (heldTip !== tip || !deck.used?.includes(well) || deck.tips.includes(well)) : !deck.tips.includes(well)) return null;
  const amounts = volume <= 150 ? [volume] : [Math.floor(volume/2), Math.ceil(volume/2)];
  return amounts.map((amount,i) => ({task_name:'transfer', source:source.location, dest:layout.destination, volume:amount,
    tip_location:tip, to_top:true, post_aspirate_delay:1, drop_tip:false, return_tip:i === amounts.length-1}));
}

function executed(meta, task) {
  const r = meta?.return_val;
  return meta?.exit_state === 'Success!' && r?.status === 'executed' && r.source === task.source && r.dest === task.dest &&
    r.requested_volume_ul === task.volume && r.pipette_mount === 'right' && Array.isArray(r.subtransfers_ul) &&
    r.subtransfers_ul.length === 1 && r.subtransfers_ul[0] === task.volume && r.options?.tip_location === task.tip_location &&
    r.options?.drop_tip === false && r.options?.return_tip === task.return_tip && r.requested_tip?.location === task.tip_location;
}

async function fill({plan, visible, check, submit, wait, notify}) {
  let last, done = 0;
  for (const [i,task] of plan.entries()) {
    try {
      if (!visible() || !await check(task,i,last) || !visible()) return {kind:i?'hold':'blocked',done,uid:last};
    } catch { return {kind:i?'hold':'blocked',done,uid:last}; }
    let response;
    try { response = await submit(task,last); } catch { return {kind:'hold',done,uid:last}; }
    if (response?.kind === 'blocked') return {kind:i?'hold':'blocked',done,uid:last};
    if (response?.kind !== 'queued' || !receipt.test(response.uid) || response.uid === last) return {kind:'hold',done,uid:last};
    last = response.uid;
    notify(i,last);
    try {
      if (!executed(await wait(last,task),task)) return {kind:'hold',done,uid:last};
    } catch { return {kind:'hold',done,uid:last}; }
    done += task.volume;
  }
  return {kind:'complete',done,uid:last};
}

// Serialized into the existing same-origin operator guest. Authentication stays there.
async function guestSubmit(origin, task, expectedIteration, last) {
  const onPage = () => location.origin === origin && ['/', '/new'].includes(location.pathname) && !location.search && !location.hash;
  const blocked = {kind:'blocked'};
  if (!onPage() || typeof login !== 'function') return blocked;
  const get = route => fetch(origin + route, {cache:'no-store', redirect:'error', signal:AbortSignal.timeout(3000)});
  let auth, timer;
  try {
    auth = await Promise.race([login(), new Promise(resolve => { timer = setTimeout(resolve,3000); })])
      .finally(() => clearTimeout(timer));
    if (!auth || typeof auth !== 'string' || !onPage()) return blocked;
    const [state, queue] = await Promise.all([get('/queue_state'),get('/get_queue')]);
    if (!state.ok || (await state.text()).trim() !== 'Ready' || !queue.ok) return blocked;
    const q = await queue.json();
    if (q.length !== 3 || !q.every(Array.isArray) || q[1].length || q[2].length || (last && q[0].at(-1)?.uuid !== last)) return blocked;
    const iteration = await get('/get_queue_iteration');
    if (!iteration.ok || await iteration.json() !== expectedIteration || !onPage()) return blocked;
  } catch { return blocked; }
  try {
    const res = await fetch(origin + '/enqueue',{method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),
      headers:{'Content-Type':'application/json', Authorization:'Bearer '+auth},body:JSON.stringify(task)});
    if ([401,422].includes(res.status)) return blocked;
    if (res.ok) return {kind:'queued',uid:(await res.text()).trim()};
  } catch { /* Lost response is not evidence that the enqueue failed. */ }
  return {kind:'unknown'};
}

function mountCatchFill(document, webview, {fetchRead = fetch, deckParser = parseDeck, actionLock = {owner:null}} = {}) {
  const el = id => document.getElementById('ot2-'+id);
  const panel = el('catch'), material = el('material'), volume = el('volume'), button = el('fill');
  const refreshButton = el('refresh'), confirmed = el('confirm'), info = el('info'), action = el('action');
  let layout = null, busy = false, hold = false, generation = 0, snapshot;
  function visible() {
    try {
      const page = new URL(webview.getURL());
      return layout && !document.hidden && page.origin === layout.origin && paths.includes(page.pathname) && !page.search && !page.hash;
    } catch { return false; }
  }
  async function get(origin,path,format='json') {
    const response = await fetchRead(origin+path,{method:'GET',credentials:'omit',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(3500)});
    if (!response.ok) throw Error('Read failed');
    return response[format]();
  }
  function idle(queue) {
    return Array.isArray(queue) && queue.length === 3 && queue.every(Array.isArray) && !queue[1].length && !queue[2].length;
  }
  async function read(current) {
    const [iteration, loaderIteration] = await Promise.all([get(current.origin,'/get_queue_iteration'),get(current.loaderOrigin,'/get_queue_iteration')]);
    const [rows,html,ot2State,ot2Queue,ot2Status,loaderState,loaderQueue,arm] = await Promise.all([
      get(current.origin,'/list_stocks'),get(current.origin,'/visualize_deck','text'),get(current.origin,'/queue_state','text'),get(current.origin,'/get_queue'),get(current.origin,'/driver_status'),
      get(current.loaderOrigin,'/queue_state','text'),get(current.loaderOrigin,'/get_queue'),get(current.loaderOrigin,'/driver_status')
    ]);
    const readyArm = Array.isArray(arm) && ['State: READY','Arm State: UP','Arm Up Limit: 0 / Arm Down Limit1'].every(
      line => arm.filter(s => typeof s === 'string' && s.startsWith(line.split(':')[0]+':')).join('') === line);
    const [end,loaderEnd] = await Promise.all([get(current.origin,'/get_queue_iteration'),get(current.loaderOrigin,'/get_queue_iteration')]);
    const exactDeck = Array.isArray(ot2Status) && [
      `Labware in slot ${current.stock_slot}: ${current.stock_labware}`,
      `Labware in slot ${current.tip_slot}: ${current.tip_labware}`,
      `Labware in slot ${current.destSlot}: ${current.destination_labware}`,
      `Pipette on right mount: ${current.right_pipette}`
    ].every(line => ot2Status.includes(line));
    return {rows,deck:deckParser(html,current),iteration,queue:ot2Queue,
      ready: exactDeck && end === iteration && loaderEnd === loaderIteration && Number.isFinite(iteration) && Number.isFinite(loaderIteration) &&
        ot2State.trim() === 'Ready' && idle(ot2Queue) && loaderState.trim() === 'Ready' && idle(loaderQueue) && readyArm};
  }
  const selectedPlan = () => snapshot && plan(snapshot.rows,snapshot.deck,material.value,volume.value,layout);
  function update() {
    const tasks = selectedPlan();
    button.disabled = !visible() || busy || (actionLock.owner === 'deck' || actionLock.owner === 'deck-hold') || hold || !snapshot?.ready || !tasks || !confirmed.checked;
    refreshButton.disabled = !layout || busy;
    if (snapshot) {
      info.textContent = !snapshot.ready ? 'Both queues must be idle and the loader Ready with arm up at its limit.' : tasks ?
        `${tasks[0].source} → ${tasks[0].dest} · tip ${tasks[0].tip_location} · ${tasks.map(t=>t.volume).join(' + ')} µL` :
        'Select a stock with an available dedicated P300 tip; enter 100–150 or 200–300 whole µL.';
    }
  }
  function newOption(value,label) {
    const option = document.createElement('option'); option.value = value; option.textContent = label; return option;
  }
  async function refresh() {
    const epoch = ++generation;
    snapshot = null;
    confirmed.checked = false;
    update();
    if (!visible() || busy) return;
    info.textContent = 'Checking stocks, deck and queues…';
    try {
      const next = await read(layout);
      if (epoch !== generation || !visible() || busy) return;
      if (!Array.isArray(next.rows)) throw Error('Invalid stock list');
      const previous = material.value;
      material.replaceChildren(newOption('', 'Select material'));
      for (const name of [...new Set(next.rows.map(s=>s?.name).filter(n=>typeof n==='string' && n.trim()))]) {
        material.append(newOption(name, name));
      }
      material.value = [...material.options].some(o=>o.value===previous) ? previous : '';
      snapshot = next;
    } catch {
      if (epoch === generation && visible()) info.textContent = 'Could not verify stocks, deck, queues or loader arm. Refresh to check again.';
    }
    update();
  }
  const resetConfirm = () => { confirmed.checked = false; update(); };
  document.addEventListener('ot2-deck-state', () => { invalidate(); if (!actionLock.owner && visible()) void refresh(); });
  material.addEventListener('change', resetConfirm);
  volume.addEventListener('input', resetConfirm);
  confirmed.addEventListener('change', update);
  refreshButton.addEventListener('click', () => { if (!busy) void refresh(); });
  button.addEventListener('click', async () => {
    const tasks = selectedPlan();
    if (button.disabled || !tasks || !visible() || !confirmed.checked || busy || (actionLock.owner === 'deck' || actionLock.owner === 'deck-hold') || hold) return;
    const epoch = ++generation, name = material.value, input = volume.value;
    const sameTab = () => epoch === generation && visible();
    busy = true;
    actionLock.owner = 'fill';
    document.dispatchEvent(new Event('ot2-fill-state'));
    material.disabled = volume.disabled = confirmed.disabled = true;
    confirmed.checked = false;
    update();
    const current = layout;
    let iteration;
    const result = await fill({plan:tasks, visible:sameTab,
      check:async (task,i,last) => {
        const fresh = await read(current);
        const freshTasks = plan(fresh.rows,fresh.deck,name,input,current,i ? task.tip_location : null);
        iteration = fresh.iteration;
        return fresh.ready && JSON.stringify(freshTasks) === JSON.stringify(tasks) &&
          (!i || fresh.queue[0].at(-1)?.uuid === last);
      },
      submit:(task,last) => webview.executeJavaScript(`(${guestSubmit})(${JSON.stringify(current.origin)},${JSON.stringify(task)},${iteration},${JSON.stringify(last ?? null)})`),
      wait:async uid => {
        const deadline = Date.now() + 90000;
        while (sameTab() && Date.now() < deadline) {
          const queue = await get(current.origin,'/get_queue');
          if (!Array.isArray(queue) || !Array.isArray(queue[0])) return null;
          const item = queue[0].find(t=>t.uuid===uid);
          if (item) return item.meta;
          await new Promise(resolve=>setTimeout(resolve,1000));
        }
        return null;
      },
      notify:(i,uid) => { action.textContent = `Stroke ${i+1}/${tasks.length} queued (${uid}); waiting for driver completion.`; }
    });
    hold = result.kind === 'hold';
    action.textContent = result.kind === 'complete' ? `OT-2 reported ${result.done} µL transferred (${result.uid}). Inspect the catch before loading the cell.` :
      hold ? `Fill stopped or outcome unknown; driver-confirmed strokes total ${result.done} µL${result.uid ? ` (last receipt ${result.uid})` : ''}. Do not repeat. Inspect the queue, pipette and catch; reconcile before reopening Andon.` :
      'Not queued. Refresh and recheck the stock, tip, deck and both queues.';
    busy = false;
    material.disabled = volume.disabled = confirmed.disabled = hold;
    if (hold) actionLock.owner = 'hold';
    else actionLock.owner = null;
    document.dispatchEvent(new Event('ot2-fill-state'));
    await refresh();
  });
  function invalidate() { generation++; snapshot = null; resetConfirm(); }
  document.addEventListener('visibilitychange', () => { invalidate(); if (visible()) void refresh(); });
  webview.addEventListener('did-start-navigation', e => { if (e.isMainFrame && !e.isInPlace && !e.isSameDocument) invalidate(); });
  webview.addEventListener('dom-ready', () => { if (visible()) void refresh(); });
  return {show(card) {
    const next = target(card);
    if (JSON.stringify(layout) === JSON.stringify(next)) return;
    layout = next;
    panel.hidden = !layout;
    invalidate();
    if (visible()) void refresh();
  }};
}

module.exports = {target,parseDeck,plan,fill,mountCatchFill};
