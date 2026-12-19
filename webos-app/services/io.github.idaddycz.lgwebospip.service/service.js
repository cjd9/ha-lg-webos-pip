/*
 * HA PIP pull-mode watcher (webOS JS service).
 *
 * webOS freezes a backgrounded web app: its timers and socket callbacks stop
 * until something relaunches it. So the app can't wait for commands itself.
 * This service runs in its own Node process, which isn't frozen. It keeps the
 * Home Assistant WebSocket open, watches one helper entity and, on a command,
 * launches the app with the command's params. Relaunching the running app makes
 * webOS raise its passive floating PIP window over whatever is playing.
 *
 * Methods (luna://io.github.idaddycz.lgwebospip.service/…):
 *   start  {url, token, watch}  connect (or reconnect if the settings changed)
 *   status {}                   connection state and counters, for debugging
 *
 * Written for Node v0.12.2, the JS-service runtime on webOS TV 4.5 (LG C9):
 * ES5 only, and ws pinned to 1.1.5, the last release that supports Node 0.12.
 */
'use strict';

var Service = require('webos-service');
// Loaded defensively: if it throws on this Node version, the service must still
// start and report why through `status` instead of dying silently.
var WebSocket = null;
var loadError = null;
try { WebSocket = require('ws'); } catch (e) { loadError = 'ws load failed: ' + (e && e.message); }

var SERVICE_ID = 'io.github.idaddycz.lgwebospip.service';
var APP_ID = 'io.github.idaddycz.lgwebospip';
var PING_MS = 30000;
var PONG_TIMEOUT = 10000;
var MAX_BACKOFF = 60000;
var PARAM_KEYS = ['camera', 'url', 'title', 'mode', 'position', 'size', 'timeout',
                  'muted', 'refresh', 'debug', 'close'];

var service = new Service(SERVICE_ID);

var cfg = null;              // {url, token, watch}
var ws = null;
var nextId = 1;
var subId = null;
var lastCommand = null;
var backoff = 2000;
var pingTimer = null;
var pongTimer = null;
var reconnectTimer = null;
var stats = {
  startedAt: new Date().toISOString(),
  state: 'idle',
  connects: 0,
  commands: 0,
  launches: 0,
  standbyLaunches: 0,
  lastStandbyLaunchAt: null,
  lastCommandAt: null,
  lastError: loadError,
  node: process.version,
  keepAlive: 'pending'
};

function log(text) { console.log('[pip-svc] ' + text); }

// Without an activity, webOS stops an idle JS service after a few seconds.
try {
  service.activityManager.create('keepAlive', function () { stats.keepAlive = 'created'; log('keepAlive activity created'); });
} catch (e) {
  stats.keepAlive = 'failed: ' + (e && e.message);
}

service.register('start', function (msg) {
  var p = msg.payload || {};
  if (!p.url || !p.token || !p.watch) {
    msg.respond({ returnValue: false, errorText: 'url, token and watch are required' });
    return;
  }
  var next = { url: String(p.url).replace(/\/+$/, ''), token: String(p.token), watch: String(p.watch) };
  var changed = !cfg || cfg.url !== next.url || cfg.token !== next.token || cfg.watch !== next.watch;
  cfg = next;
  if (changed || stats.state === 'auth_invalid' || stats.state === 'idle') {
    backoff = 2000;
    reconnectNow();
  }
  msg.respond({ returnValue: true, state: stats.state });
});

service.register('status', function (msg) {
  msg.respond({
    returnValue: true,
    state: stats.state,
    watch: cfg ? cfg.watch : null,
    url: cfg ? cfg.url : null,
    startedAt: stats.startedAt,
    connects: stats.connects,
    commands: stats.commands,
    launches: stats.launches,
    standbyLaunches: stats.standbyLaunches,
    lastStandbyLaunchAt: stats.lastStandbyLaunchAt,
    lastCommandAt: stats.lastCommandAt,
    lastError: stats.lastError,
    node: stats.node,
    keepAlive: stats.keepAlive
  });
});

// ---------- connection ----------

function reconnectNow() {
  clearTimeout(reconnectTimer);
  teardown();
  connect();
}

function teardown() {
  clearInterval(pingTimer);
  clearTimeout(pongTimer);
  pingTimer = pongTimer = null;
  subId = null;
  if (ws) {
    ws.removeAllListeners();
    ws.on('error', function () {});   // a late error must not crash the service
    try { ws.terminate(); } catch (e) {}
    ws = null;
  }
}

