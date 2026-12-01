const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { once } = require('node:events');
const test = require('node:test');
const SSHOperations = require('../sshOperations');

async function fixture(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'andon-monitor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const config = path.join(dir, 'launchers.json');
  const profile = path.join(dir, 'service.yml');
  const global = path.join(dir, 'config.json');
  const requests = [];
  let status = 200;
  const server = http.createServer((req, res) => {
    requests.push([req.method, req.url, req.headers.authorization]);
    res.writeHead(status).end();
  });
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;
  await fs.writeFile(profile, `uvicorn:\n  port: ${port}\nauthentication:\n  single_user_api_key: fixture-key\ntrees: []\n`);
  const card = { server_type: 'tiled', host: '127.0.0.1', active: true, config_file_location: profile };
  await fs.writeFile(config, JSON.stringify({ observed: { ...card, tiled_mode: 'existing' }, managed: { ...card, tiled_mode: 'managed' }, legacy: card }));
  const reopen = async () => {
    const ops = new SSHOperations(config, undefined, { aflGlobalConfigPath: global });
    await ops.loadConfig();
    return ops;
  };
  const ops = await reopen();
  return { ops, reopen, requests, global, server, setStatus: value => { status = value; } };
}

test('existing Tiled cannot run lifecycle or SSH actions, including local shutdown', async t => {
  const { ops, requests } = await fixture(t);
  ops.executeCommand = ops.localStop = () => assert.fail('must not invoke a lifecycle command');
  for (const action of ['startServer', 'stopServer', 'restartServer', 'getServerLog', 'getServerLogSize', 'joinServer']) {
    assert.match((await ops[action]('observed')).error, /existing Tiled/i);
  }
  ops.beginLocalShutdown(['observed']);
  assert.deepEqual(ops.getServersByHost(), { '127.0.0.1': ['managed', 'legacy'] });
  assert.deepEqual(requests, []);
  assert.equal(ops.stoppedServers.has('observed'), false);
});

test('both modes and legacy round-trip; the observer leaves driver discovery unchanged', async t => {
  const { ops, reopen, requests, global, server, setStatus } = await fixture(t);
  for (const name of ['observed', 'managed', 'legacy']) {
    await ops.prepareTiledServer(ops.config[name]);
    assert.equal((await ops.probeServerHealth(name)).statusCode, 200);
  }
  setStatus(401);
  assert.equal((await ops.probeServerHealth('observed')).statusCode, 401);
  assert.ok(requests.every(req => req.join(' ') === 'GET /api/v1/metadata/ Apikey fixture-key'));
  assert.equal(ops.activeTiledConnection, null);
  await assert.rejects(fs.stat(global), { code: 'ENOENT' });
  setStatus(200);
  await ops.saveConfig();
  const reloaded = await reopen();
  assert.equal(reloaded.config.observed.tiled_mode, 'existing');
  assert.equal(reloaded.config.managed.tiled_mode, 'managed');
  assert.equal(reloaded.config.legacy.tiled_mode, undefined);
  const routed = await reloaded.discoverActiveTiledConnection();
  assert.equal(routed.serverName, 'observed');
  assert.equal(routed.tiledApiKey, 'fixture-key');
  assert.equal(routed.tiledServer, `http://127.0.0.1:${server.address().port}`);
});
