'use strict';
/*
 * Screensaver player for the printed song cards.
 *
 * A card's QR opens this page with ?t=<spotify track id>. The page tells the
 * Spotify app on this phone to play the track via the Web API (Premium only)
 * and shows nothing but an animation, so the title never appears on screen.
 * Auth is Authorization Code + PKCE, so the page needs no server and no secret.
 * ?demo fakes every Spotify call, to preview the screens without an account.
 */

const CLIENT_ID = 'a440486a5dc74de6b20dcce3c2ddf3e1';
const SCOPES = 'user-modify-playback-state user-read-playback-state';
const API = 'https://api.spotify.com/v1';
const REDIRECT = location.origin + location.pathname.replace(/index\.html$/, '');
const DEMO = new URLSearchParams(location.search).has('demo');
const HOLD_MS = 1000;
// New cards carry ?t=<id>; old printed cards link to open.spotify.com/track/<id>, and both scan.
const TRACK_RE = /(?:[?&]t=|track[/:])([A-Za-z0-9]{22})/;
const JSQR_URL = 'https://cdn.jsdelivr.net/npm/jsqr@1.4.0/dist/jsQR.min.js';
const JSQR_SRI = 'sha384-hStSInNIZ8ljtOVrmrgf7zdHMapaLBWoSnPTtF0nzsybp4+LuhDz6sHuEVpWIX8o';

const $ = (sel) => document.querySelector(sel);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const onDevice = () => (device ? '?device_id=' + encodeURIComponent(device.id) : '');

let screen = 'boot';
let track = null;     // current Spotify track id
let device = null;    // {id, name} of the Spotify device that plays
let scanReturn = 'home';

class NeedLogin extends Error {}

// ---------- screens ----------

function show(name) {
  screen = name;
  document.body.dataset.screen = name;
  if (name !== 'scan') stopCamera();
  if (name === 'playing') setStatus('Szól a zene…');
  if (name === 'paused') setStatus('Megállítva');
  if (name === 'home') $('#devname').textContent = localStorage.getItem('device') || 'még nincs kiválasztva';
  updateWakeLock();
}

function setStatus(text) { $('#status').textContent = text; }

function fail(message) {
  $('#errmsg').textContent = message;
  show('error');
}

let toastTimer = 0;
function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('on');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('on'), 2600);
}

// ---------- auth (PKCE) ----------

function b64url(buf) {
  return btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function login() {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(64)));
  const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  const state = b64url(crypto.getRandomValues(new Uint8Array(16)));
  localStorage.setItem('pkce', JSON.stringify({ verifier, state }));
  // The round trip to Spotify reloads the page, so remember which card was scanned.
  if (track) localStorage.setItem('pending', track);
  location.assign('https://accounts.spotify.com/authorize?' + new URLSearchParams({
    client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT,
    code_challenge_method: 'S256', code_challenge: challenge, scope: SCOPES, state,
  }));
}

async function finishLogin(code, state) {
  const pkce = JSON.parse(localStorage.getItem('pkce') || '{}');
  localStorage.removeItem('pkce');
  if (!pkce.verifier || pkce.state !== state) throw new Error('A belépés nem sikerült, próbáld újra.');
  await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: REDIRECT, code_verifier: pkce.verifier });
}

async function tokenRequest(params) {
  const r = await fetch('https://accounts.spotify.com/api/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: CLIENT_ID, ...params }),
  });
  if (!r.ok) {
    localStorage.removeItem('tok');
    throw new NeedLogin();
  }
  const j = await r.json();
  const old = JSON.parse(localStorage.getItem('tok') || '{}');
  localStorage.setItem('tok', JSON.stringify({
    access: j.access_token,
    refresh: j.refresh_token || old.refresh,  // PKCE refresh tokens rotate, but not always
    exp: Date.now() + (j.expires_in - 60) * 1000,
  }));
}

async function accessToken(force = false) {
  const t = JSON.parse(localStorage.getItem('tok') || 'null');
  if (!t) throw new NeedLogin();
  if (!force && Date.now() < t.exp) return t.access;
  if (!t.refresh) throw new NeedLogin();
  await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh });
  return JSON.parse(localStorage.getItem('tok')).access;
}