function connect() {
  if (!cfg) return;
  if (!WebSocket) { stats.state = 'error'; return; }   // see lastError (ws load)
  stats.state = 'connecting';
  var url = cfg.url.replace(/^http/i, 'ws') + '/api/websocket';
  // ws 1.x (the last version that runs on the TV's Node 0.12) has no
  // handshakeTimeout option, so time the connect ourselves.
  var sock = ws = new WebSocket(url);
  var connectTimer = setTimeout(function () {
    if (sock === ws && stats.state === 'connecting') {
      stats.lastError = 'connect timeout';
      try { sock.terminate(); } catch (e) {}
      scheduleReconnect();
    }
  }, 15000);
  sock.on('open', function () { clearTimeout(connectTimer); });
  sock.on('message', function (data) {
    var msgs;
    try { msgs = JSON.parse(data); } catch (e) { return; }
    (Array.isArray(msgs) ? msgs : [msgs]).forEach(handle);
  });
  sock.on('error', function (e) { stats.lastError = String((e && e.message) || e); });
  sock.on('close', function () { if (sock === ws) scheduleReconnect(); });
}

function send(obj) {
  if (!ws || ws.readyState !== WebSocket.OPEN) return null;
  obj.id = nextId++;
  ws.send(JSON.stringify(obj));
  return obj.id;
}

function handle(m) {
  if (m.type === 'auth_required') {
    ws.send(JSON.stringify({ type: 'auth', access_token: cfg.token }));
  } else if (m.type === 'auth_ok') {
    stats.connects++;
    stats.state = 'subscribing';
    subId = send({ type: 'subscribe_entities', entity_ids: [cfg.watch] });
    startPing();
  } else if (m.type === 'auth_invalid') {
    stats.state = 'auth_invalid';           // no retry until start() gets new settings
    stats.lastError = 'auth_invalid: ' + (m.message || '');
    teardown();
  } else if (m.type === 'result' && m.id === subId) {
    if (m.success) {
      stats.state = 'watching';
      backoff = 2000;
      log('watching ' + cfg.watch);
      // A reconnect usually means the TV just woke from standby (remote off/on).
      // Standby kills the app but not this service, and a fresh launch over
      // Netflix/YouTube can fail to show. So restart the app now, invisibly,
      // while the TV is most likely still on its home screen; every PIP after
      // that is a relaunch of a running app. Harmless if it's already running.
      if (stats.connects > 1) launchApp({ standby: true }, 'standby (reconnect)');
    } else {
      stats.lastError = 'subscribe failed: ' + JSON.stringify(m.error || {});
      if (ws) ws.close();
    }
  } else if (m.type === 'pong') {
    clearTimeout(pongTimer);
  } else if (m.type === 'event' && m.id === subId) {
    onEvent(m.event || {});
  }
}

function startPing() {
  clearInterval(pingTimer);
  pingTimer = setInterval(function () {
    if (send({ type: 'ping' }) === null) return;
    clearTimeout(pongTimer);
    pongTimer = setTimeout(function () {
      stats.lastError = 'no pong';
      if (ws) ws.terminate();               // → close → reconnect
    }, PONG_TIMEOUT);
  }, PING_MS);
}

function scheduleReconnect() {
  teardown();
  if (stats.state === 'auth_invalid') return;
  stats.state = 'waiting';
  var wait = backoff;
  backoff = Math.min(MAX_BACKOFF, backoff * 2);
  log('connection lost, retrying in ' + wait / 1000 + ' s');
  reconnectTimer = setTimeout(connect, wait);
}

// ---------- commands ----------

function onEvent(ev) {
  // "a" = current value on (re)subscribe: remember it, don't act on it, so a
  // TV that turns on later doesn't replay an old popup.
  var added = ev.a && ev.a[cfg.watch];
  if (added) { lastCommand = added.s; return; }
  var changed = ev.c && ev.c[cfg.watch] && ev.c[cfg.watch]['+'];
  if (!changed || changed.s === undefined || changed.s === lastCommand) return;
  lastCommand = changed.s;
  runCommand(String(changed.s));
}

function runCommand(text) {
  var cmd = null;
  try { cmd = JSON.parse(text.replace(/^\s*PIP\s+/i, '')); } catch (e) {}
  if (!cmd || typeof cmd !== 'object') { log('ignored: ' + text.slice(0, 60)); return; }
  var params = {};
  PARAM_KEYS.forEach(function (k) { if (cmd[k] !== undefined) params[k] = cmd[k]; });
  if (!params.close && !params.camera && !params.url) return;
  stats.commands++;
  stats.lastCommandAt = new Date().toISOString();
  log('command: ' + JSON.stringify(params));
  launchApp(params, 'command');
}

function launchApp(params, why) {
  service.call('luna://com.webos.applicationManager/launch', { id: APP_ID, params: params }, function (resp) {
    var r = (resp && resp.payload) || {};
    if (r.returnValue === false) {
      stats.lastError = 'launch (' + why + ') failed: ' + (r.errorText || r.errorCode);
    } else if (params.standby) {
      stats.standbyLaunches++;
      stats.lastStandbyLaunchAt = new Date().toISOString();
    } else {
      stats.launches++;
    }
  });
}
