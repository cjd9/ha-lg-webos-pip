// Fake Home Assistant for testing the app in a desktop browser.
//   npm run mock   ->  open http://localhost:8124/tv.html
// Implements just the WebSocket commands the app uses, plus camera_proxy,
// camera_proxy_stream (MJPEG) and HLS fed by an ffmpeg test pattern.
// WebRTC offers are answered by the mock TV page itself with a canvas stream;
// tv.html?rtc=slow (answer after 6 s), rtc=dark (no video) or rtc=fail (error)
// exercise the live mode's fallbacks.
import { spawn } from 'node:child_process';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const appDir = join(root, '.mock/app');
const media = join(root, '.mock/media');
const PORT = 8124;
const CAMERAS = { 'camera.front_door': 'Front Door', 'camera.garden': 'Garden' };
const helpers = { 'input_text.lg_tv_pip': '' };   // pull mode (see /mock/set)
const entityWatchers = new Set();                  // {ws, id, ids} per subscribe_entities

rmSync(media, { recursive: true, force: true });
mkdirSync(media, { recursive: true });

const ffmpeg = spawn('ffmpeg', [
  '-loglevel', 'error', '-re',
  '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25',
  '-vf', "drawtext=text='%{localtime\\:%T}':fontsize=72:fontcolor=white:box=1:boxcolor=black@0.6:x=40:y=40",
  '-map', '0', '-c:v', 'libx264', '-preset', 'veryfast', '-tune', 'zerolatency', '-g', '25',
  '-f', 'hls', '-hls_time', '1', '-hls_list_size', '6', '-hls_flags', 'delete_segments',
  join(media, 'master_playlist.m3u8'),
  '-map', '0', '-r', '5', '-q:v', '5', '-f', 'image2', '-update', '1', join(media, 'frame.jpg')
], { stdio: ['ignore', 'inherit', 'inherit'] });
process.on('exit', () => ffmpeg.kill());
process.on('SIGINT', () => process.exit());

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.m3u8': 'application/vnd.apple.mpegurl', '.ts': 'video/mp2t' };