// Safari wipes a page's script storage after 7 days without a visit, but Spotify keeps
// its own login, so a round trip to Spotify usually comes straight back with no prompt.
// The time stamp stops a redirect loop when that round trip keeps failing.
function needLogin() {
  const last = Number(sessionStorage.getItem('autologin')) || 0;
  if (DEMO || localStorage.getItem('noauto') || Date.now() - last < 120000) return show('connect');
  sessionStorage.setItem('autologin', String(Date.now()));
  login();
}

function logout() {
  localStorage.setItem('noauto', '1');  // after an explicit logout, wait for the button
  localStorage.removeItem('tok');
  localStorage.removeItem('device');
  device = null;
  show('connect');
}

// ---------- Web API ----------

async function api(method, path, body, attempt = 0) {
  if (DEMO) return demoApi(path);
  const tok = await accessToken(attempt > 0);
  const r = await fetch(API + path, {
    method,
    headers: { Authorization: 'Bearer ' + tok, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (r.status === 401 && attempt === 0) return api(method, path, body, 1);
  if (r.status === 429 && attempt < 2) {
    await sleep(Math.min(5, Number(r.headers.get('Retry-After')) || 1) * 1000);
    return api(method, path, body, attempt + 1);
  }
  // Player commands can answer 200 with a non-JSON body, so a parse failure is not an error.
  const text = await r.text();
  let j = null;
  try { j = text ? JSON.parse(text) : null; } catch { /* keep null */ }
  if (!r.ok) {
    const e = new Error(j?.error?.message || 'HTTP ' + r.status);
    e.status = r.status;
    throw e;
  }
  return j;
}

function demoApi(path) {
  if (path.startsWith('/me/player/devices')) return { devices: [{ id: 'demo', name: 'Ez a telefon (demó)', type: 'Smartphone' }] };
  if (path === '/me/player') return null;
  return null;
}

async function listDevices() {
  const j = await api('GET', '/me/player/devices');
  return (j?.devices || []).filter((d) => !d.is_restricted);
}

// Several phones may sit on one account, so each phone remembers its own device by
// name (ids are not guaranteed stable) and asks when it cannot tell.
async function resolveDevice() {
  const devices = await listDevices();
  const saved = localStorage.getItem('device');
  if (saved) return devices.find((d) => d.name === saved) || null;
  if (devices.length === 0) return null;
  if (devices.length === 1) {
    localStorage.setItem('device', devices[0].name);
    return devices[0];
  }
  return chooseDevice(devices);
}

function chooseDevice(devices) {
  return new Promise((resolve) => {
    const list = $('#devlist');
    list.replaceChildren();
    for (const d of devices) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn ghost';
      const name = document.createElement('span');
      name.textContent = d.name;
      const kind = document.createElement('small');
      kind.textContent = { Smartphone: 'telefon', Computer: 'számítógép', Speaker: 'hangszóró', Tablet: 'tablet' }[d.type] || d.type;
      b.append(name, kind);
      b.addEventListener('click', () => {
        localStorage.setItem('device', d.name);
        resolve(d);
      });
      list.append(b);
    }
    $('#devices-refresh').onclick = async () => {
      try { resolve(await chooseDevice(await listDevices())); } catch (e) { handle(e); }
    };
    show('devices');
  });
}

function handle(e) {
  if (e instanceof NeedLogin) return needLogin();
  if (e.status === 404) return show('nodevice');
  if (e.status === 403) {
    return fail('A Spotify nem engedte a lejátszást. Premium fiók kell, és a fióknak szerepelnie kell az alkalmazás felhasználói között.');
  }
  console.error(e);
  fail(navigator.onLine ? 'Hiba: ' + e.message : 'Nincs internetkapcsolat.');
}

// ---------- playback ----------

async function start(id) {
  track = id;
  show('playing');
  setStatus('Indul…');
  try {
    device = await resolveDevice();
    if (!device) return show('nodevice');
    await api('PUT', '/me/player/play' + onDevice(), { uris: ['spotify:track:' + id] });
    show('playing');
  } catch (e) {
    handle(e);
  }
}

async function pause() {
  show('paused');
  try {
    await api('PUT', '/me/player/pause' + onDevice());
  } catch (e) {
    // Already paused (e.g. from the lock screen) is the state we want anyway.
    if (e.status !== 403) handle(e);
  }
}

async function resume() {
  show('playing');
  try {
    await api('PUT', '/me/player/play' + onDevice());
  } catch (e) {
    handle(e);
  }
}

// Someone may pause or skip from the lock screen; match the screen to what Spotify does.
async function syncState() {
  if (DEMO || !track || (screen !== 'playing' && screen !== 'paused')) return;
  try {
    const p = await api('GET', '/me/player');
    if (!p || p.item?.id !== track) return;
    if (p.is_playing && screen === 'paused') show('playing');
    if (!p.is_playing && screen === 'playing') show('paused');
  } catch { /* the next tap will surface real errors */ }
}

// ---------- hold to stop ----------

const ring = $('#ring');
const RING_LEN = 603.19;
let holdFrom = 0;
let holdRaf = 0;

function holdBegin() {
  if (holdFrom) return;
  holdFrom = performance.now();
  $('#stop').classList.add('down');
  holdRaf = requestAnimationFrame(holdTick);
}

function holdTick(now) {
  const p = Math.min(1, (now - holdFrom) / HOLD_MS);
  ring.style.strokeDashoffset = RING_LEN * (1 - p);
  if (p < 1) {
    holdRaf = requestAnimationFrame(holdTick);
    return;
  }
  holdEnd();
  if (navigator.vibrate) navigator.vibrate(40);
  pause();
}

function holdEnd() {
  cancelAnimationFrame(holdRaf);
  holdFrom = 0;
  $('#stop').classList.remove('down');
  ring.style.strokeDashoffset = RING_LEN;
}

// ---------- in-page QR scanner ----------

let stream = null;
let scanTimer = 0;
let detector = null;
let canvas = null;
let lastBad = 0;

async function openScanner() {
  scanReturn = screen === 'paused' ? 'paused' : 'home';
  show('scan');
  $('#scanmsg').textContent = 'Irányítsd a kamerát a kártya QR-kódjára';
  try {
    stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: { ideal: 'environment' } }, audio: false });
  } catch {
    $('#scanmsg').textContent = 'Nem kaptam hozzáférést a kamerához. Engedélyezd a böngésző beállításaiban, vagy olvasd be a kártyát a kamera appal.';
    return;
  }
  if (screen !== 'scan') return stopCamera();
  const video = $('#video');
  video.srcObject = stream;
  await video.play().catch(() => {});
  try {
    if ('BarcodeDetector' in window && (await BarcodeDetector.getSupportedFormats()).includes('qr_code')) {
      detector = new BarcodeDetector({ formats: ['qr_code'] });
    } else {
      await loadJsQR();
    }
  } catch {
    $('#scanmsg').textContent = 'A beolvasó nem töltődött be. Olvasd be a kártyát a kamera appal.';
    return;
  }
  scanFrame();
}

