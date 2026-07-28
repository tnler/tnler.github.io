'use strict';

/* ============================================================
   Skyward — flight tracker & spotting logbook (pure client-side)
   Data: airplanes.live (aircraft) · hexdb.io (routes + airports)
   · weather.gov (weather) · OpenStreetMap/Nominatim (search). No server.
   ============================================================ */

const POLL_MS = 12000;      // gentle on airplanes.live (max ~1 req/s)
const RADIUS_OPTIONS = [25, 50, 100, 250];
function loadRadius() { const n = parseInt(localStorage.getItem('skyward.radius'), 10); return RADIUS_OPTIONS.includes(n) ? n : 100; }
let RADIUS_NM = loadRadius();   // scan radius (nm) — adjustable in Settings

/* ---------- persisted settings ---------- */
const DEFAULT_HOME = { name: 'Detroit Metro', icao: 'KDTW', lat: 42.2124, lon: -83.3534 };
const THEMES = [
  { key: 'lavender', label: 'Lavender' },
  { key: 'skyblue',  label: 'Sky' },
  { key: 'sunset',   label: 'Sunset' },
  { key: 'mint',     label: 'Mint' },
  { key: 'rose',     label: 'Rose' },
  { key: 'mono',     label: 'Mono' },
];
function loadHome() {
  try { const v = JSON.parse(localStorage.getItem('skyward.home')); if (v && typeof v.lat === 'number') return v; } catch (_) {}
  return { ...DEFAULT_HOME };
}
let HOME = loadHome();

let map, meMarker, meCircle;
let _planeLayer;
const markers = new Map();  // hex -> L.marker
let lastAircraft = [];       // most recent poll result
let mePos = { lat: HOME.lat, lon: HOME.lon };  // current scan center
let myGeo = null;            // real GPS fix — Sky View bearings use this
let selectedHex = null;
let pollTimer = null;
let programmaticMove = false; // suppress the "search this area" prompt on our own map moves
let followHex = null;         // when set, the map re-centers on this plane each update
let _baseLayer = null;        // current map tile layer

/* ---------- aircraft categories & filters ---------- */
// ADS-B emitter categories grouped into friendly, filterable buckets.
const CAT_GROUPS = [
  { key: 'airliner', label: 'Airliners', emoji: '🛫', cats: ['A3', 'A4', 'A5'] },
  { key: 'ga',       label: 'Light / GA', emoji: '🛩', cats: ['A1', 'A2', 'A6'] },
  { key: 'heli',     label: 'Helicopters', emoji: '🚁', cats: ['A7'] },
  { key: 'glider',   label: 'Gliders', emoji: '🪂', cats: ['B1'] },
  { key: 'lta',      label: 'Lighter-than-air', emoji: '🎈', cats: ['B2'] },
  { key: 'drone',    label: 'Drones & skydivers', emoji: '🛰', cats: ['B3', 'B4', 'B6', 'B7'] },
  { key: 'ground',   label: 'Airport vehicles', emoji: '🚙', cats: ['C0', 'C1', 'C2', 'C3', 'C4', 'C5', 'C6', 'C7'] },
];
const CAT_NAME = {
  A1: 'Light aircraft', A2: 'Small aircraft', A3: 'Large aircraft', A4: 'Large (high-vortex)',
  A5: 'Heavy', A6: 'High-performance', A7: 'Helicopter', B1: 'Glider', B2: 'Lighter-than-air',
  B3: 'Skydiver', B4: 'Ultralight', B6: 'Drone (UAV)', B7: 'Spacecraft',
  C1: 'Airport vehicle', C2: 'Airport vehicle', C3: 'Ground obstacle',
};
const CAT_OF_KEY = {}; // 'A3' -> 'airliner'
CAT_GROUPS.forEach((g) => g.cats.forEach((c) => { CAT_OF_KEY[c] = g.key; }));
const EMOJI_OF_GROUP = {};
CAT_GROUPS.forEach((g) => { EMOJI_OF_GROUP[g.key] = g.emoji; });
// No category broadcast (common on GA transponders) — assume light aircraft, not a ground vehicle.
function groupOf(a) {
  const c = (a.category || '').toUpperCase();
  if (!c) return 'ga';
  return CAT_OF_KEY[c] || 'ga';
}
function groupEmoji(a) { return EMOJI_OF_GROUP[groupOf(a)] || '🛩'; }
function isMil(a) { return !!(a.dbFlags & 1); }
function catName(a) { return CAT_NAME[(a.category || '').toUpperCase()] || 'Aircraft'; }

// Disabled filter tokens (group keys + 'military'). Airport vehicles hidden by default.
const FILTER_KEY = 'skyward.filter';
let filterOff = new Set(loadFilter());
function loadFilter() {
  try { const v = JSON.parse(localStorage.getItem(FILTER_KEY)); if (Array.isArray(v)) return v; } catch (_) {}
  return ['ground'];
}
function saveFilter() { localStorage.setItem(FILTER_KEY, JSON.stringify([...filterOff])); }
function passesFilter(a) {
  if (filterOff.has(groupOf(a))) return false;
  if (filterOff.has('military') && isMil(a)) return false;
  return true;
}

/* ---------- trails (accumulated client-side while the app is open) ---------- */
const trails = new Map();           // hex -> [{lat, lon, t}]
const TRAIL_MAX_PTS = 60;
const TRAIL_MAX_AGE = 15 * 60 * 1000;
let _trailLayer;
const acMeta = new Map();   // hex -> enriched fields (operator, year, type) cached across polls
function recordTrails(ac, now) {
  ac.forEach((a) => {
    if (typeof a.lat !== 'number' || typeof a.lon !== 'number') return;
    let t = trails.get(a.hex);
    if (!t) { t = []; trails.set(a.hex, t); }
    const last = t[t.length - 1];
    if (!last || last.lat !== a.lat || last.lon !== a.lon) t.push({ lat: a.lat, lon: a.lon, t: now });
    while (t.length && (t.length > TRAIL_MAX_PTS || now - t[0].t > TRAIL_MAX_AGE)) t.shift();
  });
  // drop trails for aircraft gone out of range for a while
  for (const [hex, t] of trails) {
    if (!t.length || now - t[t.length - 1].t > TRAIL_MAX_AGE) trails.delete(hex);
  }
}
function updateTrails(ac) {
  if (!_trailLayer) return;
  _trailLayer.clearLayers();
  ac.forEach((a) => {
    if (!passesFilter(a)) return;
    const t = trails.get(a.hex);
    if (!t || t.length < 2) return;
    const pts = t.map((p) => [p.lat, p.lon]);
    const col = altColor(a.alt_baro);
    const sel = a.hex === selectedHex;
    if (sel) {
      // brighter, fading trail for the selected plane (older segments fainter)
      for (let i = 1; i < pts.length; i++) {
        L.polyline([pts[i - 1], pts[i]], { color: col, weight: 3, opacity: 0.25 + 0.65 * (i / pts.length), lineCap: 'round' }).addTo(_trailLayer);
      }
    } else {
      L.polyline(pts, { color: col, weight: 2, opacity: 0.38, lineCap: 'round' }).addTo(_trailLayer);
    }
  });
}

/* ---------- tabs ---------- */
document.querySelectorAll('.tab').forEach((t) => {
  t.addEventListener('click', () => switchTab(t.dataset.tab));
});
function switchTab(name) {
  const order = ['map', 'overhead', 'wx', 'log', 'settings'];
  const idx = order.indexOf(name);
  if (idx >= 0) { const tb = document.querySelector('.tabbar'); if (tb) tb.style.setProperty('--active', idx); }
  document.querySelectorAll('.tab').forEach((t) => t.classList.toggle('is-active', t.dataset.tab === name));
  document.querySelectorAll('.tab-panel').forEach((p) => p.classList.toggle('is-active', p.id === 'panel-' + name));
  if (name === 'map' && map) setTimeout(() => map.invalidateSize(), 60);
  if (name === 'log') renderLogbook();
  if (name === 'overhead') renderOverhead();
  if (name === 'wx') loadWeather();
  if (name === 'settings') buildSettings();
}
function setLogView(v) {
  document.querySelectorAll('#log-seg .seg').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
  document.getElementById('log-journal').classList.toggle('hidden', v !== 'journal');
  document.getElementById('log-tools').classList.toggle('hidden', v !== 'tools');
}

/* ---------- map ---------- */
function initMap() {
  map = L.map('map', { zoomControl: false, attributionControl: true }).setView([mePos.lat, mePos.lon], 9);
  applyMapStyle(currentMapStyle());
  _trailLayer = L.layerGroup().addTo(map);   // under the markers
  _planeLayer = L.layerGroup().addTo(map);
  meMarker = L.marker([mePos.lat, mePos.lon], { icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [16, 16] }) }).addTo(map);
  meCircle = L.circle([mePos.lat, mePos.lon], { radius: RADIUS_NM * 1852, color: accent(), weight: 1, opacity: 0.25, fillOpacity: 0.03 }).addTo(map);
  map.on('click', onMapClick);
  map.on('moveend', onMapMoveEnd);
  map.on('zoomstart', () => { _mapZooming = true; });
  map.on('zoomend', () => { _mapZooming = false; });
}
let _mapZooming = false;   // pause the ride camera while a pinch/zoom is in flight

function altColor(alt) {
  if (alt === 'ground' || alt == null) return '#8ea3c9';
  if (alt < 10000) return '#7ee0a0';
  if (alt < 25000) return '#b9a5ff';
  return '#eaf1ff';
}

