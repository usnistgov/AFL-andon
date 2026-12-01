const test = require('node:test');
const assert = require('node:assert/strict');
const {mountDeckReload, guestRestore} = require('../deckReload');
const id = 'a'.repeat(64);
const rid = '00000000-0000-4000-8000-000000000001';
const receipt = 'QD-00000000-0000-4000-8000-000000000003';
const task = {task_name:'restore_last_known_deck',snapshot_id:id,run_id:rid,confirmed:true};
async function drive(t, output, previewVersion=2) {
  const nodes={};
  function node(key) { return nodes[key] ??= {checked:false, events:{}, addEventListener(e,fn){ this.events[e]=fn; }}; }
  const doc={hidden:false, getElementById:key=>node(key),addEventListener(){},dispatchEvent(){}};
  const btn=key=>node(`ot2-deck-${key}`);
  let dequeued=false, dispatches=0, reloads=0;
  const guest={ getURL:()=> 'http://ot2.invalid:5005/new', addEventListener(){}, reload(){reloads++;},
    async executeJavaScript(src){ dispatches++; assert.match(src, new RegExp(id)); dequeued=true; return {uid:receipt}; }};
  const mount=mountDeckReload(doc,guest,{owner:null},async url=>{
    const route=new URL(url).pathname;
    const body={ '/get_last_known_deck':{version:previewVersion,snapshot_id:id,run_id:rid,timestamp:'fixture time',labware:{},mounts:{},tips_available:{},stocks:[],occupied:[]},
      '/queue_state':'Ready','/get_queue_iteration':42,'/get_queued_commands':{[task.task_name]:{}},
      '/get_queue':[dequeued ? [{uuid:receipt,task,meta:{exit_state:'Success!',return_val:output}}] : [],[],[]] }[route];
    return {ok:true,json:async()=>body,text:async()=>body};
  });
  mount.show({active:true,instrument_controls:{deck_reload:true},host:'ot2.invalid',httpPort:5005,server_type:'module',server_module:'AFL.automation.prepare.OT2Prepare -i',webview_url:'http://ot2.invalid:5005/new'});
  await btn('preview').events.click();
  assert.equal(dispatches,0);
  btn('confirm').checked=true; btn('confirm').events.change();
  await btn('restore').events.click();
  return {dispatches,reloads,text:btn('status').textContent};
}
test('renders verified reattachment and refreshes View Deck', async t=>{
  const r=await drive(t,{status:'reattached',snapshot_id:id,run_id:rid});
  assert.equal(r.dispatches,1); assert.equal(r.reloads,1); assert.match(r.text,/Reconnected.*same idle run/);
});
test('explains blocked receipt even when queue wrapper says Success', async t=>{
  const r=await drive(t,{status:'blocked',reason:'Saved run is no longer present.'});
  assert.equal(r.dispatches,1); assert.equal(r.reloads,0); assert.match(r.text,/^Deck reload blocked.*no longer present/); assert.ok(r.text.includes(receipt));
});
test('cannot dispatch to legacy create-run backend', async t=>{
  const r=await drive(t,{status:'restored',snapshot_id:id},1);
  assert.equal(r.dispatches,0); assert.equal(r.reloads,0); assert.match(r.text,/same-run deck reload/);
});

test('guest rechecks exact run and sends only one confirmed fixture enqueue', async () => {
  const original = global.fetch;
  global.location = new URL('http://ot2.invalid:5005/new');
  global.login = async () => 'fixture-token';
  let current = '00000000-0000-4000-8000-000000000002';
  const posts=[];
  global.fetch = async (url, opts) => {
    if (opts.method === 'POST') {
      assert.equal(url,'http://ot2.invalid:5005/enqueue');
      posts.push(JSON.parse(opts.body));
      return {ok:true,text:async()=>receipt};
    }
    const result = {'/get_last_known_deck':{version:2,snapshot_id:id,run_id:current},'/get_queue':[[],[],[]],'/queue_state':'Ready','/get_queue_iteration':42}[new URL(url).pathname];
    return {ok:true,json:async()=>result,text:async()=>result};
  };
  try {
    assert.deepEqual(await guestRestore('http://ot2.invalid:5005',id,rid,42),{blocked:true});
    assert.deepEqual(posts,[]);
    current=rid;
    assert.deepEqual(await guestRestore('http://ot2.invalid:5005',id,rid,42),{uid:receipt});
    assert.deepEqual(posts,[task]);
  } finally { global.fetch=original; delete global.login; delete global.location; }
});

test('unmatched completion holds instead of showing a restored deck', async t=>{
  const r=await drive(t,{status:'reattached',snapshot_id:id,run_id:'00000000-0000-4000-8000-000000000002'});
  assert.equal(r.dispatches,1); assert.equal(r.reloads,0); assert.match(r.text,/Do not retry/);
});
