const { ot2Origin } = require('./operatorControls');
const hash = /^[0-9a-f]{64}$/;
const uid = /^QD-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const runId = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const task = 'restore_last_known_deck';
const previewRoute = '/get_last_known_deck';

function previewText(p) {
  if (p?.version !== 2 || typeof p.run_id !== 'string' || !runId.test(p.run_id) || typeof p.snapshot_id !== 'string' || !hash.test(p.snapshot_id)) throw Error(p?.reason || 'This OT-2 service does not support same-run deck reload.');
  return [`Saved ${p.timestamp} (station time) — software record, not a physical scan.`,
    `Resume native run ${p.run_id}. No new run will be created.`,
    Object.entries(p.labware).map(([s,n])=>`${s}: ${n}`).join(' · '),
    Object.entries(p.mounts).map(([m,n])=>`${m}: ${n} (${p.tips_available?.[m] ?? 'unknown'} available)`).join(' · '),
    ...p.stocks.map(s=>`${s.name} ${s.well} · ${s.remaining} remaining · tips ${s.tips.join(', ')}`),
    `Occupied sample wells: ${p.occupied.join(', ') || 'none'}`].join('\n');
}

// Serialized as a fixed function into the selected trusted driver page.
async function guestRestore(base, id, rid, iteration) {
  const matches = () => location.origin === base && ['/', '/new'].includes(location.pathname) && !location.search && !location.hash;
  if (typeof rid !== 'string' || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(rid) || !Number.isFinite(iteration) || !matches() || typeof login !== 'function' || !/^[0-9a-f]{64}$/.test(id)) return {blocked:true};
  const get = async (route, format) => {
    const r = await fetch(base+route,{method:'GET',cache:'no-store',redirect:'error',signal:AbortSignal.timeout(3500)});
    if (!r.ok) throw Error('Read failed');
    return r[format]();
  };
  let auth, timer;
  try {
    auth = await Promise.race([login(),new Promise(resolve=>{timer=setTimeout(resolve,3500);})]).finally(()=>clearTimeout(timer));
    if (typeof auth !== 'string' || !auth || !matches()) return {blocked:true};
    const [p,q,state] = await Promise.all([get('/get_last_known_deck','json'),get('/get_queue','json'),get('/queue_state','text')]);
    if (p?.version !== 2 || p.run_id !== rid || p.snapshot_id !== id || state.trim() !== 'Ready' || !Array.isArray(q) || q.length !== 3 ||
        !q.every(Array.isArray) || q[1].length || q[2].length || (await get('/get_queue_iteration','json')) !== iteration || !matches()) return {blocked:true};
  } catch { return {blocked:true}; }
  const r = await fetch(base+'/enqueue',{method:'POST',redirect:'error',signal:AbortSignal.timeout(3500),
    headers:{'Content-Type':'application/json',Authorization:'Bearer '+auth},
    body:JSON.stringify({task_name:'restore_last_known_deck',snapshot_id:id,run_id:rid,confirmed:true})});
  if (!r.ok) throw Error('Enqueue response unknown');
  return {uid:(await r.text()).trim()};
}