function loadJsQR() {
  if (window.jsQR) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = JSQR_URL;
    s.integrity = JSQR_SRI;
    s.crossOrigin = 'anonymous';
    s.onload = resolve;
    s.onerror = reject;
    document.head.append(s);
  });
}

async function scanFrame() {
  if (!stream) return;
  const video = $('#video');
  let text = null;
  if (video.readyState >= 2 && video.videoWidth) {
    if (detector) {
      const codes = await detector.detect(video).catch(() => []);
      text = codes[0]?.rawValue || null;
    } else {
      const scale = Math.min(1, 720 / Math.max(video.videoWidth, video.videoHeight));
      const w = Math.round(video.videoWidth * scale);
      const h = Math.round(video.videoHeight * scale);
      canvas ||= document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(video, 0, 0, w, h);
      text = window.jsQR(ctx.getImageData(0, 0, w, h).data, w, h, { inversionAttempts: 'dontInvert' })?.data || null;
    }
  }
  if (!stream) return;
  if (text) {
    const m = text.match(TRACK_RE);
    if (m) {
      if (navigator.vibrate) navigator.vibrate(30);
      start(m[1]);
      return;
    }
    if (Date.now() - lastBad > 3000) {
      lastBad = Date.now();
      toast('Ez nem dalkártya QR-kódja.');
    }
  }
  scanTimer = setTimeout(scanFrame, 120);
}

