'use strict';

function serverActivity(queueResult) {
  if (!queueResult?.ok) return 'down';
  return String(queueResult.state || '').trim().toLowerCase() === 'paused'
    ? 'paused'
    : 'active';
}

function serverActivityPresentation(queueResult) {
  const state = serverActivity(queueResult);
  return {
    state,
    label: `SERVER ${state.toUpperCase()}`,
    cardClass: state === 'active' ? 'status-up' : (state === 'paused' ? 'status-yellow' : 'status-down'),
    sidebarClass: state === 'active' ? 'status-green' : (state === 'paused' ? 'status-yellow' : 'status-red')
  };
}

// Device Server mode can point at generic health endpoints. An explicit
// queue_state URL identifies the AFL protocol regardless of launch method;
// with no override, AFL automation modules conventionally expose that route.
function isAflRestCard(card) {
  if (!card || card.server_type === 'tiled' || card.tiled_management) return false;
  if (card.status_url) {
    try {
      const url = new URL(card.status_url);
      return ['http:', 'https:'].includes(url.protocol) && /^\/queue_state\/?$/.test(url.pathname);
    } catch (_) {
      return false;
    }
  }
  return !card.device && /^AFL\.automation\./.test(card.server_module || '');
}

function restActivityPresentation(result) {
  let state, label;
  if (result?.pending) {
    return { state: 'pending', label: 'API NOT CHECKED', cardClass: '', sidebarClass: 'status-white' };
  }
  if (!result?.ok) {
    state = 'down';
    label = result?.httpStatus ? `API HTTP ${result.httpStatus}` : 'API NOT RESPONDING';
  } else {
    // AFL-automation's literal Active means the queue daemon is busy.
    state = String(result.state || '').trim().toLowerCase();
    if (state === 'active') state = 'busy';
    if (['ready', 'busy', 'paused', 'debug', 'idle'].includes(state)) {
      label = `SERVER ${state.toUpperCase()}`;
    } else {
      state = 'unknown';
      label = 'API STATE UNKNOWN';
    }
  }
  const attention = ['paused', 'debug', 'unknown'].includes(state);
  return {
    state, label,
    cardClass: state === 'down' ? 'status-down' : (attention ? 'status-yellow' : 'status-up'),
    sidebarClass: state === 'down' ? 'status-red' : (attention ? 'status-yellow' : 'status-green')
  };
}

module.exports = { serverActivity, serverActivityPresentation, isAflRestCard, restActivityPresentation };
