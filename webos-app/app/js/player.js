/*
 * Renders one feed into the PIP box.
 *
 * Modes:
 *   mjpeg    - HA camera_proxy_stream in an <img>. Default: drawn on the graphics
 *              plane, so it doesn't compete with live TV for the hardware video decoder.
 *   snapshot - polls HA camera_proxy stills. Slowest, but works with every camera.
 *   hls      - HA camera/stream (LL-HLS) in a <video>, via hls.js or native playback.
 *   webrtc   - HA camera/webrtc/offer (HA 2024.11+, go2rtc) in a <video>.
 *   live     - snapshots straight away, WebRTC underneath them; the video replaces
 *              the snapshots from its first frame. If WebRTC fails or shows nothing
 *              for LIVE_TIMEOUT, MJPEG takes over, and if that fails, the snapshots go on.
 *   url      - any URL: .m3u8 -> hls, mjpeg-looking -> <img>, otherwise <video>.
 *              HA paths ("/media/local/x.mp4") are signed automatically.
 *
 * <video> modes need a second hardware decoder while the TV is playing something
 * else; whether webOS allows that in an overlay window depends on the model.
 *
 * Every play() records timings in ms since source.t0 (or since play() was called)
 * in player.marks: ha (connected to HA), picture (first picture of any kind),
 * snapshot, config, offer, answer, ice, live (first WebRTC frame), fallback, mjpeg.
 */
