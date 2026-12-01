const {test} = require('node:test');
const assert = require('node:assert/strict');
const feature = require('../catchFill');
const fixtureLayout = { loader_origin: 'http://loader.invalid:5000', stock_labware: 'example_stock_plate', tip_labware: 'example_tiprack', destination_labware: 'example_catch', stock_slot: 2, tip_slot: 6, destination: '10A1', right_pipette: 'p300_single_v1.4' };
const card = {active:true, host:'ot2.invalid', httpPort:5005, instrument_controls: {catch_fill: fixtureLayout},
  server_type:'module', server_module:'AFL.automation.prepare.OT2Prepare -i'};
const stock = {name:'Example stock', sources:[{location:'2A4',remaining_volume:'1000 ul'}], tip_location:['6A4','5A4']};
const deck = {catch:true, stockWells:['A4'], tips:['A4'], used:[], right:true};
const one = {task_name:'transfer', source:'2A4', dest:'10A1', volume:150, tip_location:'6A4',
  to_top:true, post_aspirate_delay:1, drop_tip:false, return_tip:false};
const two = {...one, return_tip:true};
const uid = n => `QD-00000000-0000-0000-0000-00000000000${n}`;
const completed = task => ({exit_state:'Success!',return_val:{status:'executed', source:task.source,dest:task.dest,
  requested_tip:{location:task.tip_location}, requested_volume_ul:task.volume, subtransfers_ul:[task.volume], pipette_mount:'right',
  options:{tip_location:task.tip_location,return_tip:task.return_tip,drop_tip:false}}});

test('only an opted-in matching OT-2 has the catch control', () => {
  assert.ok(feature.target(card));
  for (const other of [{instrument_controls: undefined},{server_module:'Other'},{active:false},{webview_url:'http://ot2.invalid:5005/visualize_deck'},{webview_url:'http://ot2.invalid:5051/'}])
    assert.equal(feature.target({...card,...other}), null);
});
test('selects the dedicated P300 tip and builds exact 2 × 150 catch payloads', () => {
  assert.deepEqual(feature.plan([stock],deck,'Example stock','300',fixtureLayout), [one,two]);
  assert.deepEqual(feature.plan([stock],deck,'Example stock','150',fixtureLayout), [two]);
});
test('invalid volume, depleted stock, missing route, ambiguous or unavailable tips fail closed', () => {
  assert.equal(typeof feature.plan,'function');
  for (const v of ['', '0','NaN','1e2','100.5','301','99','-100']) assert.equal(feature.plan([stock],deck,'Example stock',v,fixtureLayout),null);
  for (const bad of [{...deck,catch:false},{...deck,tips:[]},{...deck,right:false}]) assert.equal(feature.plan([stock],bad,'Example stock','300',fixtureLayout),null);
  for (const rows of [[stock,stock],[{...stock,tip_location:['5A4']}],[{...stock,sources:[{location:'2A4',remaining_volume:'299 ul'}]}],
    [stock,{name:'Other',sources:[{location:'2A3'}],tip_location:['6A4']}],[{...stock,tip_location:['6A4','6A3']}]] )
    assert.equal(feature.plan(rows,deck,'Example stock','300',fixtureLayout),null);
  assert.equal(feature.plan([stock],{...deck,tips:[],used:['A4']},'Example stock','300',fixtureLayout,'6A4')?.[0].return_tip,false);
});
for (const mode of ['ok','loader block','held tip lost','first error','first timeout','unknown POST','wrong completion','tab hidden']) {
  test(`explicit fill sequence: ${mode}`, async () => {
    const sent=[]; const checks=[]; let visible=true;
    const result=await feature.fill?.({plan:[one,two], visible:()=>visible,
      check: async (_task, i) => { checks.push(i); return !(mode==='loader block' && i===1); },
      submit: async task => {sent.push(task); if(mode==='unknown POST') throw Error('connection lost'); return {kind:'queued',uid:uid(sent.length)};},
      wait: async (_,task) => {
        if(mode==='first timeout') throw Error('timed out');
        if(mode==='tab hidden') visible=false;
        if(mode==='held tip lost') return {...completed(task),return_val:{...completed(task).return_val,requested_tip:null}};
        if(mode==='first error') return {exit_state:'Error!'};
        if(mode==='wrong completion') return completed({...task,volume:149});
        return completed(task);
      },
      notify:()=>{}
    });
    assert.equal(result?.kind, mode==='ok'?'complete':'hold');
    assert.deepEqual(sent,mode==='ok'?[one,two]:[one]);
    assert.deepEqual(checks,['ok','loader block'].includes(mode)?[0,1]:[0]);
  });
}
module.exports = {card,stock,deck,one,two,uid,completed};