function sendFile(res, file) {
  if (!existsSync(file)) { res.writeHead(404).end(); return; }
  res.writeHead(200, { 'Content-Type': TYPES[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*' });
  createReadStream(file).pipe(res);
}

function signed(url) {
  return url.searchParams.get('authSig') === 'mock';
}

const TV_PAGE = `<!doctype html><title>Mock TV</title>
<style>html,body{margin:0;height:100%;background:#000;overflow:hidden}
#tv{position:absolute;width:1920px;height:1080px;transform-origin:0 0;
background:linear-gradient(135deg,#2a5d8f,#6b3fa0 50%,#c0603a);}
#tv h1{position:absolute;left:80px;bottom:80px;margin:0;font:600 64px sans-serif;color:#fff;opacity:.8}
iframe{position:absolute;inset:0;width:1920px;height:1080px;border:0;background:transparent}</style>
<div id="tv"><h1>Live TV (mock)</h1><iframe id="app" allowtransparency="true"></iframe></div>
<script>
  const tv=document.getElementById('tv');
  const fit=()=>tv.style.transform='scale('+Math.min(innerWidth/1920,innerHeight/1080)+')';
  addEventListener('resize',fit);fit();
  document.getElementById('app').src='/app/index.html'+location.search;

  // Camera side of WebRTC: a canvas with a running clock, sent to the app.
  const rtc=new URLSearchParams(location.search).get('rtc')||'';
  const canvas=Object.assign(document.createElement('canvas'),{width:1280,height:720});
  const g=canvas.getContext('2d');
  setInterval(()=>{const d=new Date();g.fillStyle='#14532d';g.fillRect(0,0,1280,720);
    g.fillStyle='#fff';g.font='bold 120px sans-serif';g.fillText('WebRTC',80,260);
    g.font='96px monospace';g.fillText(d.toTimeString().slice(0,8)+'.'+Math.floor(d.getMilliseconds()/100),80,420);},40);
  const cam=canvas.captureStream(25);
  const peers={};
  const sock=new WebSocket('ws://'+location.host+'/mock-rtc');
  const tell=(m)=>sock.send(JSON.stringify(m));
  sock.onmessage=async(e)=>{
    const m=JSON.parse(e.data);
    if(m.type==='candidate'){peers[m.session]?.addIceCandidate(m.candidate).catch(()=>{});return;}
    if(m.type!=='offer')return;
    if(rtc==='fail')return tell({type:'error',session:m.session,message:'mock WebRTC failure (rtc=fail)'});
    if(rtc==='slow')await new Promise((r)=>setTimeout(r,6000));
    const pc=peers[m.session]=new RTCPeerConnection();
    pc.onicecandidate=(ev)=>ev.candidate&&tell({type:'candidate',session:m.session,candidate:ev.candidate.candidate,sdpMLineIndex:ev.candidate.sdpMLineIndex});
    await pc.setRemoteDescription({type:'offer',sdp:m.sdp});
    if(rtc!=='dark')pc.addTrack(cam.getVideoTracks()[0],cam);
    const answer=await pc.createAnswer();
    await pc.setLocalDescription(answer);
    tell({type:'answer',session:m.session,sdp:answer.sdp});
  };
</script>`;

const server = createServer((req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  const p = url.pathname;

  if (p === '/' || p === '/tv.html') { res.writeHead(200, { 'Content-Type': 'text/html' }).end(TV_PAGE); return; }

  // Pull mode: /mock/set?entity=input_text.lg_tv_pip&value=PIP%20{...} changes a
  // helper's state and pushes it to subscribe_entities watchers, like HA does.
  if (p === '/mock/set') {
    const entity = url.searchParams.get('entity') || 'input_text.lg_tv_pip';
    const value = url.searchParams.get('value') || '';
    helpers[entity] = value;
    let n = 0;
    for (const w of entityWatchers) {
      if (w.ws.readyState !== 1 || (w.ids && !w.ids.includes(entity))) continue;
      w.ws.send(JSON.stringify({ id: w.id, type: 'event', event: { c: { [entity]: { '+': { s: value, lc: Date.now() / 1000 } } } } }));
      n++;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end(`set ${entity}; pushed to ${n} watcher(s)\n`);
    return;
  }
  if (p.startsWith('/app/')) { sendFile(res, join(appDir, normalize(p.slice(5)).replace(/^(\.\.[/\\])+/, ''))); return; }

  const cam = p.match(/^\/api\/camera_proxy(_stream)?\/(camera\.\w+)$/);
  if (cam) {
    if (!signed(url) || !CAMERAS[cam[2]]) { res.writeHead(401).end(); return; }
    if (!cam[1]) { sendFile(res, join(media, 'frame.jpg')); return; }
    res.writeHead(200, { 'Content-Type': 'multipart/x-mixed-replace;boundary=frame', 'Cache-Control': 'no-store' });
    const t = setInterval(() => {
      try {
        const jpg = readFileSync(join(media, 'frame.jpg'));
        res.write(`--frame\r\nContent-Type: image/jpeg\r\nContent-Length: ${jpg.length}\r\n\r\n`);
        res.write(jpg);
        res.write('\r\n');
      } catch { /* frame being rewritten */ }
    }, 200);
    req.on('close', () => clearInterval(t));
    return;
  }

  const hls = p.match(/^\/api\/hls\/mock\/([\w.]+)$/);
  if (hls) { sendFile(res, join(media, hls[1])); return; }

  res.writeHead(404).end();
});

// Both WebSocket endpoints share the HTTP server, so route upgrades by path.
const wss = new WebSocketServer({ noServer: true });
const rtcWss = new WebSocketServer({ noServer: true });
server.on('upgrade', (req, socket, head) => {
  const target = { '/api/websocket': wss, '/mock-rtc': rtcWss }[new URL(req.url, 'http://x').pathname];
  if (!target) { socket.destroy(); return; }
  target.handleUpgrade(req, socket, head, (ws) => target.emit('connection', ws, req));
});

// The mock TV page that answers WebRTC offers (the latest one opened), and
// which HA client and subscription each WebRTC session belongs to.
let rtcPeer = null;
const rtcSessions = new Map();
rtcWss.on('connection', (peer) => {
  rtcPeer = peer;
  peer.on('close', () => { if (rtcPeer === peer) rtcPeer = null; });
  peer.on('message', (raw) => {
    const m = JSON.parse(raw);
    const s = rtcSessions.get(m.session);
    if (!s) return;
    const event = m.type === 'answer' ? { type: 'answer', answer: m.sdp }
      : m.type === 'candidate' ? { type: 'candidate', candidate: { candidate: m.candidate, sdpMLineIndex: m.sdpMLineIndex } }
      : { type: 'error', code: 'mock', message: m.message };
    s.ws.send(JSON.stringify({ id: s.id, type: 'event', event }));
  });
});

wss.on('connection', (ws) => {
  let authed = false;
  const send = (m) => ws.send(JSON.stringify(m));
  const result = (id, r) => send({ id, type: 'result', success: true, result: r });
  const fail = (id, message) => send({ id, type: 'result', success: false, error: { code: 'mock', message } });

  send({ type: 'auth_required', ha_version: 'mock' });
  ws.on('message', (raw) => {
    const m = JSON.parse(raw);
    console.log('ws <-', m.type, m.entity_id || m.path || '');
    if (!authed) {
      if (m.type === 'auth' && m.access_token === 'mock-token') { authed = true; send({ type: 'auth_ok', ha_version: 'mock' }); }
      else { send({ type: 'auth_invalid', message: 'bad token' }); ws.close(); }
      return;
    }
    switch (m.type) {
      case 'get_states':
        return result(m.id, Object.entries(CAMERAS).map(([entity_id, friendly_name]) =>
          ({ entity_id, state: 'idle', attributes: { friendly_name } })));
      case 'auth/current_user':
        return result(m.id, { id: 'mock', name: 'Mock User', is_admin: true });
      case 'auth/sign_path':
        return result(m.id, { path: m.path + (m.path.includes('?') ? '&' : '?') + 'authSig=mock' });
      case 'camera/stream':
        return result(m.id, { url: '/api/hls/mock/master_playlist.m3u8' });
      case 'camera/webrtc/get_client_config':
        return result(m.id, { configuration: {} });
      case 'camera/webrtc/offer': {
        result(m.id, null);
        if (!rtcPeer) {
          return send({ id: m.id, type: 'event', event: { type: 'error', code: 'mock', message: 'open /tv.html: the mock TV page answers WebRTC' } });
        }
        const session = `mock-${m.id}-${Date.now()}`;
        rtcSessions.set(session, { ws, id: m.id });
        send({ id: m.id, type: 'event', event: { type: 'session', session_id: session } });
        rtcPeer.send(JSON.stringify({ type: 'offer', session, sdp: m.offer }));
        return;
      }
      case 'camera/webrtc/candidate':
        rtcPeer?.send(JSON.stringify({ type: 'candidate', session: m.session_id, candidate: m.candidate }));
        return result(m.id, null);
      case 'unsubscribe_events':
        for (const w of entityWatchers) if (w.ws === ws && w.id === m.subscription) entityWatchers.delete(w);
        return result(m.id, null);
      case 'ping':
        return send({ id: m.id, type: 'pong' });
      case 'subscribe_entities': {
        const ids = m.entity_ids || null;
        entityWatchers.add({ ws, id: m.id, ids });
        result(m.id, null);
        const a = {};
        for (const [eid, s] of Object.entries(helpers)) if (!ids || ids.includes(eid)) a[eid] = { s, a: {}, c: '', lc: 0 };
        return send({ id: m.id, type: 'event', event: { a } });
      }
      default:
        return fail(m.id, 'unknown command ' + m.type);
    }
  });
});

server.listen(PORT, () => console.log(`mock HA on http://localhost:${PORT}  ->  open /tv.html (?camera=...&mode=...)`));