function stopCamera() {
  clearTimeout(scanTimer);
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = null;
  const video = $('#video');
  if (video) video.srcObject = null;
}

// ---------- screen wake lock ----------

// If the phone dimmed and locked mid-song, the lock screen would show the title.
let wakeLock = null;
async function updateWakeLock() {
  const want = ['playing', 'paused', 'scan'].includes(screen) && document.visibilityState === 'visible';
  if (want && !wakeLock && 'wakeLock' in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { /* not allowed (e.g. low battery mode); nothing to do */ }
  } else if (!want && wakeLock) {
    wakeLock.release();
    wakeLock = null;
  }
}

// ---------- wiring ----------

function wire() {
  const stop = $('#stop');
  stop.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    stop.setPointerCapture?.(e.pointerId);
    holdBegin();
  });
  for (const ev of ['pointerup', 'pointercancel', 'lostpointercapture']) stop.addEventListener(ev, holdEnd);
  stop.addEventListener('contextmenu', (e) => e.preventDefault());
  stop.addEventListener('keydown', (e) => {
    if ((e.key === ' ' || e.key === 'Enter') && !e.repeat) { e.preventDefault(); holdBegin(); }
  });
  stop.addEventListener('keyup', (e) => { if (e.key === ' ' || e.key === 'Enter') holdEnd(); });

  $('#resume').addEventListener('click', resume);
  $('#restart').addEventListener('click', () => start(track));
  $('#login').addEventListener('click', () => {
    localStorage.removeItem('noauto');
    login();
  });
  $('#retry').addEventListener('click', () => (track ? start(track) : show('home')));
  $('#err-retry').addEventListener('click', () => (track ? start(track) : show('home')));
  $('#scan-cancel').addEventListener('click', () => show(scanReturn));
  $('#other-device').addEventListener('click', changeDevice);
  $('#change-device').addEventListener('click', changeDevice);
  document.querySelectorAll('[data-act="scan"]').forEach((b) => b.addEventListener('click', openScanner));
  document.querySelectorAll('[data-act="logout"]').forEach((b) => b.addEventListener('click', logout));

  document.addEventListener('visibilitychange', () => {
    updateWakeLock();
    if (document.visibilityState !== 'visible') return;
    // Coming back from the Spotify app is the natural moment to try again.
    if (screen === 'nodevice' && track) start(track);
    else syncState();
  });
}

async function changeDevice() {
  localStorage.removeItem('device');
  try {
    const devices = await listDevices();
    if (devices.length === 0) return show('nodevice');
    device = await chooseDevice(devices);
    track ? start(track) : show('home');
  } catch (e) {
    handle(e);
  }
}

async function boot() {
  wire();
  const q = new URLSearchParams(location.search);
  const t = q.get('t');
  // Drop ?t and ?code from the address bar so a reload does not replay a stale request.
  if (t || q.has('code') || q.has('error')) history.replaceState(null, '', REDIRECT + (DEMO ? '?demo' : ''));
  if (q.has('error')) return fail('A Spotify-belépés megszakadt. Próbáld újra.');
  if (q.has('code')) {
    try {
      await finishLogin(q.get('code'), q.get('state'));
    } catch (e) {
      return e instanceof NeedLogin ? show('connect') : fail(e.message);
    }
  }
  let id = t && /^[A-Za-z0-9]{22}$/.test(t) ? t : null;
  if (!id && q.has('code')) id = localStorage.getItem('pending');
  localStorage.removeItem('pending');
  track = id;
  if (!DEMO && !localStorage.getItem('tok')) return needLogin();
  id ? start(id) : show('home');
}

boot();