(function (global) {
  'use strict';

  var FIRST_FRAME_TIMEOUT = 15000;
  var LIVE_TIMEOUT = 15000;   // live mode: WebRTC's time to a first frame before MJPEG takes over
  var MJPEG_TIMEOUT = 10000;  // live mode: MJPEG's time to a first frame before snapshots return

  function Player(videoEl, imgEl, onState) {
    this.video = videoEl;
    this.img = imgEl;
    this.onState = onState || function () {};
    this.gen = 0;          // bumped on every stop(); stale async work checks it
    this.cleanup = [];
    this.t0 = now();
    this.marks = {};
    this.showing = '';     // what is on screen: mjpeg, snapshot, hls, webrtc, url
    this.fallbackReason = '';
  }

  Player.prototype.stop = function () {
    this.gen++;
    runAll(this.cleanup);
    this.resetVideo();
    this.img.removeAttribute('src');
    this.img.classList.add('hidden');
    this.showing = '';
  };

  Player.prototype.resetVideo = function () {
    var v = this.video;
    v.pause();
    v.removeAttribute('src');
    v.srcObject = null;
    v.load();
    v.classList.add('hidden');
  };

  Player.prototype.mark = function (name) {
    if (this.marks[name] === undefined) this.marks[name] = Math.round(now() - this.t0);
  };

  /** Tells the app what is on screen now, e.g. so it can fit the box to the picture. */
  Player.prototype.report = function () {
    var usingImg = !this.img.classList.contains('hidden');
    this.onState('playing', {
      mode: this.showing,
      width: usingImg ? this.img.naturalWidth : this.video.videoWidth,
      height: usingImg ? this.img.naturalHeight : this.video.videoHeight,
      timings: this.marks,
      fallback: this.fallbackReason
    });
  };

  /** source: {camera, url, mode, refresh, t0, ha}. Resolves once the first picture is on screen. */
  Player.prototype.play = function (ha, source) {
    var self = this;
    self.stop();
    var gen = self.gen;
    var alive = function () { return gen === self.gen; };
    var mode = source.mode || 'mjpeg';
    self.t0 = source.t0 || now();
    self.marks = source.ha !== undefined ? { ha: source.ha } : {};
    self.fallbackReason = '';
    self.onState('loading');

    var started;
    if (source.url) {
      started = self.playUrl(ha, source.url, alive);
    } else if (mode === 'snapshot') {
      started = self.playSnapshots(ha, source.camera, source.refresh, alive);
    } else if (mode === 'hls') {
      started = ha.hlsUrl(source.camera).then(function (u) { return self.playHls(u, alive); });
    } else if (mode === 'webrtc') {
      started = self.playWebRtc(ha, source.camera, alive, self.cleanup);
    } else if (mode === 'live') {
      started = self.playLive(ha, source, alive);
    } else {
      mode = 'mjpeg';
      started = ha.mjpegUrl(source.camera).then(function (u) { return self.playImage(u, alive); });
    }
    if (mode !== 'live') self.showing = source.url ? 'url' : mode;

    return withTimeout(started, FIRST_FRAME_TIMEOUT, 'No picture from ' + (source.camera || source.url) + ' (' + mode + ')')
      .then(function () {
        if (!alive()) return;
        self.mark('picture');
        self.report();
      }, function (err) {
        if (alive()) {
          self.stop();
          self.onState('error', err.message || String(err));
        }
        throw err;
      });
  };

  Player.prototype.playUrl = function (ha, url, alive) {
    var self = this;
    var resolved = url.charAt(0) === '/' ? ha.signPath(url, 24 * 3600) : Promise.resolve(url);
    return resolved.then(function (u) {
      if (/\.m3u8(\?|$)/i.test(u)) return self.playHls(u, alive);
      if (/mjpe?g|camera_proxy_stream|action=stream|\.cgi/i.test(u)) return self.playImage(u, alive);
      if (/\.(jpe?g|png|gif|webp)(\?|$)/i.test(u)) return self.playImage(u, alive);
      return self.playVideo(u, alive);
    });
  };

  // ---------- live: snapshots first, then WebRTC ----------

  Player.prototype.playLive = function (ha, source, alive) {
    var self = this;
    var entityId = source.camera;

    var snapshotRun = 0;   // bumped to stop the snapshot loop that is running
    function stopSnapshots() { snapshotRun++; }
    function startSnapshots() {
      var run = ++snapshotRun;
      var on = function () { return run === snapshotRun && alive(); };
      return self.playSnapshots(ha, entityId, source.refresh, on).then(function () {
        if (!on()) return;
        self.mark('snapshot');
        self.showing = 'snapshot';
      });
    }

    var rtcOn = true;
    var rtcCleanup = [];
    var rtcAlive = function () { return rtcOn && alive(); };
    function closeRtc() {
      rtcOn = false;
      runAll(rtcCleanup);
    }
    self.cleanup.push(closeRtc);

    var snapshots = startSnapshots();

    var rtc = withTimeout(self.playWebRtc(ha, entityId, rtcAlive, rtcCleanup), LIVE_TIMEOUT,
      'WebRTC showed nothing for ' + LIVE_TIMEOUT / 1000 + ' s')
      .then(function () { return firstFrame(self.video); })
      .then(function () {
        if (!alive()) return;
        // The video is already playing under the snapshot; uncover it.
        stopSnapshots();
        self.img.classList.add('hidden');
        self.img.removeAttribute('src');
        self.showing = 'webrtc';
        self.report();
      }, function (err) {
        if (!alive()) throw err;
        closeRtc();
        self.resetVideo();
        self.mark('fallback');
        self.fallbackReason = err.message || String(err);
        if (global.console) console.warn('[pip] live: ' + self.fallbackReason + '; using MJPEG');
        return ha.mjpegUrl(entityId).then(function (url) {
          if (!alive()) throw new Error('cancelled');
          stopSnapshots();
          return withTimeout(self.playImage(url, alive), MJPEG_TIMEOUT, 'MJPEG showed nothing');
        }).then(function () {
          if (!alive()) return;
          self.mark('mjpeg');
          self.showing = 'mjpeg';
          self.report();
        }, function (e) {
          if (!alive()) throw e;
          self.fallbackReason += '; ' + (e.message || String(e));
          if (global.console) console.warn('[pip] live: ' + (e.message || e) + '; back to snapshots');
          return startSnapshots().then(function () { if (alive()) self.report(); });
        });
      });

    return firstOf([snapshots, rtc]);
  };

  // ---------- <img> based ----------

  Player.prototype.playImage = function (url, alive) {
    var self = this;
    return new Promise(function (resolve, reject) {
      if (!alive()) return;
      var img = self.img;
      img.onerror = function () { reject(new Error('Image stream failed to load')); };
      img.src = url;
      img.classList.remove('hidden');
      // Multipart MJPEG doesn't reliably fire "load"; watch for the first decoded frame instead.
      var timer = setInterval(function () {
        if (!alive()) { clearInterval(timer); return; }
        if (img.naturalWidth > 0) { clearInterval(timer); resolve(); }
      }, 100);
      self.cleanup.push(function () { clearInterval(timer); img.onerror = null; });
    });
  };

  Player.prototype.playSnapshots = function (ha, entityId, refreshMs, alive) {
    var self = this;
    var interval = Math.max(200, refreshMs || 500);
    return new Promise(function (resolve, reject) {
      var failures = 0;
      var timer = null;
      self.cleanup.push(function () { clearTimeout(timer); });

      function next() {
        if (!alive()) return;
        // Every frame gets a fresh signature: HA signs the query string too,
        // so a cache-busting parameter would invalidate a reused one.
        ha.snapshotUrl(entityId).then(function (url) {
          if (!alive()) return;
          var pre = new Image();
          pre.onload = function () {
            if (!alive()) return;
            failures = 0;
            self.img.src = url;
            self.img.classList.remove('hidden');
            resolve();
            timer = setTimeout(next, interval);
          };
          pre.onerror = fail;
          pre.src = url;
        }, fail);
      }
      function fail() {
        if (!alive()) return;
        if (++failures >= 5) reject(new Error('Snapshots from ' + entityId + ' keep failing'));
        else timer = setTimeout(next, interval * 2);
      }
      next();
    });
  };

  // ---------- <video> based ----------

  /** Shows the <video> and resolves on its "playing" event. */
  Player.prototype.showVideo = function (cleanup) {
    var v = this.video;
    v.classList.remove('hidden');
    return new Promise(function (resolve, reject) {
      function onPlaying() { resolve(); }
      function onError() { reject(new Error('Video error ' + (v.error ? v.error.code : ''))); }
      v.addEventListener('playing', onPlaying);
      v.addEventListener('error', onError);
      cleanup.push(function () {
        v.removeEventListener('playing', onPlaying);
        v.removeEventListener('error', onError);
      });
      playWithAutoplayFallback(v).catch(reject);
    });
  };

  Player.prototype.playVideo = function (url, alive) {
    if (!alive()) return Promise.reject(new Error('cancelled'));
    this.video.loop = true;
    this.video.src = url;
    return this.showVideo(this.cleanup);
  };

  Player.prototype.playHls = function (url, alive) {
    var self = this;
    if (!alive()) return Promise.reject(new Error('cancelled'));
    var v = self.video;
    v.loop = false;
    if (global.Hls && global.Hls.isSupported()) {
      var hls = new global.Hls({
        lowLatencyMode: true,
        backBufferLength: 10,
        liveSyncDurationCount: 2,
        maxLiveSyncPlaybackRate: 1.5,
        manifestLoadingTimeOut: 15000,
        levelLoadingTimeOut: 15000,
        fragLoadingTimeOut: 15000
      });
      self.cleanup.push(function () { hls.destroy(); });
      var fatal = new Promise(function (_, reject) {
        hls.on(global.Hls.Events.ERROR, function (_e, data) {
          if (data.fatal) reject(new Error('HLS ' + data.type + ': ' + data.details));
        });
      });
      hls.loadSource(url);
      hls.attachMedia(v);
      return Promise.race([self.showVideo(self.cleanup), fatal]);
    }
    v.src = url; // webOS media pipeline plays HLS natively
    return self.showVideo(self.cleanup);
  };

  /**
   * Trickle ICE both ways: our candidates go to HA as they are gathered, so the
   * offer never waits for gathering (or for unreachable STUN/TURN servers).
   * cleanup: the list that gets this connection's teardown.
   */
  Player.prototype.playWebRtc = function (ha, entityId, alive, cleanup) {
    var self = this;
    if (!global.RTCPeerConnection) return Promise.reject(new Error('WebRTC is not supported on this TV'));

    return ha.webrtcClientConfig(entityId).then(function (clientConfig) {
      if (!alive()) throw new Error('cancelled');
      self.mark('config');
      var pc = new RTCPeerConnection(peerConfig(clientConfig.configuration));
      var sessionId = null;
      var outgoing = [];   // our candidates, held until HA names the session
      var incoming = [];   // HA's candidates, held until its answer is applied
      var answered = false;
      var unsubscribe = null;
      cleanup.push(function () {
        if (unsubscribe) unsubscribe();
        pc.close();
      });

      // Google Nest SDM requires the offer's m-lines to be audio, video, application
      // in exactly that order (it 400s otherwise). Its client config asks for the
      // data channel; other providers don't, so only create one when asked.
      pc.addTransceiver('audio', { direction: 'recvonly' });
      pc.addTransceiver('video', { direction: 'recvonly' });
      if (clientConfig.dataChannel) pc.createDataChannel(clientConfig.dataChannel);

      var v = self.video;
      var stream = new MediaStream();
      pc.ontrack = function (e) {
        // A muted PIP leaves the audio track out, so the TV sets up no audio output for it.
        if (e.track.kind === 'audio' && v.muted) return;
        stream.addTrack(e.track);
        if (v.srcObject !== stream) v.srcObject = stream;
        // play() was called before the element had a stream; older engines may not resume it.
        playWithAutoplayFallback(v).catch(function () {});
      };

      function sendCandidate(c) {
        ha.send({
          type: 'camera/webrtc/candidate',
          entity_id: entityId,
          session_id: sessionId,
          candidate: { candidate: c.candidate, sdpMid: c.sdpMid, sdpMLineIndex: c.sdpMLineIndex }
        }).catch(function () {});
      }
      pc.onicecandidate = function (e) {
        if (!e.candidate) return;
        if (sessionId) sendCandidate(e.candidate);
        else outgoing.push(e.candidate);
      };
      // Older engines reject candidates that arrive before the answer is applied,
      // which leaves ICE to find a path on its own.
      function addRemote(c) {
        pc.addIceCandidate(c).catch(function () {});
      }

      var failed = new Promise(function (_, reject) {
        pc.oniceconnectionstatechange = function () {
          var s = pc.iceConnectionState;
          if (s === 'connected' || s === 'completed') self.mark('ice');
          else if (s === 'failed') reject(new Error('WebRTC connection failed'));
        };
        pc.onconnectionstatechange = function () {
          if (pc.connectionState === 'failed') reject(new Error('WebRTC connection failed'));
        };

        pc.createOffer().then(function (offer) {
          return pc.setLocalDescription(offer).then(function () {
            if (!alive()) throw new Error('cancelled');
            self.mark('offer');
            return ha.subscribe({ type: 'camera/webrtc/offer', entity_id: entityId, offer: offer.sdp }, function (ev) {
              if (ev.type === 'session') {
                sessionId = ev.session_id;
                outgoing.forEach(sendCandidate);
                outgoing = [];
              } else if (ev.type === 'answer') {
                pc.setRemoteDescription({ type: 'answer', sdp: ev.answer }).then(function () {
                  self.mark('answer');
                  answered = true;
                  incoming.forEach(addRemote);
                  incoming = [];
                }, reject);
              } else if (ev.type === 'candidate') {
                var c = typeof ev.candidate === 'string' ? { candidate: ev.candidate, sdpMLineIndex: 0 } : ev.candidate;
                if (answered) addRemote(c);
                else incoming.push(c);
              } else if (ev.type === 'error') {
                reject(new Error('WebRTC: ' + (ev.message || ev.code)));
              }
            });
          });
        }).then(function (unsub) {
          if (!alive()) unsub();
          else unsubscribe = unsub;
        }).catch(reject);
      });

      var playing = self.showVideo(cleanup).then(function () { self.mark('live'); });
      return Promise.race([playing, failed]);
    });
  };

  // ---------- helpers ----------

  function now() {
    return global.performance && performance.now ? performance.now() : Date.now();
  }

  /**
   * HA's configuration, bundled from the start: with the default "balanced"
   * policy the TV gathers STUN/TURN candidates (TLS ones included) for audio and
   * video separately, and throws one set away once the answer bundles them.
   */
  function peerConfig(configuration) {
    var out = { bundlePolicy: 'max-bundle' };
    Object.keys(configuration || {}).forEach(function (k) { out[k] = configuration[k]; });
    return out;
  }

  function runAll(fns) {
    fns.splice(0).forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
  }

  function playWithAutoplayFallback(v) {
    var p = v.play();
    if (!p || !p.catch) return Promise.resolve();
    return p.catch(function (e) {
      if (e && e.name === 'NotAllowedError' && !v.muted) {
        v.muted = true;
        return v.play();
      }
      if (e && e.name === 'AbortError') return; // superseded by a newer load
      throw e;
    });
  }

  /** "playing" can come just before the frame is drawn; wait for it where the engine says. */
  function firstFrame(v) {
    return new Promise(function (resolve) {
      if (typeof v.requestVideoFrameCallback !== 'function') { resolve(); return; }
      v.requestVideoFrameCallback(function () { resolve(); });
      setTimeout(resolve, 500); // hardware-composited video may never call back
    });
  }

  /** Resolves with the first promise that resolves; rejects with the last error once all have failed. */
  function firstOf(promises) {
    return new Promise(function (resolve, reject) {
      var left = promises.length;
      promises.forEach(function (p) {
        p.then(resolve, function (e) { if (--left === 0) reject(e); });
      });
    });
  }

  function withTimeout(promise, ms, message) {
    return new Promise(function (resolve, reject) {
      var t = setTimeout(function () { reject(new Error(message)); }, ms);
      promise.then(function (v) { clearTimeout(t); resolve(v); }, function (e) { clearTimeout(t); reject(e); });
    });
  }

  global.Player = Player;
})(window);