// One silhouette per aircraft family, all in a 24×24 viewBox, nose pointing up.
const ICON_SIZE = { airliner: 34, ga: 27, heli: 30, glider: 30, lta: 26, drone: 26, ground: 20 };
function iconShape(g, c) {
  switch (g) {
    case 'heli':   // rotor X + cabin + tail boom
      return `<g fill="${c}"><ellipse cx="12" cy="9.5" rx="3" ry="4.6"/><path d="M11.2 13.4h1.6l.5 5.6h-2.6z"/><rect x="8.6" y="18.6" width="6.8" height="1.6" rx="0.8"/></g>`
        + `<path stroke="${c}" stroke-width="1.5" stroke-linecap="round" fill="none" d="M4.5 2 19.5 17M19.5 2 4.5 17"/>`;
    case 'drone':  // quadcopter: four rotor rings + arms + body
      return `<g stroke="${c}" stroke-width="1.6" fill="none" stroke-linecap="round"><path d="M9.6 9.6 6.2 6.2M14.4 9.6 17.8 6.2M9.6 14.4 6.2 17.8M14.4 14.4 17.8 17.8"/><circle cx="5.2" cy="5.2" r="2.5"/><circle cx="18.8" cy="5.2" r="2.5"/><circle cx="5.2" cy="18.8" r="2.5"/><circle cx="18.8" cy="18.8" r="2.5"/></g>`
        + `<rect fill="${c}" x="9.3" y="9.3" width="5.4" height="5.4" rx="1.7"/>`;
    case 'lta':    // balloon: envelope + basket (never rotated)
      return `<g fill="${c}"><circle cx="12" cy="8.5" r="6"/><path d="M9.6 13.6 10.4 17h3.2l.8-3.4a6.2 6.2 0 0 1-4.8 0z"/><rect x="9.7" y="18" width="4.6" height="3.6" rx="1.1"/></g>`;
    case 'glider': // long thin wings, slim tail
      return `<path fill="${c}" d="M12 3C12.4 3 12.7 3.7 12.8 4.7L12.9 7.6 22.8 8.4 23 8.8V9.8L13 10.4 12.6 18 14.4 19.2V20.3L12 19.8 9.6 20.3V19.2L11.4 18 11 10.4 1 9.8V8.8L1.2 8.4 11.1 7.6 11.2 4.7C11.3 3.7 11.6 3 12 3Z"/>`;
    case 'ga':     // straight-wing prop plane
      return `<path fill="${c}" d="M12 2C12.5 2 12.9 2.8 13 4L13.1 8 21.8 8 22 8.6V10L13.2 10.8 12.8 17.6 15.6 19.3V20.7L12 20 8.4 20.7V19.3L11.2 17.6 10.8 10.8 2 10V8.6L2.2 8 10.9 8 11 4C11.1 2.8 11.5 2 12 2Z"/>`;
    case 'ground': // airport vehicle
      return `<g fill="${c}"><rect x="8.2" y="5.5" width="7.6" height="13" rx="2.4"/><rect x="6.8" y="8" width="1.6" height="3.4" rx="0.8"/><rect x="15.6" y="8" width="1.6" height="3.4" rx="0.8"/></g>`;
    default:       // airliner — swept-wing jet
      return `<path fill="${c}" d="M21 16v-2l-8-5V3.5A1.5 1.5 0 0 0 11.5 2 1.5 1.5 0 0 0 10 3.5V9l-8 5v2l8-2.5V19l-2 1.5V22l3.5-1 3.5 1v-1.5L13 19v-5.5z"/>`;
  }
}
function planeIcon(a, lead) {
  const g = groupOf(a);
  let size = ICON_SIZE[g] || 30;
  if (lead) size = Math.round(size * 1.4);
  const rot = (g === 'lta' || a.track == null) ? 0 : a.track;
  const svg = `<svg width="${size}" height="${size}" viewBox="0 0 24 24" style="transform:rotate(${rot}deg)">${iconShape(g, altColor(a.alt_baro))}</svg>`;
  return L.divIcon({ className: 'plane-marker' + (lead ? ' ride-lead' : ''), html: svg, iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
}
// While riding, everyone else is a small altitude-colored dot in the distance.
function dotIcon(a) {
  return L.divIcon({ className: 'dot-marker', html: `<span class="ac-dot" style="background:${altColor(a.alt_baro)}"></span>`, iconSize: [22, 22], iconAnchor: [11, 11] });
}
function iconFor(a) { return ride ? (a.hex === ride.hex ? planeIcon(a, true) : dotIcon(a)) : planeIcon(a); }

/* ---------- data ---------- */
async function poll() {
  if (ride && ride.pos) mePos = { lat: ride.pos.lat, lon: ride.pos.lon };   // scan follows the ridden plane
  setStatus('Updating…');
  try {
    const url = `https://api.airplanes.live/v2/point/${mePos.lat.toFixed(4)}/${mePos.lon.toFixed(4)}/${RADIUS_NM}`;
    const res = await fetch(url, { headers: { 'Accept': 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    const data = await res.json();
    let ac = (data.ac || []).filter((a) => typeof a.lat === 'number' && typeof a.lon === 'number');
    ac.forEach((a) => {
      a.flight = (a.flight || '').trim();
      a._dst = (typeof a.dst === 'number') ? a.dst : distanceNm(mePos.lat, mePos.lon, a.lat, a.lon);
      const m = acMeta.get(a.hex);
      if (m) { a.ownOp = a.ownOp || m.ownOp; a.year = a.year || m.year; a.desc = a.desc || m.desc; a.t = a.t || m.t; }
    });
    ac.sort((x, y) => x._dst - y._dst);
    lastAircraft = ac;
    recordTrails(ac, Date.now());
    renderMarkers(ac);
    const shown = ac.filter(passesFilter).length;
    setStatus(shown === ac.length ? `${ac.length} aircraft nearby` : `${shown} of ${ac.length} shown`);
    if (document.getElementById('panel-overhead').classList.contains('is-active')) renderOverhead();
    if (ride) {
      const s = ac.find((a) => a.hex === ride.hex);
      if (s) {
        ride.fix = { lat: s.lat, lon: s.lon, t: Date.now(), gs: (s.gs != null ? s.gs : ride.fix.gs), track: (s.track != null ? s.track : ride.fix.track), alt: s.alt_baro };
        if (!ride.landedT) showRideStatus(null);
        updateRideHud(s);
        if (s.alt_baro === 'ground' && !ride.landedT) onRideLanded(s);
      }
    } else if (selectedHex) {
      const s = ac.find((a) => a.hex === selectedHex);
      if (s) { if (followHex === selectedHex) { programmaticMove = true; map.panTo([s.lat, s.lon]); } fillDetail(s, false); }
    }
  } catch (e) {
    setStatus('Connection lost — retrying');
  }
}

function renderMarkers(ac) {
  const seen = new Set();
  ac.forEach((a) => {
    if (!passesFilter(a) && !(ride && a.hex === ride.hex)) return;   // hidden by the active filters (never hide the ridden plane)
    seen.add(a.hex);
    const isLead = ride && a.hex === ride.hex;
    let m = markers.get(a.hex);
    if (m) { m.setLatLng([a.lat, a.lon]); m.setIcon(iconFor(a)); m.setZIndexOffset(isLead ? 1000 : 0); }
    else {
      m = L.marker([a.lat, a.lon], { icon: iconFor(a), zIndexOffset: isLead ? 1000 : 0 }).addTo(_planeLayer);
      m.on('click', () => onMarkerClick(a.hex));
      markers.set(a.hex, m);
    }
  });
  for (const [hex, m] of markers) {
    if (!seen.has(hex)) { _planeLayer.removeLayer(m); markers.delete(hex); }
  }
  updateTrails(ac);
}

function onMarkerClick(hex) {
  if (ride) { if (hex !== ride.hex) showHopCard(hex); return; }
  selectAircraft(hex);
}

function selectAircraft(hex) {
  if (ride) { switchTab('map'); if (hex !== ride.hex) showHopCard(hex); return; }
  selectedHex = hex;
  const a = lastAircraft.find((x) => x.hex === hex);
  if (!a) return;
  programmaticMove = true;
  map.panTo([a.lat, a.lon]);
  fillDetail(a, true);
}

async function fillDetail(a, fetchRoute) {
  if (ride) return;   // ride HUD owns the screen
  const alt = a.alt_baro === 'ground' ? 'On ground' : (a.alt_baro != null ? Math.round(a.alt_baro).toLocaleString() + ' ft' : '—');
  const spd = (a.gs != null) ? Math.round(a.gs) + ' <small>kts</small>' : '—';
  const hdg = (a.track != null) ? Math.round(a.track) + '°' : '—';
  const dist = a._dst != null ? a._dst.toFixed(1) + ' <small>nm</small>' : '—';
  const vs = (a.baro_rate != null && Math.abs(a.baro_rate) > 100)
    ? (a.baro_rate > 0 ? '↑ ' : '↓ ') + Math.abs(Math.round(a.baro_rate)).toLocaleString() + ' <small>fpm</small>'
    : '– level';
  const typeLine = [a.desc, a.t, catName(a)].filter(Boolean).join(' · ') || 'Unknown type';
  const opLine = [a.ownOp, a.year].filter(Boolean).join(' · ');
  const milBadge = isMil(a) ? '<span class="badge-mil">MIL</span>' : '';
  const following = followHex === a.hex;
  const ph = photoCache.get(a.hex);   // undefined = not looked up yet, null = known no photo
  const el = document.getElementById('detail');
  el.classList.remove('hidden');
  el.innerHTML = `
    <div class="dc-head">
      <div>
        <div class="callsign">${esc(a.flight || a.hex.toUpperCase())}${milBadge}</div>
        <div class="reg">${esc(a.r || a.hex.toUpperCase())}</div>
      </div>
      <button class="close" aria-label="Close">×</button>
    </div>
    ${ph ? `<div class="dc-photo">${photoImgHtml(ph, a)}</div>` : '<div class="dc-photo hidden" id="dc-photo"></div>'}
    <div class="type">${esc(typeLine)}</div>
    ${opLine ? `<div class="op">${esc(opLine)}</div>` : ''}
    <div class="route" id="dc-route"></div>
    <div class="dc-grid">
      <div class="cell"><div class="k">Altitude</div><div class="v">${alt}</div></div>
      <div class="cell"><div class="k">Speed</div><div class="v">${spd}</div></div>
      <div class="cell"><div class="k">Heading</div><div class="v">${hdg}</div></div>
      <div class="cell"><div class="k">Distance</div><div class="v">${dist}</div></div>
      <div class="cell"><div class="k">Squawk</div><div class="v">${esc(a.squawk || '—')}</div></div>
      <div class="cell"><div class="k">Vertical</div><div class="v">${vs}</div></div>
    </div>
    <div class="dc-actions">
      <button class="btn secondary ${following ? 'on' : ''}" id="dc-follow">${following ? '◉ Following' : '⌖ Follow'}</button>
      <button class="btn secondary" id="dc-ride" ${a.alt_baro === 'ground' ? 'disabled' : ''}>🎥 Ride</button>
      <button class="btn ${isLogged(a) ? 'logged' : ''}" id="dc-log">${isLogged(a) ? '✓ Logged' : '＋ Log'}</button>
    </div>
  `;
  el.querySelector('.close').onclick = hideDetail;
  el.querySelector('#dc-log').onclick = () => { addToLog(a); fillDetail(a, false); };
  el.querySelector('#dc-ride').onclick = () => startRide(a.hex);
  el.querySelector('#dc-follow').onclick = () => {
    followHex = (followHex === a.hex) ? null : a.hex;
    if (followHex) { programmaticMove = true; map.panTo([a.lat, a.lon]); }
    fillDetail(a, false);
  };
  if (ph === undefined) loadDetailPhoto(a);
  if (fetchRoute && a.flight) loadRoute(a.flight);
  if (fetchRoute) enrichAircraft(a);
}

async function loadRoute(callsign) {
  const box = document.getElementById('dc-route');
  if (!box) return;
  try {
    const r = await fetch(`https://hexdb.io/api/v1/route/icao/${encodeURIComponent(callsign)}`);
    if (!r.ok) return;
    const j = await r.json();
    if (j && j.route && j.route.includes('-')) {
      const [from, to] = j.route.split('-');
      box.innerHTML = `<span class="apt">${esc(from)}</span><span class="arr">✈</span><span class="apt">${esc(to)}</span>`;
    }
  } catch (_) {}
}

// Fetch owner/operator + year + type from airplanes.live and cache it (point data often omits these).
async function enrichAircraft(a) {
  if (acMeta.has(a.hex)) return;
  acMeta.set(a.hex, {});   // mark in-flight so we don't refetch
  try {
    const r = await fetch(`https://api.airplanes.live/v2/hex/${encodeURIComponent(a.hex)}`);
    if (!r.ok) return;
    const d = ((await r.json()).ac || [])[0];
    if (!d) return;
    const meta = { ownOp: d.ownOp, year: d.year, desc: d.desc, t: d.t };
    acMeta.set(a.hex, meta);
    a.ownOp = a.ownOp || meta.ownOp; a.year = a.year || meta.year; a.desc = a.desc || meta.desc; a.t = a.t || meta.t;
    if (ride && ride.hex === a.hex) updateRideHud(a);
    else if (selectedHex === a.hex) fillDetail(a, false);
  } catch (_) {}
}

/* ---------- aircraft photos (planespotters.net, credited) ----------
   Routed through the skyward-photos Worker: planespotters now rejects any
   User-Agent without a contact URL, and a browser can't set User-Agent on
   fetch(), so calling the API directly from this page always 403s. The Worker
   adds a compliant UA and the CORS headers. Source: projects/skyward-photos. */
const PHOTO_API = 'https://skyward-photos.tyler-jaron10.workers.dev';
const photoCache = new Map();   // hex -> {src, link, credit} | null (null = known no photo)
async function getPhoto(a) {
  if (photoCache.has(a.hex)) return photoCache.get(a.hex);
  let out = null;
  try {
    let j = await fetch(`${PHOTO_API}/hex/${encodeURIComponent(a.hex)}`).then((r) => r.ok ? r.json() : null).catch(() => null);
    if ((!j || !(j.photos || []).length) && a.r) {
      j = await fetch(`${PHOTO_API}/reg/${encodeURIComponent(a.r)}`).then((r) => r.ok ? r.json() : null).catch(() => null);
    }
    const p = j && (j.photos || [])[0];
    if (p) {
      const t = p.thumbnail_large || p.thumbnail;
      if (t && t.src) out = { src: t.src, link: p.link || '', credit: p.photographer || 'planespotters.net' };
    }
  } catch (_) {}
  photoCache.set(a.hex, out);
  return out;
}
function photoImgHtml(ph, a) {
  return `<img src="${esc(ph.src)}" alt="Photo of ${esc(a.r || a.hex)}" loading="lazy" />`
    + (ph.link ? `<a class="ph-credit" href="${esc(ph.link)}" target="_blank" rel="noopener">📷 ${esc(ph.credit)}</a>`
               : `<span class="ph-credit">📷 ${esc(ph.credit)}</span>`);
}
async function loadDetailPhoto(a) {
  const ph = await getPhoto(a);
  if (!ph || selectedHex !== a.hex || ride) return;
  const box = document.getElementById('dc-photo');
  if (!box) return;
  box.innerHTML = photoImgHtml(ph, a);
  box.classList.remove('hidden');
}

function hideDetail() { selectedHex = null; followHex = null; document.getElementById('detail').classList.add('hidden'); }
function setStatus(t) { document.getElementById('status').textContent = t; }

/* ---------- overhead list ---------- */
function renderOverhead() {
  const list = document.getElementById('overhead-list');
  const shown = lastAircraft.filter(passesFilter);
  const air = shown.filter((a) => a.alt_baro !== 'ground');
  document.getElementById('overhead-sub').textContent = air.length ? `${air.length} in the air, closest first` : 'Planes near you, closest first';
  if (!shown.length) { list.innerHTML = `<div class="empty">No aircraft match your filters right now.<br>Tap “⚑ Filter” on the map to change what shows.</div>`; return; }
  list.innerHTML = shown.slice(0, 40).map((a) => {
    const alt = a.alt_baro === 'ground' ? 'ground' : (a.alt_baro != null ? Math.round(a.alt_baro).toLocaleString() + ' ft' : '');
    const type = a.desc || a.t || 'Aircraft';
    return `<div class="row" data-hex="${esc(a.hex)}">
      <div class="rico">${a.alt_baro === 'ground' ? '🛬' : groupEmoji(a)}</div>
      <div class="rmain"><div class="rt">${esc(a.flight || a.hex.toUpperCase())}</div><div class="rs">${esc(type)}${a.r ? ' · ' + esc(a.r) : ''}</div></div>
      <div class="rend"><div class="big">${a._dst != null ? a._dst.toFixed(0) + ' nm' : ''}</div><div class="small">${alt}</div></div>
    </div>`;
  }).join('');
  list.querySelectorAll('.row').forEach((r) => r.addEventListener('click', () => { switchTab('map'); selectAircraft(r.dataset.hex); }));
}

/* ---------- logbook (localStorage) ---------- */
const LOG_KEY = 'skyward.log';
function getLog() { try { return JSON.parse(localStorage.getItem(LOG_KEY)) || []; } catch (_) { return []; } }
function saveLog(l) { localStorage.setItem(LOG_KEY, JSON.stringify(l)); }
function isLogged(a) { return getLog().some((e) => e.hex === a.hex && sameDay(e.when, Date.now())); }
function addToLog(a) {
  if (isLogged(a)) return;
  const log = getLog();
  log.unshift({
    id: a.hex + '-' + Date.now(), hex: a.hex, callsign: a.flight || a.hex.toUpperCase(),
    reg: a.r || '', type: a.t || '', desc: a.desc || '', alt: a.alt_baro, category: a.category || '',
    lat: a.lat, lon: a.lon, when: Date.now()
  });
  saveLog(log);
}
function renderLogbook() {
  const log = getLog();
  const stats = document.getElementById('log-stats');
  const list = document.getElementById('log-list');
  const types = {};
  log.forEach((e) => { const k = e.desc || e.type; if (k) types[k] = (types[k] || 0) + 1; });
  const topType = Object.entries(types).sort((a, b) => b[1] - a[1])[0];
  const thisMonth = log.filter((e) => sameMonth(e.when, Date.now())).length;
  stats.innerHTML = `
    <div class="stat"><div class="n">${log.length}</div><div class="l">planes spotted</div></div>
    <div class="stat"><div class="n">${new Set(log.map((e) => e.reg || e.hex)).size}</div><div class="l">unique aircraft</div></div>
    <div class="stat"><div class="n">${thisMonth}</div><div class="l">this month</div></div>
    <div class="stat"><div class="n">${topType ? topType[1] : 0}×</div><div class="l">${topType ? esc(topType[0]).slice(0, 18) : 'top type'}</div></div>
  `;
  if (!log.length) { list.innerHTML = `<div class="empty">Your logbook is empty.<br>Tap a plane on the map, then "Add to logbook."</div>`; return; }
  list.innerHTML = log.map((e) => `
    <div class="row">
      <div class="rico">${EMOJI_OF_GROUP[CAT_OF_KEY[(e.category || '').toUpperCase()]] || '🛩'}</div>
      <div class="rmain"><div class="rt">${esc(e.callsign)}</div><div class="rs">${esc(e.desc || e.type || 'Aircraft')}${e.reg ? ' · ' + esc(e.reg) : ''} · ${fmtDate(e.when)}</div></div>
      <button class="del" data-id="${esc(e.id)}" aria-label="Delete">🗑</button>
    </div>`).join('');
  list.querySelectorAll('.del').forEach((b) => b.addEventListener('click', () => { saveLog(getLog().filter((e) => e.id !== b.dataset.id)); renderLogbook(); }));
}

/* ---------- pilot tools ---------- */
const NATO = { A: 'Alpha', B: 'Bravo', C: 'Charlie', D: 'Delta', E: 'Echo', F: 'Foxtrot', G: 'Golf', H: 'Hotel', I: 'India', J: 'Juliett', K: 'Kilo', L: 'Lima', M: 'Mike', N: 'November', O: 'Oscar', P: 'Papa', Q: 'Quebec', R: 'Romeo', S: 'Sierra', T: 'Tango', U: 'Uniform', V: 'Victor', W: 'Whiskey', X: 'X-ray', Y: 'Yankee', Z: 'Zulu', '0': 'Zero', '1': 'One', '2': 'Two', '3': 'Three', '4': 'Four', '5': 'Five', '6': 'Six', '7': 'Seven', '8': 'Eight', '9': 'Niner' };
function renderPhonetic() {
  const v = document.getElementById('phon-in').value.toUpperCase();
  document.getElementById('phon-out').innerHTML = [...v].filter((c) => NATO[c]).map((c) => `<span class="ph"><b>${c}</b> ${NATO[c]}</span>`).join('');
}
function renderNato() {
  document.getElementById('nato-ref').innerHTML = Object.entries(NATO).filter(([k]) => /[A-Z]/.test(k)).map(([k, v]) => `<div><b>${k}</b> ${v}</div>`).join('');
}

function decodeMetar() {
  const raw = document.getElementById('metar-in').value.trim().toUpperCase();
  const out = document.getElementById('metar-out');
  if (!raw) { out.innerHTML = ''; return; }
  const toks = raw.replace(/=$/, '').split(/\s+/).filter(Boolean);
  const lines = [];
  const add = (k, v) => lines.push(`<div class="mline"><div class="mk">${k}</div><div class="mv">${esc(v)}</div></div>`);
  let i = 0;
  if (toks[i] === 'METAR' || toks[i] === 'SPECI') i++;
  if (/^[A-Z]{4}$/.test(toks[i] || '')) add('Station', toks[i++]);
  const tm = (toks[i] || '').match(/^(\d{2})(\d{2})(\d{2})Z$/);
  if (tm) { add('Time', `Day ${tm[1]}, ${tm[2]}:${tm[3]} UTC (Zulu)`); i++; }
  if (toks[i] === 'AUTO' || toks[i] === 'COR') i++;
  const wind = (toks[i] || '').match(/^(\d{3}|VRB)(\d{2,3})(G(\d{2,3}))?(KT|MPS)$/);
  if (wind) {
    const dir = wind[1] === 'VRB' ? 'Variable' : `From ${parseInt(wind[1], 10)}°`;
    let s = `${dir} at ${parseInt(wind[2], 10)} kt`;
    if (wind[4]) s += `, gusting ${parseInt(wind[4], 10)} kt`;
    add('Wind', wind[2] === '00' && wind[1] !== 'VRB' ? 'Calm' : s); i++;
  }
  const vw = (toks[i] || '').match(/^(\d{3})V(\d{3})$/);
  if (vw) { add('Wind varies', `${parseInt(vw[1], 10)}° to ${parseInt(vw[2], 10)}°`); i++; }
  // visibility (allow fraction like "1 1/2SM")
  let visTok = toks[i] || '';
  if (/^\d$/.test(visTok) && /^\d\/\dSM$/.test(toks[i + 1] || '')) { visTok = visTok + ' ' + toks[i + 1]; i++; }
  const vm = visTok.match(/^(M)?(\d+(\s\d\/\d)?|\d\/\d)SM$/);
  if (vm) { add('Visibility', `${vm[1] ? 'less than ' : ''}${vm[2]} statute miles`); i++; }
  // weather + clouds + temp + altimeter
  const wxMap = { '-': 'light ', '+': 'heavy ', VC: 'nearby ', MI: 'shallow ', BC: 'patchy ', DR: 'drifting ', BL: 'blowing ', SH: 'showers ', TS: 'thunderstorm ', FZ: 'freezing ', RA: 'rain', SN: 'snow', DZ: 'drizzle', GR: 'hail', GS: 'small hail', PL: 'ice pellets', BR: 'mist', FG: 'fog', HZ: 'haze', FU: 'smoke', DU: 'dust', SA: 'sand', SQ: 'squalls', SG: 'snow grains', UP: 'unknown precip' };
  const covMap = { SKC: 'Sky clear', CLR: 'Sky clear', NSC: 'No significant cloud', NCD: 'No cloud detected', FEW: 'Few', SCT: 'Scattered', BKN: 'Broken', OVC: 'Overcast', VV: 'Vertical visibility' };
  const clouds = [];
  for (; i < toks.length; i++) {
    const t = toks[i];
    if (t === 'RMK') break;
    const cl = t.match(/^(FEW|SCT|BKN|OVC|VV)(\d{3})(CB|TCU)?$/);
    if (cl) { clouds.push(`${covMap[cl[1]]} at ${parseInt(cl[2], 10) * 100} ft${cl[3] === 'CB' ? ' (cumulonimbus)' : cl[3] === 'TCU' ? ' (towering cu)' : ''}`); continue; }
    if (covMap[t]) { clouds.push(covMap[t]); continue; }
    const td = t.match(/^(M?\d{2})\/(M?\d{2})$/);
    if (td) { add('Temperature', `${sTemp(td[1])}°C, dewpoint ${sTemp(td[2])}°C`); continue; }
    const al = t.match(/^A(\d{4})$/);
    if (al) { add('Altimeter', `${(parseInt(al[1], 10) / 100).toFixed(2)} inHg`); continue; }
    const q = t.match(/^Q(\d{4})$/);
    if (q) { add('Altimeter', `${parseInt(q[1], 10)} hPa`); continue; }
    const wx = t.match(/^([+-]|VC)?([A-Z]{2,6})$/);
    if (wx && /RA|SN|DZ|FG|BR|TS|HZ|GR|GS|PL|FU|DU|SA|SH|FZ/.test(t)) {
      let desc = (wxMap[wx[1]] || '');
      const codes = wx[2].match(/.{1,2}/g) || [];
      desc += codes.map((c) => wxMap[c] || c).join(' ');
      add('Weather', desc.trim()); continue;
    }
  }
  if (clouds.length) add('Sky', clouds.join(', '));
  const rmk = raw.indexOf('RMK');
  if (rmk > -1) add('Remarks', raw.slice(rmk + 4));
  out.innerHTML = lines.join('') || `<div class="empty">Couldn't parse that — check the format.</div>`;
}
function sTemp(s) { return s.startsWith('M') ? '-' + s.slice(1) : String(parseInt(s, 10)); }

/* ---------- helpers ---------- */
function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function distanceNm(la1, lo1, la2, lo2) {
  const R = 3440.065, toR = Math.PI / 180;
  const dLa = (la2 - la1) * toR, dLo = (lo2 - lo1) * toR;
  const a = Math.sin(dLa / 2) ** 2 + Math.cos(la1 * toR) * Math.cos(la2 * toR) * Math.sin(dLo / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
// Initial great-circle bearing from point 1 → point 2, degrees clockwise from true north.
function bearingTo(la1, lo1, la2, lo2) {
  const toR = Math.PI / 180, toD = 180 / Math.PI;
  const p1 = la1 * toR, p2 = la2 * toR, dl = (lo2 - lo1) * toR;
  const y = Math.sin(dl) * Math.cos(p2);
  const x = Math.cos(p1) * Math.sin(p2) - Math.sin(p1) * Math.cos(p2) * Math.cos(dl);
  return (Math.atan2(y, x) * toD + 360) % 360;
}
// Elevation angle (deg above horizon) of an aircraft given its distance (nm) and altitude (ft).
function elevationDeg(distNm, altFt) {
  const g = Math.max(distNm * 1852, 1), h = (typeof altFt === 'number' ? altFt : 0) * 0.3048;
  return Math.atan2(h, g) * 180 / Math.PI;
}
function sameDay(a, b) { const x = new Date(a), y = new Date(b); return x.toDateString() === y.toDateString(); }
function sameMonth(a, b) { const x = new Date(a), y = new Date(b); return x.getMonth() === y.getMonth() && x.getFullYear() === y.getFullYear(); }
function fmtDate(t) { return new Date(t).toLocaleDateString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }); }

/* ---------- filter sheet ---------- */
const filterSheet = document.getElementById('filter-sheet');
function countByGroup() {
  const c = {}; let mil = 0;
  lastAircraft.forEach((a) => { const g = groupOf(a); c[g] = (c[g] || 0) + 1; if (isMil(a)) mil++; });
  c.military = mil; return c;
}
function buildFilterSheet() {
  const counts = countByGroup();
  const chip = (key, label, emoji) => {
    const on = !filterOff.has(key);
    return `<button class="chip ${on ? 'on' : ''}" data-key="${key}"><span class="dot"></span>${emoji} ${label}<span class="cnt">${counts[key] || 0}</span></button>`;
  };
  filterSheet.innerHTML = `
    <div class="sheet-head">
      <div><h2>Show aircraft</h2><p class="sub">Tap a type to show or hide it</p></div>
      <button class="close" aria-label="Close">×</button>
    </div>
    <div class="chips">
      ${chip('military', 'Military', '🎖')}
      ${CAT_GROUPS.map((g) => chip(g.key, g.label, g.emoji)).join('')}
    </div>
    <div class="sheet-actions">
      <button class="btn secondary" id="flt-all">Show all</button>
      <button class="btn" id="flt-done">Done</button>
    </div>`;
  filterSheet.querySelector('.close').onclick = closeFilter;
  filterSheet.querySelector('#flt-done').onclick = closeFilter;
  filterSheet.querySelector('#flt-all').onclick = () => { filterOff.clear(); saveFilter(); applyFilter(); buildFilterSheet(); };
  filterSheet.querySelectorAll('.chip').forEach((c) => {
    c.onclick = () => {
      const k = c.dataset.key;
      if (filterOff.has(k)) filterOff.delete(k); else filterOff.add(k);
      saveFilter(); applyFilter(); buildFilterSheet();
    };
  });
}
function openFilter() { buildFilterSheet(); filterSheet.classList.remove('hidden'); }
function closeFilter() { filterSheet.classList.add('hidden'); }
function updateFilterPill() {
  const btn = document.getElementById('btn-filter');
  if (!btn) return;
  const n = filterOff.size;
  btn.classList.toggle('on', n > 0);
  btn.innerHTML = '⚑ Filter' + (n > 0 ? `<span class="badge">${n}</span>` : '');
}
function applyFilter() {
  updateFilterPill();
  if (lastAircraft.length) {
    renderMarkers(lastAircraft);
    const shown = lastAircraft.filter(passesFilter).length;
    setStatus(shown === lastAircraft.length ? `${lastAircraft.length} aircraft nearby` : `${shown} of ${lastAircraft.length} shown`);
  }
  if (document.getElementById('panel-overhead').classList.contains('is-active')) renderOverhead();
}

/* ---------- sky view: point your phone at the sky, see the plane ---------- */
const skyview = document.getElementById('skyview');
const HFOV = 28, VFOV = 22;   // half field-of-view (deg) mapped to half the screen
let skyHeading = 0, skyPitch = 30, skyHasSensor = false, skyRAF = null, skyLast = 0;
let skyFlip = (localStorage.getItem('skyward.arflip') !== '0');  // vertical orientation; default flipped (iPhone), toggle in-view
const skyEls = new Map();     // hex -> label element
function toggleSkyFlip() {
  skyFlip = !skyFlip;
  try { localStorage.setItem('skyward.arflip', skyFlip ? '1' : '0'); } catch (_) {}
  const b = document.getElementById('sky-flip'); if (b) b.classList.toggle('on', skyFlip);
  if (!skyview.classList.contains('hidden')) renderSky();
}

function openSky() {
  skyview.classList.remove('hidden');
  document.getElementById('sky-target').classList.add('hidden');
  document.getElementById('sky-hint').classList.remove('hidden');
  const fb = document.getElementById('sky-flip'); if (fb) fb.classList.toggle('on', skyFlip);
  enableMotion();
  skyLast = 0;
  skyRAF = requestAnimationFrame(skyLoop);
}
function closeSky() {
  skyview.classList.add('hidden');
  if (skyRAF) { cancelAnimationFrame(skyRAF); skyRAF = null; }
  window.removeEventListener('deviceorientation', onOrient, true);
  window.removeEventListener('deviceorientationabsolute', onOrient, true);
  skyEls.forEach((el) => el.remove()); skyEls.clear();
}
async function enableMotion() {
  try {
    const DOE = window.DeviceOrientationEvent;
    if (DOE && typeof DOE.requestPermission === 'function') {
      const r = await DOE.requestPermission();   // iOS 13+ gesture-gated permission
      if (r !== 'granted') { skyNoSensor(); return; }
    }
    window.addEventListener('deviceorientation', onOrient, true);
    if ('ondeviceorientationabsolute' in window) window.addEventListener('deviceorientationabsolute', onOrient, true);
  } catch (_) { skyNoSensor(); }
}
function skyNoSensor() {
  skyHasSensor = false;
  document.getElementById('sky-head').textContent = 'Compass unavailable — allow motion access';
}
function onOrient(e) {
  let h = null;
  if (typeof e.webkitCompassHeading === 'number') h = e.webkitCompassHeading;   // iOS true-north heading
  else if (e.alpha != null) { const so = (screen.orientation && screen.orientation.angle) || 0; h = (360 - e.alpha + so + 360) % 360; }
  if (h != null && !isNaN(h)) { skyHeading = h; skyHasSensor = true; }
  if (e.beta != null && !isNaN(e.beta)) skyPitch = Math.max(-10, Math.min(90, e.beta - 90));
}
function skyLoop(ts) {
  if (skyview.classList.contains('hidden')) return;
  if (ts - skyLast > 60) { skyLast = ts; renderSky(); }
  skyRAF = requestAnimationFrame(skyLoop);
}
function removeSkyEl(hex) { const el = skyEls.get(hex); if (el) { el.remove(); skyEls.delete(hex); } }
function compassLabel(h) { return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(h / 45) % 8]; }
function renderSky() {
  const field = document.getElementById('sky-field');
  const arPos = myGeo || mePos;   // bearings are relative to where you physically are
  const planes = lastAircraft.filter((a) => passesFilter(a) && a.alt_baro !== 'ground' && typeof a.lat === 'number');
  const live = new Set();
  let best = null, bestScore = 1e9;
  planes.forEach((a) => {
    const brg = bearingTo(arPos.lat, arPos.lon, a.lat, a.lon);
    const dh = ((brg - skyHeading + 540) % 360) - 180;     // horizontal offset, -180..180
    if (Math.abs(dh) > 85) { removeSkyEl(a.hex); return; }  // behind you — drop
    const dist = a._dst != null ? a._dst : distanceNm(arPos.lat, arPos.lon, a.lat, a.lon);
    const dv = elevationDeg(dist, a.alt_baro) - skyPitch;   // vertical offset from where you're aiming
    let xp = 50 + (dh / HFOV) * 50;
    let yp = 50 + (skyFlip ? 1 : -1) * (dv / VFOV) * 50;
    const off = xp < 3 || xp > 97 || yp < 4 || yp > 96;
    xp = Math.max(3, Math.min(97, xp));
    yp = Math.max(4, Math.min(96, yp));
    live.add(a.hex);
    let el = skyEls.get(a.hex);
    if (!el) {
      const hx = a.hex;
      el = document.createElement('div');
      el.className = 'sky-plane';
      el.addEventListener('click', () => { closeSky(); switchTab('map'); selectAircraft(hx); });
      field.appendChild(el);
      skyEls.set(hx, el);
    }
    el.style.left = xp + '%'; el.style.top = yp + '%'; el.style.opacity = off ? '0.4' : '1';
    const altTxt = typeof a.alt_baro === 'number' ? (Math.round(a.alt_baro / 100) * 100).toLocaleString() + ' ft' : '';
    el.innerHTML = `<div class="sp-ico">${isMil(a) ? '🛩' : '✈️'}</div><div class="sp-lbl">${esc(a.flight || a.hex.toUpperCase())}<span>${altTxt}</span></div>`;
    const score = Math.hypot(dh, dv);
    if (!off && score < bestScore) { bestScore = score; best = a; }
  });
  for (const [hex, el] of skyEls) { if (!live.has(hex)) { el.remove(); skyEls.delete(hex); } }
  renderSkyTicks();
  updateSkyTarget(best, planes.length);
}
function renderSkyTicks() {
  const ticks = document.getElementById('sky-ticks');
  const marks = [['N', 0], ['NE', 45], ['E', 90], ['SE', 135], ['S', 180], ['SW', 225], ['W', 270], ['NW', 315]];
  ticks.innerHTML = marks.map(([lbl, brg]) => {
    const dh = ((brg - skyHeading + 540) % 360) - 180;
    if (Math.abs(dh) > HFOV + 12) return '';
    const xp = 50 + (dh / HFOV) * 50;
    return `<div class="tk ${lbl.length === 1 ? 'card' : ''}" style="left:${xp}%">${lbl}</div>`;
  }).join('');
  document.getElementById('sky-head').textContent = skyHasSensor ? `Facing ${compassLabel(skyHeading)} · ${Math.round(skyHeading)}°` : 'Point at the sky';
}
function updateSkyTarget(best, total) {
  const card = document.getElementById('sky-target');
  const hint = document.getElementById('sky-hint');
  skyEls.forEach((el) => el.classList.remove('centered'));
  if (best) {
    const el = skyEls.get(best.hex); if (el) el.classList.add('centered');
    const a = best;
    const alt = typeof a.alt_baro === 'number' ? Math.round(a.alt_baro).toLocaleString() + ' ft' : '—';
    const dist = a._dst != null ? a._dst.toFixed(1) + ' nm' : '—';
    card.innerHTML = `
      <div class="st-cs">${esc(a.flight || a.hex.toUpperCase())}${isMil(a) ? '<span class="badge-mil">MIL</span>' : ''}</div>
      <div class="st-sub">${esc([a.desc, catName(a)].filter(Boolean).join(' · ')) || 'Aircraft'}</div>
      <div class="st-meta">
        <div><span>Altitude</span>${alt}</div>
        <div><span>Distance</span>${dist}</div>
        <div><span>Speed</span>${a.gs != null ? Math.round(a.gs) + ' kts' : '—'}</div>
      </div>`;
    card.classList.remove('hidden');
    card.onclick = () => { closeSky(); switchTab('map'); selectAircraft(a.hex); };
    hint.classList.add('hidden');
  } else {
    card.classList.add('hidden');
    hint.classList.remove('hidden');
    hint.innerHTML = total ? 'Pan around — aim the crosshair at a plane to lock on.' : 'No planes match your filters right now.<br>Adjust “⚑ Filter” on the map.';
  }
}

/* ---------- theme ---------- */
function accent() {
  return (getComputedStyle(document.documentElement).getPropertyValue('--accent') || '').trim() || '#b9a5ff';
}
function currentTheme() { try { return localStorage.getItem('skyward.theme') || 'lavender'; } catch (_) { return 'lavender'; } }
function applyTheme(key) {
  document.documentElement.dataset.theme = key;
  try { localStorage.setItem('skyward.theme', key); } catch (_) {}
  if (meCircle) meCircle.setStyle({ color: accent() });
}

/* ---------- scan radius ---------- */
function saveRadius() { try { localStorage.setItem('skyward.radius', String(RADIUS_NM)); } catch (_) {} }
function setRadius(nm) {
  if (!RADIUS_OPTIONS.includes(nm)) return;
  RADIUS_NM = nm; saveRadius();
  if (meCircle) meCircle.setRadius(nm * 1852);
  startTracking();
}

/* ---------- map style (base tiles) ---------- */
const MAP_STYLES = {
  dark:      { label: 'Dark',      url: 'https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png',  opts: { subdomains: 'abcd', maxZoom: 19, attribution: '&copy; OpenStreetMap &copy; CARTO · airplanes.live' } },
  light:     { label: 'Light',     url: 'https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png', opts: { subdomains: 'abcd', maxZoom: 19, attribution: '&copy; OpenStreetMap &copy; CARTO · airplanes.live' } },
  satellite: { label: 'Satellite', url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', opts: { maxZoom: 19, attribution: 'Imagery &copy; Esri · airplanes.live' } },
};
function currentMapStyle() { const s = localStorage.getItem('skyward.mapstyle'); return MAP_STYLES[s] ? s : 'dark'; }
let _appliedStyle = null;   // what's actually on screen (ride mode swaps to satellite without saving)
function applyMapStyle(key, persist = true) {
  if (!MAP_STYLES[key]) key = 'dark';
  if (persist) { try { localStorage.setItem('skyward.mapstyle', key); } catch (_) {} }
  if (_appliedStyle === key && _baseLayer) { document.documentElement.dataset.map = key; return; }
  const s = MAP_STYLES[key];
  const layer = L.tileLayer(s.url, s.opts);
  if (map) { layer.addTo(map); if (_baseLayer) map.removeLayer(_baseLayer); }
  _baseLayer = layer;
  _appliedStyle = key;
  document.documentElement.dataset.map = key;
}

/* ---------- personalization: home field + owner name ---------- */
function saveHome() { try { localStorage.setItem('skyward.home', JSON.stringify(HOME)); } catch (_) {} }
function ownerName() { try { return localStorage.getItem('skyward.name') || ''; } catch (_) { return ''; } }
function setOwnerName(n) { try { localStorage.setItem('skyward.name', n); } catch (_) {} applyPersonalization(); }
function applyPersonalization() {
  const n = ownerName();
  const logSub = document.querySelector('#panel-log .panel-head .sub');
  if (logSub) logSub.textContent = n ? `${n}'s spotting journal` : 'Your spotting journal';
  const wxSub = document.getElementById('wx-sub');
  if (wxSub) wxSub.textContent = `${HOME.name}${HOME.icao ? ' · ' + HOME.icao : ''}`;
  const about = document.getElementById('pilot-about');
  if (about) about.textContent = `Home field: ${HOME.name}${HOME.icao ? ' (' + HOME.icao + ')' : ''} · data from airplanes.live, hexdb.io & weather.gov · your logbook stays on this device.`;
}

/* ---------- airport + place lookup ---------- */
async function lookupAirport(kind, code) {
  try {
    const r = await fetch(`https://hexdb.io/api/v1/airport/${kind}/${encodeURIComponent(code)}`);
    if (!r.ok) return null;
    const j = await r.json();
    if (typeof j.latitude !== 'number' || typeof j.longitude !== 'number') return null;
    return { label: j.airport || code, sub: [j.icao, j.iata].filter(Boolean).join(' · '), lat: j.latitude, lon: j.longitude, icao: j.icao || '', iata: j.iata || '', isAirport: true };
  } catch (_) { return null; }
}
function shortPlace(name) { return (name || '').split(',').slice(0, 3).join(',').trim(); }

/* ---------- location search ---------- */
let searchTimer = null;
function onSearchInput() {
  const q = document.getElementById('search-in').value.trim();
  document.getElementById('search-clear').classList.toggle('hidden', !q);
  clearTimeout(searchTimer);
  if (q.length < 2) { hideSearchResults(); return; }
  searchTimer = setTimeout(() => runSearch(q), 350);
}
async function runSearch(q) {
  if (!q || q.length < 2) return;
  const box = document.getElementById('search-results');
  box.classList.remove('hidden');
  box.innerHTML = '<div class="sr-msg">Searching…</div>';
  const results = [];
  const code = q.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (/^[A-Z]{4}$/.test(code)) { const a = await lookupAirport('icao', code); if (a) results.push(a); }
  else if (/^[A-Z]{3}$/.test(code)) { const a = await lookupAirport('iata', code); if (a) results.push(a); }
  // flight number / callsign / registration (anything with a digit)
  if (/\d/.test(code) && code.length >= 3 && code.length <= 8) {
    try {
      const [cs, rg] = await Promise.all([
        fetch(`https://api.airplanes.live/v2/callsign/${encodeURIComponent(code)}`).then((r) => r.ok ? r.json() : null).catch(() => null),
        fetch(`https://api.airplanes.live/v2/reg/${encodeURIComponent(code)}`).then((r) => r.ok ? r.json() : null).catch(() => null),
      ]);
      const seenHex = new Set();
      [...((cs && cs.ac) || []), ...((rg && rg.ac) || [])].forEach((p) => {
        if (seenHex.has(p.hex) || typeof p.lat !== 'number' || typeof p.lon !== 'number') return;
        seenHex.add(p.hex);
        p.flight = (p.flight || '').trim();
        results.push({ isPlane: true, ac: p, label: p.flight || p.r || p.hex.toUpperCase(), sub: [p.desc || p.t, p.r].filter(Boolean).join(' · ') || 'aircraft', lat: p.lat, lon: p.lon });
      });
    } catch (_) {}
  }
  try {
    const r = await fetch(`https://nominatim.openstreetmap.org/search?format=jsonv2&limit=6&q=${encodeURIComponent(q)}`, { headers: { 'Accept': 'application/json' } });
    if (r.ok) {
      const seen = new Set(results.map((x) => x.lat.toFixed(2) + ',' + x.lon.toFixed(2)));
      (await r.json()).forEach((p) => {
        const lat = parseFloat(p.lat), lon = parseFloat(p.lon);
        const k = lat.toFixed(2) + ',' + lon.toFixed(2);
        if (isNaN(lat) || isNaN(lon) || seen.has(k)) return;
        seen.add(k);
        results.push({ label: shortPlace(p.name || p.display_name), sub: p.type || 'place', lat, lon });
      });
    }
  } catch (_) {}
  renderSearchResults(results);
}
function renderSearchResults(results) {
  const box = document.getElementById('search-results');
  if (!results.length) { box.innerHTML = '<div class="sr-msg">No matches.</div>'; return; }
  box.innerHTML = results.map((r, i) =>
    `<button class="sr-item" data-i="${i}"><span class="sr-ico">${r.isPlane ? '✈️' : (r.isAirport ? '🛫' : '📍')}</span><span class="sr-main"><span class="sr-t">${esc(r.label)}</span><span class="sr-s">${esc(r.sub || '')}</span></span></button>`
  ).join('');
  box.querySelectorAll('.sr-item').forEach((b) => b.onclick = () => { const r = results[+b.dataset.i]; if (r.isPlane) goToPlane(r.ac); else goTo(r.lat, r.lon, r.label); });
}
function hideSearchResults() { const b = document.getElementById('search-results'); if (b) b.classList.add('hidden'); }
function clearSearch() {
  const el = document.getElementById('search-in'); if (el) el.value = '';
  document.getElementById('search-clear').classList.add('hidden');
  hideSearchResults();
}

/* ---------- go to a place and scan there ---------- */
function goTo(lat, lon, label) {
  mePos = { lat, lon };
  programmaticMove = true;
  map.setView([lat, lon], 10);
  meMarker.setLatLng([lat, lon]); meCircle.setLatLng([lat, lon]);
  hideSearchResults(); hideRescan();
  const el = document.getElementById('search-in'); if (el) el.blur();
  if (label) setStatus(`Scanning ${label}`);
  startTracking();
}

// Jump to a specific aircraft found by flight/registration search, select it, and follow it.
function goToPlane(p) {
  mePos = { lat: p.lat, lon: p.lon };
  programmaticMove = true;
  map.setView([p.lat, p.lon], 10);
  meMarker.setLatLng([p.lat, p.lon]); meCircle.setLatLng([p.lat, p.lon]);
  hideSearchResults(); hideRescan();
  const el = document.getElementById('search-in'); if (el) el.blur();
  p._dst = distanceNm(mePos.lat, mePos.lon, p.lat, p.lon);
  const idx = lastAircraft.findIndex((x) => x.hex === p.hex);
  if (idx >= 0) lastAircraft[idx] = p; else lastAircraft.unshift(p);
  renderMarkers(lastAircraft);
  selectedHex = p.hex; followHex = p.hex;
  fillDetail(p, true);
  setStatus(`Following ${p.flight || p.r || p.hex.toUpperCase()}`);
  startTracking();
}

/* ============================================================
   RIDE-ALONG — hop aboard a flight and glide over the satellite
   view with it until it lands. Other traffic becomes distant
   dots you can tap (and hop onto).
   ============================================================ */
let ride = null;   // { hex, fix, pos, prevStyle, prevPos, zoom, raf, lastPan, landedT, startT, startPos }
const RIDE_POLL_MS = 6000;

function rideZoomFor(alt) {
  if (typeof alt !== 'number') return 11;
  if (alt > 20000) return 10;
  if (alt > 8000) return 11;
  return 12;
}

function startRide(hex) {
  const a = lastAircraft.find((x) => x.hex === hex);
  if (!a) { toast('That aircraft just went out of view'); return; }
  const prev = ride
    ? { style: ride.prevStyle, pos: ride.prevPos }   // hopping between planes — keep the original return point
    : { style: currentMapStyle(), pos: { ...mePos } };
  const wasRiding = !!ride;
  if (ride && ride.raf) cancelAnimationFrame(ride.raf);
  ride = {
    hex,
    fix: { lat: a.lat, lon: a.lon, t: Date.now(), gs: a.gs || 0, track: (a.track != null ? a.track : 0), alt: a.alt_baro },
    pos: { lat: a.lat, lon: a.lon },
    prevStyle: prev.style, prevPos: prev.pos,
    zoom: rideZoomFor(a.alt_baro),
    raf: null, lastPan: 0, landedT: 0, startT: Date.now(), startPos: { lat: a.lat, lon: a.lon },
  };
  selectedHex = hex; followHex = null;
  document.getElementById('detail').classList.add('hidden');
  hideHop(); showRideStatus(null);
  if (!wasRiding) {
    switchTab('map');
    document.getElementById('panel-map').classList.add('ride-on');
    map.dragging.disable();
    meCircle.setStyle({ opacity: 0, fillOpacity: 0 });
  }
  if (_appliedStyle !== 'satellite') applyMapStyle('satellite', false);
  programmaticMove = true;
  map.setView([a.lat, a.lon], ride.zoom, { animate: wasRiding });
  renderMarkers(lastAircraft);
  updateRideHud(a);
  loadRidePhoto(a);
  enrichAircraft(a);
  startTracking();
  ride.raf = requestAnimationFrame(rideTick);
  toast(`Riding along with ${a.flight || a.hex.toUpperCase()} — until touchdown ✈`);
}

function endRide(silent) {
  if (!ride) return;
  const r = ride; ride = null;
  if (r.raf) cancelAnimationFrame(r.raf);
  document.getElementById('panel-map').classList.remove('ride-on');
  hideHop(); showRideStatus(null);
  map.dragging.enable();
  applyMapStyle(r.prevStyle, false);
  meCircle.setStyle({ color: accent(), opacity: 0.25, fillOpacity: 0.03 });
  mePos = { ...r.prevPos };
  meMarker.setLatLng([mePos.lat, mePos.lon]); meCircle.setLatLng([mePos.lat, mePos.lon]);
  selectedHex = null;
  programmaticMove = true;
  map.setView([mePos.lat, mePos.lon], 9);
  renderMarkers(lastAircraft);
  startTracking();
  if (!silent) toast('Ride ended');
}

// Dead-reckon from the last fix (speed + track) so the camera glides
// smoothly between polls instead of jumping every few seconds.
function rideTick() {
  if (!ride) return;
  const now = Date.now();
  const f = ride.fix;
  const ageS = (now - f.t) / 1000;
  let lat = f.lat, lon = f.lon;
  if (!ride.landedT && typeof f.gs === 'number' && f.gs > 30 && f.alt !== 'ground') {
    const d = f.gs * 0.514444 * Math.min(ageS, 30);   // metres since the fix, capped at 30 s of guessing
    const tr = (f.track || 0) * Math.PI / 180;
    lat += (d * Math.cos(tr)) / 111320;
    lon += (d * Math.sin(tr)) / (111320 * Math.max(0.2, Math.cos(f.lat * Math.PI / 180)));
  }
  ride.pos = { lat, lon };
  if (!_mapZooming && now - ride.lastPan > 120) {
    ride.lastPan = now;
    programmaticMove = true;
    map.setView([lat, lon], map.getZoom(), { animate: false });
    const m = markers.get(ride.hex);
    if (m) m.setLatLng([lat, lon]);
  }
  if (!ride.landedT) {
    if (ageS > 180) { endRide(true); toast('Signal lost — ride ended'); return; }
    if (ageS > 45) showRideStatus('📡 Signal faded — waiting for the next position…');
  }
  ride.raf = requestAnimationFrame(rideTick);
}

function ridePhase(a) {
  if (a.alt_baro === 'ground') return 'Landed';
  const vs = a.baro_rate || 0;
  const alt = typeof a.alt_baro === 'number' ? a.alt_baro : null;
  if (alt != null && alt < 3500 && vs < -200) return 'Approach';
  if (vs < -400) return 'Descending';
  if (vs > 400) return 'Climbing';
  return 'Cruising';
}

function updateRideHud(a) {
  document.getElementById('ride-cs').textContent = a.flight || a.hex.toUpperCase();
  document.getElementById('ride-sub').textContent = [a.desc || a.t, a.r, a.ownOp].filter(Boolean).join(' · ') || catName(a);
  document.getElementById('ride-alt').textContent = a.alt_baro === 'ground' ? 'Ground' : (typeof a.alt_baro === 'number' ? Math.round(a.alt_baro).toLocaleString() + ' ft' : '—');
  document.getElementById('ride-spd').textContent = a.gs != null ? Math.round(a.gs) + ' kt' : '—';
  const vs = a.baro_rate;
  document.getElementById('ride-vs').textContent = (vs != null && Math.abs(vs) > 100) ? ((vs > 0 ? '↑ ' : '↓ ') + Math.abs(Math.round(vs)).toLocaleString()) : 'level';
  document.getElementById('ride-hdg').textContent = a.track != null ? Math.round(a.track) + '°' : '—';
  document.getElementById('ride-phase').textContent = ridePhase(a);
}

function showRideStatus(html) {
  const el = document.getElementById('ride-status');
  if (!el) return;
  if (!html) { el.classList.add('hidden'); el.innerHTML = ''; return; }
  el.innerHTML = html;
  el.classList.remove('hidden');
}

function onRideLanded(a) {
  ride.landedT = Date.now();
  const mins = Math.max(1, Math.round((ride.landedT - ride.startT) / 60000));
  const nm = distanceNm(ride.startPos.lat, ride.startPos.lon, a.lat, a.lon);
  updateRideHud(a);
  showRideStatus(`🛬 <b>${esc(a.flight || a.hex.toUpperCase())} has landed.</b><br>You rode along ${nm.toFixed(0)} nm over ${mins} min.`);
  setTimeout(() => { if (ride && ride.landedT) { endRide(true); toast('Ride complete — welcome back 🛬'); } }, 12000);
}

async function loadRidePhoto(a) {
  const box = document.getElementById('ride-photo');
  if (!box) return;
  box.classList.add('hidden'); box.innerHTML = '';
  const ph = await getPhoto(a);
  if (!ph || !ride || ride.hex !== a.hex) return;
  box.innerHTML = `<img src="${esc(ph.src)}" alt="" />`;
  box.onclick = () => { if (ph.link) window.open(ph.link, '_blank', 'noopener'); };
  box.classList.remove('hidden');
}

/* tap a distant dot — peek at who it is, hop aboard if you like */
function showHopCard(hex) {
  const a = lastAircraft.find((x) => x.hex === hex);
  if (!a) return;
  const box = document.getElementById('ride-hop');
  const alt = a.alt_baro === 'ground' ? 'on the ground' : (typeof a.alt_baro === 'number' ? Math.round(a.alt_baro).toLocaleString() + ' ft' : '');
  const d = (ride && ride.pos) ? distanceNm(ride.pos.lat, ride.pos.lon, a.lat, a.lon) : null;
  box.innerHTML = `
    <div class="hop-main">
      <div class="hop-cs">${groupEmoji(a)} ${esc(a.flight || a.hex.toUpperCase())}${isMil(a) ? '<span class="badge-mil">MIL</span>' : ''}</div>
      <div class="hop-sub">${esc(a.desc || a.t || catName(a))}${alt ? ' · ' + alt : ''}${d != null ? ' · ' + d.toFixed(0) + ' nm away' : ''}</div>
    </div>
    ${a.alt_baro !== 'ground' ? '<button class="btn hop-btn" id="hop-go">Hop on</button>' : ''}
    <button class="hop-x" aria-label="Close">×</button>`;
  box.classList.remove('hidden');
  const go = box.querySelector('#hop-go');
  if (go) go.onclick = () => startRide(a.hex);
  box.querySelector('.hop-x').onclick = hideHop;
  enrichAircraft(a);
}
function hideHop() { const b = document.getElementById('ride-hop'); if (b) b.classList.add('hidden'); }

/* ---------- "search this area" after a manual pan ---------- */
function showRescan() { document.getElementById('btn-rescan').classList.remove('hidden'); }
function hideRescan() { document.getElementById('btn-rescan').classList.add('hidden'); }
function onMapMoveEnd() {
  if (ride) { programmaticMove = false; return; }   // the ride camera moves the map constantly
  if (programmaticMove) { programmaticMove = false; return; }
  if (followHex) {   // a manual pan means "stop following"
    followHex = null;
    if (selectedHex) { const a = lastAircraft.find((x) => x.hex === selectedHex); if (a) fillDetail(a, false); }
  }
  const c = map.getCenter();
  if (distanceNm(c.lat, c.lng, mePos.lat, mePos.lon) > 8) showRescan(); else hideRescan();
}
function rescanHere() {
  const c = map.getCenter();
  mePos = { lat: c.lat, lon: c.lng };
  meMarker.setLatLng(c); meCircle.setLatLng(c);
  hideRescan();
  startTracking();
}
function onMapClick() { if (ride) { hideHop(); return; } hideDetail(); hideSearchResults(); }

/* ---------- settings panel (a tab) ---------- */
function buildSettings() {
  const body = document.getElementById('settings-body');
  if (!body) return;
  const theme = currentTheme();
  const mstyle = currentMapStyle();
  body.innerHTML = `
    <div class="set-group">
      <div class="set-label">Scan radius</div>
      <div class="chip-row">
        ${RADIUS_OPTIONS.map((n) => `<button class="pick ${n === RADIUS_NM ? 'on' : ''}" data-radius="${n}">${n} nm</button>`).join('')}
      </div>
      <div class="set-hint">How far out to pull live aircraft. Bigger reaches farther; smaller refreshes a touch faster.</div>
    </div>
    <div class="set-group">
      <div class="set-label">Home airport</div>
      <div class="set-row">
        <input id="set-home" type="text" placeholder="ICAO or IATA — KDTW / DTW" value="${esc(HOME.icao || '')}" autocapitalize="characters" autocomplete="off" spellcheck="false" />
        <button class="btn" id="set-home-btn">Set</button>
      </div>
      <div class="set-hint">Now: ${esc(HOME.name)}${HOME.icao ? ' (' + esc(HOME.icao) + ')' : ''}. Sets the weather station and startup view.</div>
    </div>
    <div class="set-group">
      <div class="set-label">Map style</div>
      <div class="chip-row">
        ${Object.entries(MAP_STYLES).map(([k, s]) => `<button class="pick ${k === mstyle ? 'on' : ''}" data-map="${k}">${s.label}</button>`).join('')}
      </div>
    </div>
    <div class="set-group">
      <div class="set-label">Theme</div>
      <div class="theme-grid">
        ${THEMES.map((t) => `<button class="swatch ${t.key === theme ? 'on' : ''}" data-swatch="${t.key}"><span class="sw-dot"></span>${t.label}</button>`).join('')}
      </div>
    </div>
    <div class="set-group">
      <div class="set-label">Your name <span class="opt">optional</span></div>
      <input id="set-name" type="text" placeholder="Personalizes your logbook" value="${esc(ownerName())}" autocomplete="off" />
    </div>
    <div class="set-about"><b>No ads · no account · no subscription · works offline.</b><br>Live aircraft from airplanes.live · routes &amp; airports from hexdb.io · weather from weather.gov · search from OpenStreetMap. Your logbook never leaves this device.</div>
  `;
  body.querySelectorAll('[data-radius]').forEach((b) => b.onclick = () => { setRadius(+b.dataset.radius); buildSettings(); });
  body.querySelectorAll('[data-map]').forEach((b) => b.onclick = () => { applyMapStyle(b.dataset.map); buildSettings(); });
  body.querySelectorAll('.swatch').forEach((s) => s.onclick = () => { applyTheme(s.dataset.swatch); buildSettings(); });
  body.querySelector('#set-home-btn').onclick = setHomeFromInput;
  body.querySelector('#set-home').addEventListener('keydown', (e) => { if (e.key === 'Enter') setHomeFromInput(); });
  const nameEl = body.querySelector('#set-name');
  nameEl.addEventListener('input', () => setOwnerName(nameEl.value.trim()));
}
async function setHomeFromInput() {
  const el = document.getElementById('set-home');
  const code = (el.value || '').trim().toUpperCase();
  if (!code) return;
  el.disabled = true;
  const a = await lookupAirport(code.length === 3 ? 'iata' : 'icao', code);
  el.disabled = false;
  if (!a) { toast('Airport not found — try an ICAO like KDTW'); return; }
  HOME = { name: a.label, icao: a.icao || code, lat: a.lat, lon: a.lon };
  saveHome();
  wxCache = { t: 0, html: '' };
  applyPersonalization();
  if (document.getElementById('panel-wx').classList.contains('is-active')) loadWeather();
  toast(`Home set to ${HOME.name}`);
  buildSettings();
}

/* ---------- toast ---------- */
let toastTimer = null;
function toast(msg) {
  let t = document.getElementById('toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; document.body.appendChild(t); }
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2400);
}

/* ---------- boot ---------- */
function startTracking() {
  if (pollTimer) clearInterval(pollTimer);
  poll();
  pollTimer = setInterval(poll, ride ? RIDE_POLL_MS : POLL_MS);
}
document.getElementById('btn-locate').addEventListener('click', locate);
function locate() {
  setStatus('Locating…');
  if (!navigator.geolocation) { setStatus(`Showing ${HOME.name}`); startTracking(); return; }
  navigator.geolocation.getCurrentPosition(
    (p) => {
      myGeo = { lat: p.coords.latitude, lon: p.coords.longitude };
      mePos = { ...myGeo };
      if (map) { programmaticMove = true; map.setView([mePos.lat, mePos.lon], 9); meMarker.setLatLng([mePos.lat, mePos.lon]); meCircle.setLatLng([mePos.lat, mePos.lon]); }
      hideRescan();
      startTracking();
    },
    () => { setStatus(`Location off — showing ${HOME.name}`); startTracking(); },
    { enableHighAccuracy: false, timeout: 8000, maximumAge: 60000 }
  );
}

document.getElementById('phon-in').addEventListener('input', renderPhonetic);
document.getElementById('metar-btn').addEventListener('click', decodeMetar);
document.getElementById('btn-filter').addEventListener('click', openFilter);
document.getElementById('btn-sky').addEventListener('click', openSky);
document.getElementById('sky-close').addEventListener('click', closeSky);
document.getElementById('sky-flip').addEventListener('click', toggleSkyFlip);
document.getElementById('btn-rescan').addEventListener('click', rescanHere);
document.getElementById('ride-exit').addEventListener('click', () => endRide());
document.getElementById('search-in').addEventListener('input', onSearchInput);
document.getElementById('search-in').addEventListener('keydown', (e) => { if (e.key === 'Enter') { clearTimeout(searchTimer); runSearch(e.target.value.trim()); } });
document.getElementById('search-clear').addEventListener('click', clearSearch);
document.querySelectorAll('#log-seg .seg').forEach((b) => b.addEventListener('click', () => setLogView(b.dataset.view)));

applyTheme(currentTheme());
initMap();
applyPersonalization();
renderNato();
updateFilterPill();
locate();

if ('serviceWorker' in navigator) {
  window.addEventListener('load', () => navigator.serviceWorker.register('sw.js').catch(() => {}));
}

/* ---------- weather (NWS api.weather.gov — CORS-friendly, no key) ---------- */
let wxCache = { t: 0, html: '' };
async function loadWeather() {
  const body = document.getElementById('wx-body');
  if (wxCache.html && (Date.now() - wxCache.t) < 10 * 60 * 1000) { body.innerHTML = wxCache.html; return; }
  body.innerHTML = '<div class="empty">Loading conditions…</div>';
  try {
    const obsRes = await fetch(`https://api.weather.gov/stations/${HOME.icao}/observations/latest`, { headers: { 'Accept': 'application/geo+json' } });
    if (!obsRes.ok) throw new Error('obs ' + obsRes.status);
    const o = (await obsRes.json()).properties;
    let periods = [];
    try {
      const pts = await (await fetch(`https://api.weather.gov/points/${HOME.lat.toFixed(4)},${HOME.lon.toFixed(4)}`)).json();
      const fc = await (await fetch(pts.properties.forecast)).json();
      periods = (fc.properties.periods || []).slice(0, 4);
    } catch (_) {}
    const html = renderWeather(o, periods);
    wxCache = { t: Date.now(), html };
    body.innerHTML = html;
  } catch (e) {
    body.innerHTML = '<div class="empty">Weather unavailable right now.<br>Check the connection and try again.</div>';
  }
}
function cToF(c) { return c == null ? null : Math.round(c * 9 / 5 + 32); }
function wxEmoji(txt) {
  const t = (txt || '').toLowerCase();
  if (t.includes('thunder')) return '⛈';
  if (t.includes('snow') || t.includes('sleet')) return '🌨';
  if (t.includes('rain') || t.includes('shower') || t.includes('drizzle')) return '🌧';
  if (t.includes('fog') || t.includes('haze') || t.includes('mist')) return '🌫';
  if (t.includes('overcast') || t.includes('cloudy')) return '☁️';
  if (t.includes('partly') || t.includes('few') || t.includes('mostly cloudy')) return '⛅';
  if (t.includes('clear') || t.includes('sunny') || t.includes('fair')) return '☀️';
  return '🌤';
}
function ceilingFt(o) {
  const cl = o.cloudLayers || [];
  let c = null;
  for (const l of cl) {
    if ((l.amount === 'BKN' || l.amount === 'OVC') && l.base && l.base.value != null) {
      const ft = l.base.value / 0.3048;
      if (c == null || ft < c) c = ft;
    }
  }
  return c;
}
function flightCategory(vis, ceil) {
  if (vis == null && ceil == null) return '—';
  if ((ceil != null && ceil < 500) || (vis != null && vis < 1)) return 'LIFR';
  if ((ceil != null && ceil < 1000) || (vis != null && vis < 3)) return 'IFR';
  if ((ceil != null && ceil <= 3000) || (vis != null && vis <= 5)) return 'MVFR';
  return 'VFR';
}
function renderWeather(o, periods) {
  const v = (x) => (x && x.value != null) ? x.value : null;
  const tempC = v(o.temperature), tempF = cToF(tempC);
  const dewC = v(o.dewpoint);
  const windKt = v(o.windSpeed) != null ? Math.round(v(o.windSpeed) / 1.852) : null;
  const windDir = v(o.windDirection);
  const gustKt = v(o.windGust) != null ? Math.round(v(o.windGust) / 1.852) : null;
  const visSM = v(o.visibility) != null ? (v(o.visibility) / 1609.34) : null;
  const baroInHg = v(o.barometricPressure) != null ? (v(o.barometricPressure) / 3386.39) : null;
  const rh = v(o.relativeHumidity);
  const cond = o.textDescription || 'Conditions';
  const ceil = ceilingFt(o);
  const windStr = windKt == null ? '—' : (windKt === 0 ? 'Calm' : `${windDir != null ? Math.round(windDir) + '° ' : ''}${windKt} kt${gustKt ? ' G' + gustKt : ''}`);
  let html = `
    <div class="wx-now">
      <div class="ico">${wxEmoji(cond)}</div>
      <div class="temp">${tempF != null ? tempF : '—'}<small>°F</small></div>
      <div class="cond">${esc(cond)}${tempC != null ? ' · ' + Math.round(tempC) + '°C' : ''}</div>
      <div class="updated">${esc(HOME.name)}${HOME.icao ? ' (' + esc(HOME.icao) + ')' : ''}${o.timestamp ? ' · ' + new Date(o.timestamp).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : ''}</div>
    </div>
    <div class="wx-grid">
      <div class="cell"><div class="k">Wind</div><div class="v">${windStr}</div></div>
      <div class="cell"><div class="k">Visibility</div><div class="v">${visSM != null ? (visSM >= 10 ? '10+' : visSM.toFixed(1)) + ' mi' : '—'}</div></div>
      <div class="cell"><div class="k">Altimeter</div><div class="v">${baroInHg != null ? baroInHg.toFixed(2) + ' inHg' : '—'}</div></div>
      <div class="cell"><div class="k">Dewpoint</div><div class="v">${dewC != null ? cToF(dewC) + '°F' : '—'}</div></div>
      <div class="cell"><div class="k">Humidity</div><div class="v">${rh != null ? Math.round(rh) + '%' : '—'}</div></div>
      <div class="cell"><div class="k">Flight rules</div><div class="v">${flightCategory(visSM, ceil)}</div></div>
    </div>`;
  if (periods && periods.length) {
    html += `<div class="wx-h2">Forecast</div><div class="wx-fc">` + periods.map((p) =>
      `<div class="fc"><div class="n">${esc(p.name)}</div><div class="t">${p.temperature}°${esc(p.temperatureUnit || 'F')}</div><div class="s">${esc(p.shortForecast || '')}<br>${esc((p.windSpeed || '') + ' ' + (p.windDirection || ''))}</div></div>`
    ).join('') + `</div>`;
  }
  if (o.rawMessage) html += `<div class="wx-h2">Raw METAR</div><div class="wx-raw">${esc(o.rawMessage)}</div>`;
  return html;
}