const vm = require('node:vm');
const fs = require('node:fs');
const path = require('node:path');
const turn = () => new Promise(resolve=>setImmediate(resolve));
for (const mode of ['ok','error','lost response','unsafe loader','changed iteration','wrong guest']) {
  test(`card click through real guest script: ${mode}`, async () => {
    const ids = [...fs.readFileSync(path.join(__dirname,'../index.html'),'utf8').matchAll(/id="(ot2-[^"]+)"/g)].map(m=>m[1]);
    class Control extends EventTarget {
      options = []; value = ''; checked = false; hidden = true; disabled = false;
      replaceChildren(...args) { this.options = args; }
      append(item) { this.options.push(item); }
    }
    const nodes = Object.fromEntries(ids.map(id=>[id,new Control()]));
    const el = name=>nodes['ot2-'+name];
    const doc = Object.assign(new EventTarget(),{hidden:false,getElementById:id=>nodes[id],createElement:()=>new Control()});
    const webview = Object.assign(new EventTarget(),{getURL:()=> 'http://ot2.invalid:5005/new'});
    const posts=[], history=[];
    let iteration=123.5, requests=0;
    const json = data=> Response.json(data);
    const fetchRead = async (url, options) => {
      requests++;
      assert.equal(options.method,'GET');
      const {origin,pathname} = new URL(url);
      if (origin==='http://loader.invalid:5000') {
        if(pathname==='/get_queue_iteration') return json(456.5);
        if(pathname==='/queue_state') return new Response('Ready');
        if(pathname==='/get_queue') return json([[],[],[]]);
        if(pathname==='/driver_status') return json(['State: READY',posts.length && mode==='unsafe loader'?'Arm State: DOWN':'Arm State: UP','Arm Up Limit: 0 / Arm Down Limit1']);
      }
      assert.equal(origin,'http://ot2.invalid:5005');
      if(pathname==='/get_queue_iteration') return json(iteration);
      if(pathname==='/queue_state') return new Response('Ready');
      if(pathname==='/get_queue') return json([history,[],[]]);
      if(pathname==='/driver_status') return json(['Labware in slot 2: example_stock_plate','Labware in slot 6: example_tiprack','Labware in slot 10: example_catch','Pipette on right mount: p300_single_v1.4','Pipette on left mount: example_left']);
      if(pathname==='/list_stocks') return json([stock]);
      if(pathname==='/visualize_deck') return new Response('fixture');
      assert.fail(url);
    };
    webview.executeJavaScript = source => vm.runInNewContext(source,{
      location:new URL(mode==='wrong guest'?'http://spectrometer.invalid:5051/new':webview.getURL()),
      login:async ()=>'test-only', AbortSignal, setTimeout, clearTimeout,
      fetch:async (url, options)=> {
        const {origin, pathname: route} = new URL(url);
        assert.equal(origin,'http://ot2.invalid:5005');
        if(route!=='/enqueue') {
          if(route==='/get_queue_iteration' && mode==='changed iteration') return json(iteration+1);
          return fetchRead('http://ot2.invalid:5005'+route,{method:'GET'});
        }
        assert.equal(options.method,'POST');
        assert.equal(options.headers.Authorization,'Bearer test-only');
        const task=JSON.parse(options.body); posts.push(task);
        if(mode==='lost response') throw Error('response lost');
        const id=uid(posts.length);
        iteration++;
        history.push({uuid:id,meta:mode==='error'?{exit_state:'Error!'}:completed(task)});
        return new Response(id);
      }
    });
    const mounted=feature.mountCatchFill(doc,webview,{fetchRead,deckParser:()=>posts.length===1?{...deck,tips:[],used:['A4']}:deck});
    const fire = (name,type)=>el(name).dispatchEvent(new Event(type));
    mounted.show({...card,instrument_controls:undefined});
    assert.equal(el('catch').hidden,true);
    assert.equal(requests,0);
    mounted.show(card);
    await turn();
    assert.equal(el('catch').hidden,false);
    assert.equal(el('fill').disabled,true);
    assert.equal(el('material').value,'');
    assert.equal(el('volume').value,'');
    assert.equal(el('material').options[1].value,'Example stock');
    el('material').value='Example stock'; fire('material','change');
    el('volume').value='300'; fire('volume','input');
    el('confirm').checked=true; fire('confirm','change');
    fire('refresh','click'); await turn();
    assert.equal(posts.length,0);
    assert.equal(el('fill').disabled,true);
    el('confirm').checked=true; fire('confirm','change');
    assert.equal(el('fill').disabled,false);
    fire('fill','click'); fire('fill','click');
    for (let i=0;i<20 && el('refresh').disabled;i++) await turn();
    assert.deepEqual(posts,mode==='ok'?[one,two]:['wrong guest','changed iteration'].includes(mode)?[]:[one]);
    assert.match(el('action').textContent,mode==='ok'?/reported 300 µL transferred.*0002/:['wrong guest','changed iteration'].includes(mode)?/Not queued/:/Do not repeat/);
    assert.equal(el('fill').disabled,true);
    mounted.show(null);
    const last = requests;
    fire('fill','click'); await turn();
    assert.equal(requests,last);
    assert.equal(el('catch').hidden,true);
  });
}
