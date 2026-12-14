/*
 * HA PIP: shows one Home Assistant camera (or any video URL) in a small box
 * over whatever the TV is playing, then closes itself.
 *
 * Launch params (sent by the Home Assistant integration via
 * webostv.command -> system.launcher/launch):
 *   {camera | url, title, mode, position, size, timeout, muted, refresh, debug}
 *       show a PIP; launching again while open swaps the feed
 *       (debug: true shows how long each step took)
 *   {close: true}                     hide the PIP
 *   {connect: {url, token}}           store the HA connection on the TV
 *                                     (may be combined with a camera)
 *   {standby: true}                   start (or stay) running in the background
 *   {} / {settings: true}             open the setup screen (app list launch)
 *
 * The app stays running after the PIP closes (see window.js): launching an
 * app stops the video in the app in front, relaunching a running one doesn't.
 */
(function () {
  'use strict';

  var KEY_BACK = 461, KEY_ENTER = 13, KEY_ESC = 27;
  var POSITIONS = ['top-right', 'top-left', 'bottom-right', 'bottom-left'];
  var RETRY_DELAY = 3000;

  var webos = window.webOSSystem || window.PalmSystem || null;
  var appInfo = window.APP_INFO || {};

  var pip = document.getElementById('pip');
  var label = document.getElementById('label');
  var errorBox = document.getElementById('error');
  var spinner = document.getElementById('spinner');
  var video = document.getElementById('video');
  var toast = document.getElementById('toast');
  var stats = document.getElementById('stats');

  var ha = null;
  var haKey = '';          // url|token the current client was made for
  var closeTimer = null;
  var retryTimer = null;
  var toastTimer = null;
  var showId = 0;          // bumped per show()/closePip() so stale retries stop
  var returnToSettings = false;

  var player = new Player(video, document.getElementById('frame'), function (state, info) {
    spinner.classList.toggle('hidden', state !== 'loading');
    if (state === 'playing') {
      var text = timingText(info);
      if (window.console) console.info('[pip] ' + text);
      stats.textContent = text;
    }
    // Size the box to the feed (e.g. 4:3 doorbells) without CSS aspect-ratio,
    // which is unavailable in the Chromium 87 engine used by webOS 22.
    if (state === 'playing' && info.width && info.height && !pip.classList.contains('fill')) {
      pip.style.height = Math.round(pip.getBoundingClientRect().width * info.height / info.width) + 'px';
    }
  });

  // ---------- launch params ----------

  function parseParams(raw) {
    if (!raw) return {};
    if (typeof raw === 'object') return raw;
    try { return JSON.parse(raw); } catch (e) { return {}; }
  }

  function initialParams() {
    if (webos) return parseParams(webos.launchParams);
    // Desktop browser testing: index.html?camera=camera.front_door&mode=hls
    var out = {};
    location.search.replace(/^\?/, '').split('&').forEach(function (kv) {
      if (!kv) return;
      var i = kv.indexOf('=');
      out[decodeURIComponent(i < 0 ? kv : kv.slice(0, i))] = i < 0 ? '' : decodeURIComponent(kv.slice(i + 1));
    });
    return out;
  }

  /** Launch params override the saved settings. */
  function resolve(params, settings) {
    function pick(key) {
      return params[key] !== undefined && params[key] !== '' ? params[key] : settings[key];
    }
    var url = params.url || '';
    var position = pick('position');
    return {
      camera: url ? '' : (pick('camera') || ''),
      url: url,
      title: params.title || '',
      mode: pick('mode') || 'mjpeg',
      position: POSITIONS.indexOf(position) >= 0 ? position : 'top-right',
      size: clamp(Number(pick('size')), 10, 100) / 100,
      timeout: Math.max(0, Number(pick('timeout')) || 0),
      refresh: Number(params.refresh) || 500,
      muted: String(params.muted === undefined ? true : params.muted) !== 'false',
      debug: String(params.debug) === 'true',
      t0: now()   // timings are measured from here
    };
  }

  function route(params) {
    if (params.connect && params.connect.url && params.connect.token) {
      Store.save({ url: String(params.connect.url).replace(/\/+$/, ''), token: params.connect.token });
      startPullMode();
    }
    if (params.close) {
      closePip();
    } else if (params.camera || params.url) {
      Settings.close();
      returnToSettings = false;
      show(params, Store.get());
    } else if (params.standby) {
      // Started in the background (e.g. the TV just turned on): stay out of
      // sight, but leave an open setup screen or PIP alone.
      if (!Settings.isOpen() && pip.classList.contains('hidden')) AppWindow.passive();
    } else if (params.connect) {
      if (Settings.isOpen()) {
        openSettings(); // reload the form with the pushed connection
        showToast('Connection received from Home Assistant');
      } else {
        notice('Connected to Home Assistant ✓', 6);
      }
    } else {
      openSettings();
    }
  }

  // ---------- Home Assistant connection ----------

  function connectHA(conn) {
    var key = conn.url + '|' + conn.token;
    if (ha && ha.connected && haKey === key) return Promise.resolve(ha);
    if (!conn.url || !conn.token) {
      var err = new Error('Not set up yet: open HA PIP from the TV\'s app list, or add the access token in the Home Assistant integration.');
      err.fatal = true;
      return Promise.reject(err);
    }
    if (ha) ha.close();
    ha = new HAClient(conn.url, conn.token);
    haKey = key;
    return ha.connect().then(function () { return ha; });
  }

  // ---------- PIP ----------

  function preparePip(opts) {
    clearTimeout(closeTimer);
    clearTimeout(retryTimer);
    hideError();
    pip.classList.remove('hidden', 'closing');
    POSITIONS.forEach(function (p) { pip.classList.toggle(p, p === opts.position); });
    // If webOS sized the overlay window itself, fill it. Otherwise give the box
    // explicit dimensions so older webOS engines cannot collapse it to a bar.
    var fill = !!webos && window.innerWidth < 1200;
    pip.classList.toggle('fill', fill);
    pip.style.width = fill ? '' : Math.round(window.innerWidth * opts.size) + 'px';
    pip.style.height = fill ? '' : Math.round(window.innerWidth * opts.size * 9 / 16) + 'px';
    if (opts.timeout > 0) closeTimer = setTimeout(closePip, opts.timeout * 1000);
  }

  function show(params, settings) {
    var opts = resolve(params, settings);
    var id = ++showId;
    // A preview from the setup screen keeps the remote, so OK/Back close it.
    if (!returnToSettings) AppWindow.passive();
    player.stop();
    preparePip(opts);
    video.muted = opts.muted;
    label.textContent = opts.title;
    stats.textContent = '';
    stats.classList.toggle('hidden', !opts.debug);

    if (!opts.camera && !opts.url) {
      showError('No camera chosen. Pick a default camera in setup, or choose one in Home Assistant.');
      return;
    }
    attempt(id, opts, { url: settings.url, token: settings.token });
  }

  /** HA or the camera can take a while to respond, so keep retrying while the PIP is open. */
  function attempt(id, opts, conn) {
    connectHA(conn).then(function (client) {
      if (id !== showId) return;
      if (opts.ha === undefined) opts.ha = Math.round(now() - opts.t0);
      if (!label.textContent && opts.camera) {
        client.friendlyName(opts.camera).then(function (n) {
          if (id === showId && !label.textContent) label.textContent = n;
        }, function () {});
      }
      return player.play(client, opts).then(hideError);
    }).catch(function (err) {
      if (id !== showId) return;
      showError((err.message || String(err)) + (err.fatal ? '' : ' (retrying…)'));
      if (!err.fatal) retryTimer = setTimeout(function () { attempt(id, opts, conn); }, RETRY_DELAY);
    });
  }

  /** A text-only PIP, e.g. after Home Assistant pushed the connection settings. */
  function notice(text, seconds) {
    showId++;
    AppWindow.passive();
    player.stop();
    var s = Store.get();
    preparePip(resolve({ timeout: seconds }, s));
    label.textContent = '';
    stats.classList.add('hidden');
    spinner.classList.add('hidden');
    errorBox.textContent = text;
    errorBox.classList.add('info');
    errorBox.classList.remove('hidden');
  }

  function closePip() {
    showId++;
    clearTimeout(closeTimer);
    clearTimeout(retryTimer);
    pip.classList.add('closing');
    setTimeout(function () {
      player.stop();
      pip.classList.add('hidden');
      if (returnToSettings) {
        returnToSettings = false;
        Settings.resume();
      } else {
        AppWindow.passive(); // stay running, out of sight
      }
    }, 300);
  }

  function showError(msg) {
    spinner.classList.add('hidden');
    errorBox.classList.remove('info');
    errorBox.textContent = msg;
    errorBox.classList.remove('hidden');
  }

  function hideError() {
    errorBox.classList.add('hidden');
  }

  // ---------- setup screen ----------

  function openSettings() {
    showId++;
    clearTimeout(closeTimer);
    clearTimeout(retryTimer);
    player.stop();
    pip.classList.add('hidden');
    AppWindow.interactive();
    Settings.open({
      version: (appInfo.title || 'HA PIP') + ' ' + (appInfo.version || ''),
      toast: showToast,
      onExit: exitSetup,
      onPreview: function (draft) {
        Settings.hide();
        returnToSettings = true;
        // Preview uses the unsaved draft, connection included.
        show({ camera: draft.camera, timeout: draft.timeout || 15, title: 'Preview: OK or Back to return' }, draft);
      }
    });
  }

  function showToast(text) {
    clearTimeout(toastTimer);
    toast.textContent = text;
    toast.classList.remove('hidden');
    toastTimer = setTimeout(function () { toast.classList.add('hidden'); }, 2500);
  }

  /** Leave the setup screen but keep running in the background. */
  function exitSetup() {
    Settings.close();
    AppWindow.passive();
    if (webos && typeof webos.hide === 'function') webos.hide();
    else if (webos && typeof webos.close === 'function') webos.close();
    else window.close();
  }

  /** "webrtc: ha 0.0 s · snapshot 0.3 s · … · live 2.3 s" for the debug line and the console. */
  function timingText(info) {
    var t = info.timings || {};
    var parts = [];
    Object.keys(t).sort(function (a, b) { return t[a] - t[b]; }).forEach(function (k) {
      parts.push(k + ' ' + (t[k] / 1000).toFixed(1) + ' s');
    });
    return info.mode + ': ' + parts.join(' · ') + (info.fallback ? ' (' + info.fallback + ')' : '');
  }

  function now() {
    return window.performance && performance.now ? performance.now() : Date.now();
  }

  function clamp(n, lo, hi) {
    return isNaN(n) ? 30 : Math.min(hi, Math.max(lo, n));
  }

  // ---------- pull mode: HA → helper entity → TV ----------
  //
  // For TVs Home Assistant can't reach (e.g. on another router/ISP), so HA can't
  // launch this app. Instead the app keeps a WebSocket open to HA and watches one
  // helper entity (config `watch`, e.g. input_text.lg_tv_pip). An automation sets
  // it to a command such as
  //   PIP {"camera":"camera.front_cam","title":"Main door","timeout":30,"t":1734…}
  // ("PIP " stops HA's template engine turning the JSON into a dict; "t" makes
  // every command a new state). The app then relaunches itself with those params,
  // which makes webOS raise its passive floating window over the app in front,
  // exactly as an external launch from HA would. Needs only a non-admin token:
  // subscribe_entities is allowed for any user who can read the entity.

  var WATCH = (window.HA_CONFIG && window.HA_CONFIG.watch) || '';
  var PING_MS = 30000;        // also keeps Cloudflare from idling the socket out
  var PONG_TIMEOUT = 10000;
  var MAX_BACKOFF = 60000;
  var PARAM_KEYS = ['camera', 'url', 'title', 'mode', 'position', 'size', 'timeout',
                    'muted', 'refresh', 'debug', 'close'];
  var watching = false;
  var watchBackoff = 2000;
  var lastCommand = null;
  var pingTimer = null;
  var bridges = [];

  function log(text) { if (window.console) console.info('[pip] ' + text); }

  function startWatch() {
    if (!WATCH || watching) return;
    var conn = Store.get();
    if (!conn.url || !conn.token) return;
    watching = true;
    connectHA(conn).then(function (client) {
      client.onDisconnect = watchLost;
      return client.subscribe({ type: 'subscribe_entities', entity_ids: [WATCH] }, onWatchEvent)
        .then(function () {
          watchBackoff = 2000;
          clearInterval(pingTimer);
          pingTimer = setInterval(function () { ping(client); }, PING_MS);
          log('watching ' + WATCH);
        });
    }).catch(function (e) {
      log('watch failed: ' + (e.message || e));
      if (e.fatal) { watching = false; return; } // bad token: don't hammer HA
      watchLost();
    });
  }

  function watchLost() {
    clearInterval(pingTimer);
    pingTimer = null;
    if (!watching) return;
    watching = false;
    var wait = watchBackoff;
    watchBackoff = Math.min(MAX_BACKOFF, watchBackoff * 2);
    log('watch connection lost, retrying in ' + wait / 1000 + ' s');
    setTimeout(startWatch, wait);
  }

  function ping(client) {
    var answered = false;
    client.send({ type: 'ping' }).then(function () { answered = true; }, function () {});
    setTimeout(function () { if (!answered && client.connected) client.close(); }, PONG_TIMEOUT);
  }

  function onWatchEvent(ev) {
    // "a" = full state, sent on (re)subscribe: remember it, but it isn't a new
    // command, so a TV that turns on later doesn't replay an old popup.
    var added = ev.a && ev.a[WATCH];
    if (added) { lastCommand = added.s; return; }
    var changed = ev.c && ev.c[WATCH] && ev.c[WATCH]['+'];
    if (!changed || changed.s === undefined || changed.s === lastCommand) return;
    lastCommand = changed.s;
    runCommand(String(changed.s));
  }

  function runCommand(text) {
    var cmd;
    try { cmd = JSON.parse(text.replace(/^\s*PIP\s+/i, '')); } catch (e) { cmd = null; }
    if (!cmd || typeof cmd !== 'object') { log('ignored command: ' + text.slice(0, 60)); return; }
    var params = {};
    PARAM_KEYS.forEach(function (k) { if (cmd[k] !== undefined) params[k] = cmd[k]; });
    if (!params.close && !params.camera && !params.url) return;
    log('command: ' + JSON.stringify(params));
    relaunchSelf(params);
  }

  function relaunchSelf(params) {
    if (typeof PalmServiceBridge === 'undefined') { route(params); return; } // desktop testing
    var bridge = new PalmServiceBridge();
    bridge.onservicecallback = function (resp) {
      var r = parseParams(resp);
      if (r && r.returnValue === false) {
        log('self-launch failed (' + (r.errorText || r.errorCode) + '), showing directly');
        route(params);
      }
      var i = bridges.indexOf(bridge);
      if (i >= 0) bridges.splice(i, 1);
    };
    bridges.push(bridge); // keep a reference until webOS answers
    bridge.call('luna://com.webos.applicationManager/launch',
      JSON.stringify({ id: appInfo.id, params: params }));
  }

  // On the TV, pull mode runs in the bundled JS service: webOS freezes this app
  // in the background, but not the service's own Node process. Calling start
  // also (re)starts the service if webOS stopped it, so it's sent on every
  // launch. The in-app watcher above is only the fallback where there is no
  // service (desktop browser, mock HA).
  function startPullMode() {
    if (!WATCH) return;
    var conn = Store.get();
    if (!conn.url || !conn.token) return;
    if (typeof PalmServiceBridge === 'undefined') { startWatch(); return; }
    var bridge = new PalmServiceBridge();
    bridges.push(bridge);
    bridge.onservicecallback = function (resp) {
      var r = parseParams(resp);
      var i = bridges.indexOf(bridge);
      if (i >= 0) bridges.splice(i, 1);
      if (r && r.returnValue) {
        log('pull mode: service ' + (r.state || 'started'));
      } else {
        log('service unavailable (' + ((r && (r.errorText || r.errorCode)) || 'no reply') + '), watching in-app');
        startWatch();
      }
    };
    bridge.call('luna://' + appInfo.id + '.service/start',
      JSON.stringify({ url: conn.url, token: conn.token, watch: WATCH }));
  }

  // ---------- events ----------

  document.addEventListener('webOSRelaunch', function (e) {
    route(parseParams(e.detail || (webos && webos.launchParams)));
    startPullMode();
  });

  // Keys only arrive while the window takes the remote: in setup they drive
  // the form; over a preview, Back or OK dismisses it. A passive PIP over
  // another app gets no keys, so it closes on its timeout or from HA.
  document.addEventListener('keydown', function (e) {
    if (Settings.isOpen()) {
      if (Settings.handleKey(e)) e.preventDefault();
    } else if (e.keyCode === KEY_BACK || e.keyCode === KEY_ESC || e.keyCode === KEY_ENTER) {
      e.preventDefault();
      closePip();
    }
  });

  document.addEventListener('visibilitychange', function () {
    if (document.hidden) player.stop();
  });

  route(initialParams());
  startPullMode();
})();