function mountDeckReload(document, webview, actionLock, fetchRead = fetch, sleep = ms => new Promise(r=>setTimeout(r,ms))) {
  const el = name => document.getElementById(`ot2-deck${name ? '-'+name : ''}`);
  const panel = el(), preview = el('preview'), review = el('review'), summary = el('summary'), confirm = el('confirm'),
    restore = el('restore'), status = el('status');
  let origin = null, generation = 0, selected, busy = false, held = false;
  function visible() {
    try {
      const p = new URL(webview.getURL());
      return origin && !document.hidden && p.origin === origin && ['/', '/new'].includes(p.pathname) &&
        !p.username && !p.password && !p.search && !p.hash;
    } catch { return false; }
  }
  function update() {
    restore.disabled = !visible() || !selected || !confirm.checked || busy || held || !!actionLock.owner;
    preview.disabled = !visible() || busy || held || !!actionLock.owner;
  }
  function invalidate() { generation++; selected = null; confirm.checked = false; review.hidden = true; update(); }
  async function get(base, path, format='json') {
    const r = await fetchRead(base+path,{method:'GET',credentials:'omit',redirect:'error',cache:'no-store',signal:AbortSignal.timeout(3500)});
    if (!r.ok) throw Error('Deck reload is unavailable on this OT-2 service.');
    return r[format]();
  }
  confirm.addEventListener('change',update);
  preview.addEventListener('click',async () => {
    if (preview.disabled || !visible() || actionLock.owner) return;
    invalidate();
    const epoch = generation;
    status.textContent = 'Reading saved deck…';
    try {
      const p = await get(origin, previewRoute);
      const text = previewText(p);
      if (epoch !== generation || !visible() || actionLock.owner) return;
      selected = p; summary.textContent = text; review.hidden = false;
      status.textContent = 'Review the saved state before confirming. No setup requested yet.';
    } catch(e) { if (epoch === generation) status.textContent = e.message; }
    update();
  });
  restore.addEventListener('click',async () => {
    if (restore.disabled || !visible() || !confirm.checked || !selected || actionLock.owner) return;
    const {snapshot_id:id,run_id:rid} = selected;
    const base = origin;
    invalidate();
    const epoch = generation;
    busy = true; actionLock.owner = 'deck';
    const signal = () => document.dispatchEvent(new Event('ot2-deck-state'));
    signal(); update();
    let sent = false, receipt;
    try {
      const [state,q,iteration,commands] = await Promise.all([get(base, '/queue_state','text'),get(base, '/get_queue'),get(base, '/get_queue_iteration'),get(base, '/get_queued_commands')]);
      if (epoch !== generation || !visible() || state.trim() !== 'Ready' || !Array.isArray(q) || q.length !== 3 || !q.every(Array.isArray) || q[1].length || q[2].length || !Number.isFinite(iteration) || !Object.hasOwn(commands,task)) throw Error('OT-2 must be idle and support deck reload. Preview again.');
      sent = true;
      const reply = await webview.executeJavaScript(`(${guestRestore})(${JSON.stringify(base)},${JSON.stringify(id)},${JSON.stringify(rid)},${iteration})`);
      if (reply?.blocked) { sent=false; throw Error('Queue, page or saved deck changed. Preview again.'); }
      if (typeof reply?.uid !== 'string' || !uid.test(reply.uid)) throw Error('Missing queue receipt');
      receipt = reply.uid;
      status.textContent = `Deck reload queued (${receipt}). Waiting for verified readback…`;
      const deadline = Date.now()+120000;
      while (Date.now() < deadline) {
        const queue = await get(base, '/get_queue');
        const meta = queue[0].find(row=>row.uuid === receipt && row.task?.task_name === task)?.meta;
        if (meta) {
          const r = meta.return_val;
          if (meta.exit_state !== 'Success!') throw Error('Driver reported a failure');
          if (r?.status === 'blocked') { sent=false; throw Error(`Deck reload blocked (${receipt}): ${r.reason || 'Driver blocked restore.'}`); }
          if (r?.snapshot_id !== id || r.run_id !== rid || !['already-matches','reattached'].includes(r.status)) throw Error('Readback not verified');
          sent=false;
          status.textContent = `${r.status === 'reattached' ? 'Reconnected to the same idle run' : 'Already connected to the same idle run'} (${receipt}). Check View Deck before use.`;
          if (epoch === generation && visible()) webview.reload?.();
          return;
        }
        await sleep(500);
      }
      throw Error('Restore not confirmed within 120 seconds');
    } catch(e) {
      held = sent;
      status.textContent = sent ? `Software deck reload may be partial or unconfirmed${receipt ? ' ('+receipt+')' : ''}. Do not retry; reconcile the queue and deck.` : e.message;
    } finally {
      busy=false; actionLock.owner=held ? 'deck-hold' : null; signal(); update();
    }
  });
  document.addEventListener('ot2-fill-state',invalidate);
  document.addEventListener('visibilitychange',invalidate);
  webview.addEventListener('dom-ready',update);
  webview.addEventListener('did-start-navigation',e=>{if (e.isMainFrame) invalidate();});
  return {show(card) { origin=card?.instrument_controls?.deck_reload === true ? ot2Origin(card) : null; panel.hidden=!origin; invalidate(); }};
}

module.exports = { mountDeckReload, previewText, guestRestore };
