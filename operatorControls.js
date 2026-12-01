const operatorPaths = ['/', '/new'];

function httpOrigin(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      url.pathname === '/' && !url.search && !url.hash ? url.origin : null;
  } catch { return null; }
}

function operatorOrigin(card) {
  if (card?.active !== true || card.server_type !== 'module' ||
      !/^(?:[\w.-]+|\[[\da-f:]+\])$/i.test(card.host || '') || !/^\d+$/.test(String(card.httpPort))) return null;
  try {
    const url = new URL(card.webview_url || `http://${card.host}:${card.httpPort}/`);
    const base = new URL(`${url.protocol}//${card.host}:${card.httpPort}/`);
    return httpOrigin(base) && url.origin === base.origin && !url.username && !url.password &&
      operatorPaths.includes(url.pathname) && !url.search && !url.hash ? base.origin : null;
  } catch { return null; }
}

function ot2Origin(card) {
  return /^AFL\.automation\.prepare\.OT2Prepare(?:\s+-i)?$/.test(card?.server_module || '') ? operatorOrigin(card) : null;
}

module.exports = { operatorPaths, httpOrigin, operatorOrigin, ot2Origin };
