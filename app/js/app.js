import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

/* ==========================================================================
   Helpers
   ========================================================================== */
const $ = (s, root = document) => root.querySelector(s);
const $$ = (s, root = document) => Array.from(root.querySelectorAll(s));
const clone = (o) => JSON.parse(JSON.stringify(o));
const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmtInt = (n) => Number(n || 0).toLocaleString('en-US');
const fmt1 = (n) => (Math.round(Number(n) * 10) / 10).toFixed(1);
const encPath = (rel) => '/files/' + String(rel).split('/').map(encodeURIComponent).join('/');
// suffix shown in animation pickers: synchronized multi-part actions and 2-frame instant state swaps
const animOptTag = (a) => `${a && a.syncWith && a.syncWith.length ? '（组合）' : ''}${a && a.frames && a.frames <= 3 ? '（瞬时切换）' : ''}`;

// Smooth soft shadows: swap three.js' fixed 17-tap PCF pattern (which shows blocky / dotted
// penumbrae at large radii) for a per-pixel rotated 16-tap Vogel disk. Same cost, far smoother
// gradients, and no block patterns when the shadow radius grows. Only runs once per page.
let _softShadowInstalled = false;
function installSoftShadowChunk() {
  if (_softShadowInstalled) return;
  _softShadowInstalled = true;
  const token = '#if defined( SHADOWMAP_TYPE_PCF )';
  const next = '#elif defined( SHADOWMAP_TYPE_PCF_SOFT )';
  const src = THREE.ShaderChunk.shadowmap_pars_fragment;
  const a = src.indexOf(token), b = src.indexOf(next);
  if (a < 0 || b < 0 || b <= a) return;
  const block = [
    token,
    '\t\t\tvec2 texelSize = vec2( 1.0 ) / shadowMapSize;',
    '\t\t\tfloat pcfRadius = max( 1.0, shadowRadius );',
    '\t\t\tfloat pcfRot = 6.2831853 * fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) );',
    '\t\t\tfloat pcfSum = 0.0;',
    '\t\t\tfor ( int i = 0; i < 16; i ++ ) {',
    '\t\t\t\tfloat fi = float( i );',
    '\t\t\t\tfloat ang = fi * 2.39996323 + pcfRot;',
    '\t\t\t\tfloat rr = sqrt( ( fi + 0.5 ) / 16.0 );',
    '\t\t\t\tvec2 off = vec2( cos( ang ), sin( ang ) ) * rr * pcfRadius * texelSize;',
    '\t\t\t\tpcfSum += texture2DCompare( shadowMap, shadowCoord.xy + off, shadowCoord.z );',
    '\t\t\t}',
    '\t\t\tshadow = pcfSum * 0.0625;',
    '',
  ].join('\n');
  THREE.ShaderChunk.shadowmap_pars_fragment = src.slice(0, a) + block + src.slice(b);
}

async function api(url, opts = {}) {
  const { timeout, ...rest } = opts || {};
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), Number(timeout) > 0 ? Number(timeout) : 120000);
  try {
    const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...rest, signal: rest.signal || ctl.signal });
    let data = null;
    try { data = await res.json(); } catch (e) { data = null; }
    if (!res.ok) throw new Error((data && data.error) || `请求失败 (${res.status})`);
    return data;
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('请求超时，请检查命令行窗口中的本地服务');
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $('#toastWrap').appendChild(el);
  setTimeout(() => { el.style.transition = 'opacity .3s'; el.style.opacity = '0'; setTimeout(() => el.remove(), 320); }, 2600);
}

/* ==========================================================================
   State
   ========================================================================== */
const S = {
  cars: [], manifest: null, carId: null, cfg: null, presets: [],
  tab: 'parts', presetId: null, presetName: '', viewer: null,
  exportJob: null, exportLabel: '', pollTimer: null, rebuildSeq: 0, rebuildTimer: null,
  availableAnims: [], currentAnimId: '',
  scene: null, scenePresets: [], settingsOpen: false, doors: { L: false, R: false }, toggles: { roof: false, wing: false },
  photoMode: false, photo: null, engineOn: false, theme: { mode: 'dark', accent: '#ff5b1f' },
  doorAnimCache: null,
  animSlots: [], defaultPresetId: null, hdriFiles: null, hdriDir: '', hdriParent: '', hdriError: '', hdriPicking: false,
};

/* ==========================================================================
   Scene / theme / photo / fixture helpers
   ========================================================================== */
const CARBON_FINISH_DEFAULTS = {
  gloss: { label: '亮光碳纤（清漆）', clearcoat: 1.0, clearcoatRoughness: 0.035, roughness: 0.30, normal: 1.15 },
  satin: { label: '缎面碳纤', clearcoat: 0.70, clearcoatRoughness: 0.16, roughness: 0.46, normal: 1.0 },
  matte: { label: '哑光碳纤', clearcoat: 0.03, clearcoatRoughness: 0.62, roughness: 0.76, normal: 0.85 },
};
const CARBON_WEAVE_LABELS = {
  carbon1: '随附 · 碳纤斜纹 1（经典）',
  carbon2: '随附 · 碳纤斜纹 2（细密）',
  kevlar1: '随附 · 凯夫拉 1（橄榄金）',
  matte: '随附 · 哑光碳纤',
  polished: '随附 · 亮光碳纤',
  twill: '程序 · 2×2 斜纹（16×16 密度）',
  plain: '程序 · 1×1 平纹（16×16 密度）',
};
const CARBON_PROCEDURAL = ['twill', 'plain'];

const PAINT_TYPE_LABELS = { solid: '纯色漆', metallic: '金属漆', pearl: '珠光漆', matte: '哑光漆', chameleon: '变色龙漆' };
const PAINT_TYPE_DEFAULTS = {
  solid: { metallic: 0.06, roughness: 0.42, clearcoat: 0.60, clearcoatRoughness: 0.07, flake: 0.0 },
  metallic: { metallic: 0.75, roughness: 0.28, clearcoat: 0.85, clearcoatRoughness: 0.05, flake: 0.55 },
  pearl: { metallic: 0.55, roughness: 0.24, clearcoat: 0.95, clearcoatRoughness: 0.04, flake: 0.35 },
  matte: { metallic: 0.04, roughness: 0.68, clearcoat: 0.08, clearcoatRoughness: 0.35, flake: 0.0 },
  chameleon: { metallic: 0.80, roughness: 0.22, clearcoat: 0.95, clearcoatRoughness: 0.04, flake: 0.45 },
};
const ENV_LABELS = { dawn: '清晨', day: '白昼', dusk: '傍晚', midnight: '午夜' };
const LIGHT_BEAM_DEFAULTS = { source: 160, ratio: 0.70, angle: 25 };
const STUDIO_TYPES = { directional: '平行光', point: '点光', spot: '聚光', area: '柔光面光' };
const LIGHT_NAMES_DOOR = { L: '左侧车门', R: '右侧车门' };

function defaultScene() {
  return {
    env: 'dark', envFile: '', envPath: '', envIntensity: 1.0,
    sceneV: 2,
    shadows: true, shadowSoft: 1.2, ao: true, taa: true, fogDensity: 0.2, renderScale: 1, studioOn: true, animStopEnd: true,
    lights: { head: false, tail: false, reverse: false, interior: false, underglow: false },
    studio: [
      { enabled: true, type: 'directional', color: '#fff4e6', intensity: 3.4, pos: [4.5, 8.5, 5.5], target: [0, 0.45, 0], size: 2.2, angle: 40, shadow: true },
      { enabled: true, type: 'directional', color: '#a9d4ff', intensity: 0.5, pos: [-6, 4.5, -5], target: [0, 0.45, 0], size: 2.2, angle: 40, shadow: false },
      { enabled: true, type: 'directional', color: '#ffc08a', intensity: 0.8, pos: [4, 2.5, -6], target: [0, 0.45, 0], size: 2.2, angle: 40, shadow: false },
    ],
    photo: null,
  };
}
function normSceneState(src) {
  const d = defaultScene();
  const s = (src && typeof src === 'object') ? src : {};
  const out = Object.assign({}, d, s);
  out.env = ['dark', 'dawn', 'day', 'dusk', 'midnight', 'custom'].includes(s.env) ? s.env : d.env;
  out.envFile = typeof s.envFile === 'string' ? s.envFile : '';
  out.envPath = typeof s.envPath === 'string' ? s.envPath : '';
  out.envIntensity = Math.max(0.2, Math.min(3, Number.isFinite(Number(s.envIntensity)) ? Number(s.envIntensity) : 1));
  out.shadows = typeof s.shadows === 'boolean' ? s.shadows : d.shadows;
  out.shadowSoft = Math.max(0, Math.min(3, Number.isFinite(Number(s.shadowSoft)) ? Number(s.shadowSoft) : 1));
  out.fogDensity = Math.max(0, Math.min(1, Number.isFinite(Number(s.fogDensity)) ? Number(s.fogDensity) : 0.2));
  out.ao = typeof s.ao === 'boolean' ? s.ao : d.ao;
  out.taa = typeof s.taa === 'boolean' ? s.taa : d.taa;
  out.studioOn = typeof s.studioOn === 'boolean' ? s.studioOn : d.studioOn;
  out.animStopEnd = typeof s.animStopEnd === 'boolean' ? s.animStopEnd : true;
  out.renderScale = Math.max(0.5, Math.min(2, Number(s.renderScale) || 1));
  const l = (s.lights && typeof s.lights === 'object') ? s.lights : {};
  out.lights = { head: !!l.head, tail: !!l.tail, reverse: !!l.reverse, interior: !!l.interior, underglow: !!l.underglow };
  let arr = Array.isArray(s.studio) ? s.studio : [];
  // v2 lighting preset: migrate untouched old flat studio setup (2.5 / 1.6 / 0.9) to the new key/fill/rim balance
  const legacyStudio = !s.sceneV && arr.length >= 3
    && Math.abs(Number(arr[0] && arr[0].intensity) - 2.5) < 1e-6
    && Math.abs(Number(arr[1] && arr[1].intensity) - 1.6) < 1e-6
    && Math.abs(Number(arr[2] && arr[2].intensity) - 0.9) < 1e-6;
  if (legacyStudio) { arr = d.studio; out.shadowSoft = d.shadowSoft; }
  out.sceneV = 2;
  out.studio = [0, 1, 2].map((i) => {
    const st = (arr[i] && typeof arr[i] === 'object') ? arr[i] : d.studio[i];
    const def = d.studio[i];
    const pos = Array.isArray(st.pos) ? st.pos : def.pos;
    const tgt = Array.isArray(st.target) ? st.target : def.target;
    return {
      enabled: typeof st.enabled === 'boolean' ? st.enabled : def.enabled,
      type: STUDIO_TYPES[st.type] ? st.type : def.type,
      color: /^#[0-9a-fA-F]{6}$/.test(st.color || '') ? st.color : def.color,
      intensity: Math.max(0, Math.min(12, Number.isFinite(Number(st.intensity)) ? Number(st.intensity) : def.intensity)),
      pos: [0, 1, 2].map((k) => Math.max(-12, Math.min(12, Number(pos[k]) || 0))),
      target: [0, 1, 2].map((k) => Math.max(-12, Math.min(12, Number(tgt[k]) || 0))),
      size: Math.max(0.2, Math.min(8, Number(st.size) || def.size)),
      angle: Math.max(10, Math.min(80, Number(st.angle) || def.angle)),
      shadow: !!st.shadow,
    };
  });
  return out;
}
function loadJson(key, fb) {
  try { const raw = localStorage.getItem(key); return raw ? JSON.parse(raw) : fb; } catch (e) { return fb; }
}
function saveJson(key, val) { try { localStorage.setItem(key, JSON.stringify(val)); } catch (e) {} }

function initUiState() {
  try { S.panels = Object.assign({ left: false, right: false }, JSON.parse(localStorage.getItem('nfs_garage_panels') || '{}') || {}); } catch (e) { S.panels = { left: false, right: false }; }
  S.secOpen = S.secOpen || {};
  let sc = loadJson('nfs_garage_scene', null);
  S.scene = normSceneState(sc || { env: 'dark' });
  if (!sc) S.scene.studio = defaultScene().studio;
  S.scenePresets = loadJson('nfs_garage_scene_presets', []) || [];
  S.photo = loadPhotoState();
  const th = loadJson('nfs_garage_theme', null);
  if (th && typeof th === 'object') S.theme = { mode: th.mode === 'light' ? 'light' : 'dark', accent: /^#[0-9a-fA-F]{6}$/.test(th.accent || '') ? th.accent : '#ff5b1f' };
  applyTheme();
}
function applyPanelDrawers(save = false) {
  const ws = document.querySelector('.workspace'); if (!ws) return;
  const l = !!(S.panels && S.panels.left), r = !!(S.panels && S.panels.right);
  ws.classList.toggle('ws-collapse-left', l);
  ws.classList.toggle('ws-collapse-right', r);
  const se = $('#sidebarExpand'), ce = $('#configExpand');
  if (se) se.hidden = !l;
  if (ce) ce.hidden = !r;
  if (save) { try { localStorage.setItem('nfs_garage_panels', JSON.stringify(S.panels)); } catch (e) {} }
  clearTimeout(S._drawerResizeTimer);
  S._drawerResizeTimer = setTimeout(() => { if (S.viewer && S.viewer.resize) S.viewer.resize(); }, 300);
}
function enhanceSections(body) {
  if (!body) return;
  S.secOpen = S.secOpen || {};
  body.querySelectorAll(':scope > .section').forEach((sec, i) => {
    const head = sec.querySelector(':scope > .section-head'); if (!head) return;
    if (sec.classList.contains('no-collapse')) {
      // e.g. SAVED BUILDS: always visible, no collapse toggle
      sec.classList.remove('sec-collapsed');
      const oldBtn = head.querySelector(':scope > .sec-toggle'); if (oldBtn) oldBtn.remove();
      return;
    }
    const titleEl = head.querySelector('.section-title');
    const title = ((titleEl && titleEl.textContent) || ('section-' + i)).replace(/\s+/g, ' ').trim();
    const key = `${S.tab || 'parts'}::${title}::${i}`;
    if (!(key in S.secOpen)) S.secOpen[key] = false;
    const open = !!S.secOpen[key];
    sec.classList.toggle('sec-collapsed', !open);
    let btn = head.querySelector(':scope > .sec-toggle');
    if (!btn) { btn = document.createElement('button'); btn.type = 'button'; btn.className = 'sec-toggle'; head.appendChild(btn); }
    btn.dataset.secToggle = key;
    btn.title = open ? '收起该分组' : '展开该分组';
    btn.innerHTML = `<span class="sec-toggle-ico">${open ? '▾' : '▸'}</span>${open ? '收起' : '展开'}`;
  });
}
function applyTheme() {
  const { mode, accent } = S.theme;
  const root = document.documentElement;
  root.setAttribute('data-theme', mode === 'light' ? 'light' : 'dark');
  root.style.setProperty('--accent', accent);
  const rgb = [1, 3, 5].map((i) => parseInt(accent.slice(i, i + 2), 16));
  root.style.setProperty('--accent-rgb', rgb.join(','));
  saveJson('nfs_garage_theme', S.theme);
}
function parseRadianceHDR(buffer) {
  const bytes = new Uint8Array(buffer);
  let pos = 0;
  const readLine = () => {
    let str = '';
    while (pos < bytes.length) {
      const c = bytes[pos++];
      if (c === 10) { if (str.endsWith('\r')) str = str.slice(0, -1); return str; }
      str += String.fromCharCode(c);
    }
    return str;
  };
  while (pos < bytes.length) { const l = readLine(); if (!l) break; }
  const res = readLine().trim();
  const mm = res.match(/-Y\s+(\d+)\s+\+X\s+(\d+)/);
  if (!mm) throw new Error('不支持的 HDR 分辨率行：' + res);
  const height = parseInt(mm[1], 10), width = parseInt(mm[2], 10);
  const out = new Float32Array(width * height * 4);
  const scan = new Uint8Array(width * 4);
  for (let y = 0; y < height; y++) {
    const b0 = bytes[pos], b1 = bytes[pos + 1];
    if (width >= 8 && width <= 32767 && b0 === 2 && b1 === 2 && (((bytes[pos + 2] << 8) | bytes[pos + 3]) === width)) {
      pos += 4;
      for (let c = 0; c < 4; c++) {
        let x = 0;
        while (x < width) {
          const code = bytes[pos++];
          if (code > 128) {
            const n = code - 128, v = bytes[pos++];
            for (let k = 0; k < n && x < width; k++) scan[(x++) * 4 + c] = v;
          } else {
            for (let k = 0; k < code && x < width; k++) scan[(x++) * 4 + c] = bytes[pos++];
          }
        }
      }
    } else {
      for (let i = 0; i < width * 4; i++) scan[i] = bytes[pos++];
    }
    const row = height - 1 - y;
    for (let x = 0; x < width; x++) {
      const r = scan[x * 4], g = scan[x * 4 + 1], b = scan[x * 4 + 2], e = scan[x * 4 + 3];
      const idx = (row * width + x) * 4;
      if (e === 0) { out[idx] = 0; out[idx + 1] = 0; out[idx + 2] = 0; out[idx + 3] = 1; }
      else {
        const f = Math.pow(2, e - 136);
        out[idx] = r * f; out[idx + 1] = g * f; out[idx + 2] = b * f; out[idx + 3] = 1;
      }
    }
  }
  return { width, height, data: out };
}

function defaultPhoto() {
  return {
    exposure: 0, contrast: 0, saturation: 0, temperature: 0, tint: 0, vignette: 0.25,
    aperture: 0, focus: 6, sharpen: 0.15, fov: 34, filter: 'none', resolution: '1920x1080', format: 'png', quality: 0.92,
  };
}
function loadPhotoState() {
  const d = defaultPhoto(); const p = loadJson('nfs_garage_photo', {}) || {};
  const out = Object.assign({}, d, p);
  out.resolution = /^\d+x\d+$/.test(out.resolution || '') ? out.resolution : d.resolution;
  out.format = ['png', 'jpeg', 'webp'].includes(out.format) ? out.format : 'png';
  out.fov = Math.max(12, Math.min(100, Number(out.fov) || 34));
  out.focus = Math.max(0.4, Math.min(60, Number.isFinite(Number(out.focus)) ? Number(out.focus) : 6));
  out.aperture = Math.max(0, Math.min(1, Number(out.aperture) || 0));
  return out;
}
function savePhotoState() { saveJson('nfs_garage_photo', S.photo); }

async function loadHdriList(force = false, dir = null) {
  if (!force && !dir && Array.isArray(S.hdriFiles)) return S.hdriFiles;
  S.hdriError = '';
  try {
    const url = '/api/hdri/list' + (dir ? ('?dir=' + encodeURIComponent(dir)) : '');
    const r = await api(url);
    if (r && r.error) throw new Error(r.error);
    S.hdriFiles = (r && r.files) || [];
    S.hdriDir = (r && r.dir) || dir || '';
    S.hdriParent = (r && r.parent) || '';
    if (S.hdriFiles.length && S.scene && S.scene.env === 'custom' && !S.scene.envPath && !S.scene.envFile) {
      const first = S.hdriFiles[0];
      S.scene.envPath = first.path || first.name;
      S.scene.envFile = first.name || '';
      saveJson('nfs_garage_scene', S.scene);
      if (S.viewer) S.viewer.applySceneState(S.scene);
    }
  } catch (e) {
    S.hdriError = String((e && e.message) || e || '扫描失败');
    if (dir) S.hdriDir = dir;
    S.hdriFiles = [];
    S.hdriParent = '';
  }
  return S.hdriFiles;
}

/* ---------- transform3 + config initialisers ---------- */
const T3_KEYS = ['dx', 'dy', 'dz', 'rx', 'ry', 'rz', 'sx', 'sy', 'sz'];
function hexOr(v, fb) { return (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim())) ? v.trim().toLowerCase() : fb; }
function normT3(src, limitPos = 2000) {
  const s = (src && typeof src === 'object') ? src : {};
  const num = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  return {
    dx: Math.max(-limitPos, Math.min(limitPos, num(s.dx, 0))),
    dy: Math.max(-limitPos, Math.min(limitPos, num(s.dy, 0))),
    dz: Math.max(-limitPos, Math.min(limitPos, num(s.dz, 0))),
    rx: Math.max(-180, Math.min(180, num(s.rx, 0))),
    ry: Math.max(-180, Math.min(180, num(s.ry, 0))),
    rz: Math.max(-180, Math.min(180, num(s.rz, 0))),
    sx: Math.max(0.2, Math.min(5, num(s.sx, 1))),
    sy: Math.max(0.2, Math.min(5, num(s.sy, 1))),
    sz: Math.max(0.2, Math.min(5, num(s.sz, 1))),
  };
}
function adjustTransform3Matrix(baseArr, adj, limitPos = 2000) {
  const a = normT3(adj, limitPos);
  const m = new THREE.Matrix4().fromArray(baseArr);
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  m.decompose(p, q, s);
  const dq = new THREE.Quaternion().setFromEuler(new THREE.Euler(
    THREE.MathUtils.degToRad(a.rx), THREE.MathUtils.degToRad(a.ry), THREE.MathUtils.degToRad(a.rz), 'XYZ'));
  q.premultiply(dq);
  p.x += a.dx / 1000; p.y += a.dy / 1000; p.z += a.dz / 1000;
  s.x *= a.sx; s.y *= a.sy; s.z *= a.sz;
  return new THREE.Matrix4().compose(p, q, s).toArray();
}
function ensureLightsCfg() {
  if (!S.cfg) return null;
  const def = ((S.manifest && S.manifest.defaultConfig) || {}).lights || {};
  const src = (S.cfg.lights && typeof S.cfg.lights === 'object') ? S.cfg.lights : {};
  const mk = (k, fb, adj) => {
    const o = (src[k] && typeof src[k] === 'object') ? src[k] : {};
    const d = def[k] || fb;
    const out = { color: hexOr(o.color, hexOr(d.color, fb.color)) };
    if (adj) {
      out.redundant = typeof o.redundant === 'boolean' ? o.redundant : !!d.redundant;
      const hasAdj = ['dx', 'dy', 'dz', 'rx', 'ry', 'rz', 'scale', 'spread'].some((k) => o[k] !== undefined);
      Object.assign(out, normLightAdj(hasAdj ? o : d, 1500));
    }
    return out;
  };
  const bd = Object.assign({}, LIGHT_BEAM_DEFAULTS, (def.beam && typeof def.beam === 'object') ? def.beam : {});
  const bsrc = (src.beam && typeof src.beam === 'object') ? src.beam : {};
  const bnum = (v, fb, lo, hi) => { const n = Number(v); return Number.isFinite(n) ? Math.max(lo, Math.min(hi, n)) : fb; };
  S.cfg.lights = {
    head: mk('head', { color: '#f4f7ff', redundant: false }, true),
    tail: mk('tail', { color: '#ff2a1a', redundant: false }, true),
    reverse: mk('reverse', { color: '#ffffff' }, false),
    interior: mk('interior', { color: '#ffd8a8' }, false),
    beam: {
      source: bnum(bsrc.source, Number(bd.source) || LIGHT_BEAM_DEFAULTS.source, 30, 400),
      ratio: bnum(bsrc.ratio, Number(bd.ratio) || LIGHT_BEAM_DEFAULTS.ratio, 0.35, 1.3),
      angle: bnum(bsrc.angle, Number(bd.angle) || LIGHT_BEAM_DEFAULTS.angle, 8, 55),
    },
  };
  const inSrc = (src.interior && typeof src.interior === 'object') ? src.interior : {};
  const inDef = (def.interior && typeof def.interior === 'object') ? def.interior : {};
  S.cfg.lights.interior.invert = typeof inSrc.invert === 'boolean' ? inSrc.invert : (inDef.invert !== undefined ? !!inDef.invert : true);
  return S.cfg.lights;
}
const UG_ZONES = ['front', 'rear', 'left', 'right'];
function normZoneAdj(src) {
  const out = {};
  for (const z of UG_ZONES) {
    const a = normT3((src && src[z]) || {}, 2000);
    // per-zone defaults: zero offset, 100% scale, no rotation
    out[z] = { dx: a.dx, dy: a.dy, dz: a.dz, rx: a.rx, ry: a.ry, rz: a.rz, sx: a.sx, sy: a.sy, sz: a.sz };
  }
  return out;
}
function ensureUnderglowCfg() {
  if (!S.cfg) return null;
  const def = ((S.manifest && S.manifest.defaultConfig) || {}).underglow || {};
  const src = (S.cfg.underglow && typeof S.cfg.underglow === 'object') ? S.cfg.underglow : {};
  const zonesDef = def.zones || { front: true, rear: true, left: true, right: true };
  const zsrc = (src.zones && typeof src.zones === 'object') ? src.zones : {};
  const t = normT3(src.dx !== undefined ? src : def, 2000);
  S.cfg.underglow = {
    installed: typeof src.installed === 'boolean' ? src.installed : !!def.installed,
    zones: { front: zsrc.front !== false && (typeof zsrc.front === 'boolean' ? zsrc.front : zonesDef.front !== false), rear: zsrc.rear !== false && (typeof zsrc.rear === 'boolean' ? zsrc.rear : zonesDef.rear !== false), left: zsrc.left !== false && (typeof zsrc.left === 'boolean' ? zsrc.left : zonesDef.left !== false), right: zsrc.right !== false && (typeof zsrc.right === 'boolean' ? zsrc.right : zonesDef.right !== false) },
    color: hexOr(src.color, hexOr(def.color, '#19e3ff')),
    brightness: Math.max(0.1, Math.min(3, Number.isFinite(Number(src.brightness)) ? Number(src.brightness) : 1)),
    redundant: typeof src.redundant === 'boolean' ? src.redundant : (def.redundant !== false),
    ...t,
    zoneAdj: normZoneAdj(src.zoneAdj || def.zoneAdj || {}),
  };
  return S.cfg.underglow;
}
let _exhPortSeq = 0;
function newExhaustPort() {
  return { id: 'ep' + Date.now().toString(36) + (++_exhPortSeq).toString(36), ...normT3({}, 2000) };
}
function normExhaustPorts(src, def) {
  const raw = Array.isArray(src) ? src : (Array.isArray(def) ? def : []);
  const out = [];
  for (const p of raw.slice(0, 64)) {
    if (!p || typeof p !== 'object') continue;
    const t = normT3(p, 2000);
    out.push({ id: String(p.id || ('ep' + (out.length + 1) + Date.now().toString(36))).slice(0, 40), ...t });
  }
  return out;
}
function ensureExhaustCfg() {
  if (!S.cfg) return null;
  const def = ((S.manifest && S.manifest.defaultConfig) || {}).exhaust || {};
  const src = (S.cfg.exhaust && typeof S.cfg.exhaust === 'object') ? S.cfg.exhaust : {};
  const t = normT3(src.dx !== undefined ? src : def, 2000);
  S.cfg.exhaust = {
    installed: typeof src.installed === 'boolean' ? src.installed : !!def.installed,
    color: hexOr(src.color, hexOr(def.color, '#ff7a1a')),
    redundant: typeof src.redundant === 'boolean' ? src.redundant : (def.redundant !== false),
    ...t,
    ports: normExhaustPorts(src.ports, def.ports),
  };
  return S.cfg.exhaust;
}
function ensurePaintsCfg() {
  if (!S.cfg) return null;
  const def = ((S.manifest && S.manifest.defaultConfig) || {}).paints || {};
  const src = (S.cfg.paints && typeof S.cfg.paints === 'object') ? S.cfg.paints : {};
  const out = {};
  const num = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  let first = true;
  for (const zn of Object.keys(def)) {
    const d = def[zn] || {}, z = (src[zn] && typeof src[zn] === 'object') ? src[zn] : {};
    const dType = PAINT_TYPE_LABELS[d.type] ? d.type : 'metallic';
    const type = PAINT_TYPE_LABELS[z.type] ? z.type : dType;
    const td = PAINT_TYPE_DEFAULTS[type] || PAINT_TYPE_DEFAULTS.metallic;
    const dd = PAINT_TYPE_DEFAULTS[dType] || PAINT_TYPE_DEFAULTS.metallic;
    const color = hexOr(z.color, first && hexOr(S.cfg.paint, null) ? hexOr(S.cfg.paint, null) : hexOr(d.color, '#c0392b'));
    out[zn] = {
      color,
      color2: hexOr(z.color2, hexOr(d.color2, '#ffffff')),
      type,
      metallic: Math.max(0, Math.min(1, num(z.metallic, num(d.metallic, dd.metallic)))),
      roughness: Math.max(0.02, Math.min(1, num(z.roughness, num(d.roughness, dd.roughness)))),
      clearcoat: Math.max(0, Math.min(1, num(z.clearcoat, num(d.clearcoat, dd.clearcoat)))),
      clearcoatRoughness: Math.max(0.01, Math.min(1, num(z.clearcoatRoughness, num(d.clearcoatRoughness, dd.clearcoatRoughness)))),
      flake: Math.max(0, Math.min(1, num(z.flake, num(d.flake, num(d.defaultFlake, dd.flake))))),
      flakeSize: Math.max(1, Math.min(24, num(z.flakeSize, num(d.flakeSize, num(d.defaultFlakeSize, 6))))),
    };
    first = false;
  }
  if (!Object.keys(out).length) {
    const td = PAINT_TYPE_DEFAULTS.metallic;
    out.paint = { color: hexOr(S.cfg.paint, '#c0392b'), color2: '#ffffff', type: 'metallic', ...td, flakeSize: 6 };
  }
  S.cfg.paints = out;
  S.cfg.paint = Object.values(out)[0].color;
  return out;
}
function ensureCarbonCfg() {
  if (!S.cfg) return null;
  const mats = (S.manifest && S.manifest.carbonTileMats) || [];
  const def = ((S.manifest && S.manifest.defaultConfig) || {}).carbonTile || {};
  const src = (S.cfg.carbonTile && typeof S.cfg.carbonTile === 'object') ? S.cfg.carbonTile : {};
  const out = {};
  for (const t of mats) {
    const mn = t.mat; const d = def[mn] || {}, v = src[mn] || {};
    out[mn] = {
      enabled: typeof v.enabled === 'boolean' ? v.enabled : (d.enabled !== false),
      tiles: Math.max(1, Math.min(128, Math.round(Number.isFinite(Number(v.tiles)) ? Number(v.tiles) : (d.tiles || t.tiles || 11)))),
      texSize: Math.max(256, Math.min(4096, Math.round(Number.isFinite(Number(v.texSize)) ? Number(v.texSize) : (d.texSize || t.texSize || 1024)))),
      uv: Math.max(0, Math.min(3, Math.round(Number.isFinite(Number(v.uv)) ? Number(v.uv) : (d.uv != null ? Number(d.uv) : (t.uv != null ? Number(t.uv) : 2))))),
      color1: hexOr(v.color1, hexOr(d.color1, hexOr(t.color1, '#575757'))),
      color2: hexOr(v.color2, hexOr(d.color2, hexOr(t.color2, '#424242'))),
      finish: CARBON_FINISH_DEFAULTS[v.finish] ? v.finish : (CARBON_FINISH_DEFAULTS[d.finish] ? d.finish : (CARBON_FINISH_DEFAULTS[t.finish] ? t.finish : 'gloss')),
      weave: CARBON_WEAVE_LABELS[v.weave] ? v.weave : (CARBON_WEAVE_LABELS[d.weave] ? d.weave : (CARBON_WEAVE_LABELS[t.weave] ? t.weave : ((CARBON_FINISH_DEFAULTS[(v.finish || d.finish || t.finish || 'gloss')] ? (v.finish || d.finish || t.finish) : 'gloss') === 'matte' ? 'matte' : ((v.finish || d.finish || t.finish) === 'satin' ? 'carbon2' : 'carbon1')))),
    };
  }
  S.cfg.carbonTile = out;
  return out;
}
function ensureAlphaCfg() {
  if (!S.cfg) return null;
  const mats = (S.manifest && S.manifest.alphaTileMats) || [];
  const def = ((S.manifest && S.manifest.defaultConfig) || {}).alphaTile || {};
  const src = (S.cfg.alphaTile && typeof S.cfg.alphaTile === 'object') ? S.cfg.alphaTile : {};
  const out = {};
  for (const t of mats) {
    const mn = t.mat; const d = def[mn] || {}, v = src[mn] || {};
    out[mn] = {
      enabled: typeof v.enabled === 'boolean' ? v.enabled : (d.enabled !== false),
      tiles: Math.max(1, Math.min(64, Math.round(Number.isFinite(Number(v.tiles)) ? Number(v.tiles) : (d.tiles || 16)))),
      size: Math.max(128, Math.min(4096, Math.round(Number.isFinite(Number(v.size)) ? Number(v.size) : (d.size || 1024)))),
      uv: Math.max(0, Math.min(3, Math.round(Number.isFinite(Number(v.uv)) ? Number(v.uv) : (d.uv != null ? d.uv : (t.uv != null ? t.uv : 0))))),
    };
  }
  S.cfg.alphaTile = out;
  return out;
}
function ensureAllCfg() {
  if (!S.cfg) return;
  ensurePlatesCfg(); ensureSpoilerAdj(); ensureWheelManual();
  ensureLightsCfg(); ensureUnderglowCfg(); ensureExhaustCfg(); ensurePaintsCfg(); ensureAlphaCfg(); ensureCarbonCfg();
  if (typeof S.cfg.steer !== 'object' || S.cfg.steer == null) S.cfg.steer = { angle: 0 };
  S.cfg.steer.angle = Math.max(-45, Math.min(45, Number(S.cfg.steer.angle) || 0));
}
const FIXTURE_SOCKET_NAMES = {
  head: ['PS_FrontLight_L_01', 'PS_FrontLight_R_01', 'HeadCenter'],
  tail: ['PS_RearLight_L_01', 'PS_RearLight_R_01', 'TailCenter'],
  underglow: ['PS_NitrogenLight_L', 'PS_NitrogenLight_R'],
  exhaust: ['TailPipe'],
  backfire: ['PS_Fire_L_01', 'PS_Fire_R_01', 'PS_Flre_L_01', 'PS_Flre_R_01', 'PS_Fire_L_02', 'PS_Flre_R_02', 'PS_Jet_L_01', 'PS_Jet_R_01', 'PS_Jet_L_02', 'PS_Jet_R_02'],
};
function fixtureLists(cfg = S.cfg) {
  const m = S.manifest; const fx = (m && m.fixtures) || {};
  const front = slotOptionOf('front_kit', cfg.parts.front_kit);
  const rear = slotOptionOf('rear_kit', cfg.parts.rear_kit);
  const socks = Object.assign({}, (front && front.sockets) || {}, (rear && rear.sockets) || {});
  const lists = {}, sources = {};
  for (const k of Object.keys(FIXTURE_SOCKET_NAMES)) {
    const live = [];
    for (const nm of FIXTURE_SOCKET_NAMES[k]) {
      const e = socks[nm];
      if (e && e.matrix) live.push({ name: nm, matrix: e.matrix.slice() });
    }
    sources[k] = live.length ? 'socket' : (((fx.source || {})[k]) || 'missing');
    lists[k] = live.length ? live : ((fx[k] || []).map((e) => ({ name: e.name, matrix: e.matrix.slice() })));
  }
  if (!lists.backfire.length) lists.backfire = lists.exhaust;
  return { lists, sources, steeringBone: fx.steeringBone || null, bbox: fx.bodyBbox || { min: [-2.2, 0, -0.9], max: [2.2, 1.2, 0.9] } };
}
function lightFixtureInfo(cfg = S.cfg) {
  const fl = fixtureLists(cfg); const lc = ensureLightsCfg();
  const adjL = (lst, adj) => spreadLightItems(lst.map((e) => ({ name: e.name, matrix: adjustMountMatrix(e.matrix, adj, 1500) })), adj && adj.spread);
  const rawL = (lst) => lst.map((e) => ({ name: e.name, matrix: e.matrix.slice() }));
  const mkLight = (key, srcKey) => {
    const red = !!lc[key].redundant;
    const src = fl.sources[srcKey];
    const items = red ? adjL(fl.lists[srcKey], lc[key]) : rawL(fl.lists[srcKey]);
    return { source: src, redundant: red, missing: src === 'missing', ready: src === 'socket' || red, items };
  };
  const head = mkLight('head', 'head');
  const tail = mkLight('tail', 'tail');
  const reverse = { source: fl.sources.tail, items: rawL(fl.lists.tail), ready: fl.sources.tail === 'socket' || !!lc.tail.redundant };
  const ug = ensureUnderglowCfg(), ex = ensureExhaustCfg();
  const ugRed = !!ug.redundant, exRed = !!ex.redundant;
  const ugItems = ugRed ? fl.lists.underglow.map((e) => ({ name: e.name, matrix: adjustTransform3Matrix(e.matrix, ug, 2000) })) : rawL(fl.lists.underglow);
  const customPorts = (exRed && Array.isArray(ex.ports) && ex.ports.length) ? ex.ports.slice(0, 64) : null;
  let exItems, bfItems, exDirs = [];
  if (customPorts) {
    // Redundant mode custom exhaust slots: positions relative to the estimated rear exhaust anchor.
    const bb = fl.bbox || { min: [-2.2, 0, -0.9], max: [2.2, 1.2, 0.9] };
    const sx = bb.max[0] - bb.min[0], sy = bb.max[1] - bb.min[1];
    const base = [bb.min[0] + sx * 0.015, bb.min[1] + sy * 0.22, (bb.min[2] + bb.max[2]) * 0.5];
    exItems = customPorts.map((pt, idx) => {
      const a = normT3(pt, 2000);
      const pos = new THREE.Vector3(base[0] + a.dx / 1000, base[1] + a.dy / 1000, base[2] + a.dz / 1000);
      const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(
        THREE.MathUtils.degToRad(a.rx), THREE.MathUtils.degToRad(a.ry), THREE.MathUtils.degToRad(a.rz), 'XYZ'));
      const local = new THREE.Matrix4().compose(pos, q, new THREE.Vector3(a.sx, a.sy, a.sz)).toArray();
      const mm = adjustTransform3Matrix(local, ex, 2000); // overall exhaust transform as parent layer
      const qt = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().fromArray(mm));
      const dir = new THREE.Vector3(-1, 0.02, 0).applyQuaternion(qt).normalize();
      return { name: 'CustomExhaust_' + (idx + 1), matrix: mm, dir };
    });
    exDirs = exItems.map((e) => ({ p: [e.matrix[12], e.matrix[13], e.matrix[14]], d: e.dir.toArray() }));
    bfItems = exItems;
  } else {
    exItems = exRed ? fl.lists.exhaust.map((e) => ({ name: e.name, matrix: adjustTransform3Matrix(e.matrix, ex, 2000) })) : rawL(fl.lists.exhaust);
    bfItems = exRed ? fl.lists.backfire.map((e) => ({ name: e.name, matrix: adjustTransform3Matrix(e.matrix, ex, 2000) })) : rawL(fl.lists.backfire);
  }
  const ugReady = !!ug.installed && Object.values(ug.zones).some(Boolean) && (fl.sources.underglow === 'socket' || ugRed);
  const exReady = !!ex.installed && (fl.sources.exhaust === 'socket' || exRed);
  return {
    sources: fl.sources, steeringBone: fl.steeringBone, bbox: fl.bbox,
    head, tail, reverse,
    underglow: { source: fl.sources.underglow, redundant: ugRed, missing: fl.sources.underglow === 'missing', ready: ugReady, items: ugItems },
    exhaust: { source: fl.sources.exhaust, redundant: exRed, missing: fl.sources.exhaust === 'missing', ready: exReady, items: exItems, backfire: bfItems, custom: !!customPorts, dirs: exDirs },
  };
}


/* ==========================================================================
   3D Viewer
   ========================================================================== */
class Viewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.stage = canvas.parentElement;
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.06;
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.shadowMap.autoUpdate = true;
    installSoftShadowChunk();
    // on-demand rendering bookkeeping (idle frames are skipped to save GPU)
    this._idleRev = 0; this._lastSig = ''; this._lastRenderedAt = 0; this._stillFrames = 0;
    this._maskSigVal = ''; this._maskReady = false; this._bloomValid = false;

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(34, 1, 0.05, 160);
    this.camera.position.set(5.6, 2.3, 4.6);
    this.controls = new OrbitControls(this.camera, canvas);
    this.controls.enableDamping = true;
    this.controls.dampingFactor = 0.075;
    this.controls.target.set(0, 0.55, 0);
    this.controls.minDistance = 2.2;
    this.controls.maxDistance = 15;
    this.controls.maxPolarAngle = Math.PI / 2 - 0.025;
    this.controls.autoRotateSpeed = 0.85;
    this.controls.update();

    this.roomEnv = this._buildStudioEnvironment();
    this.scene.environment = this.roomEnv;
    this.scene.environmentIntensity = 1.08;

    this._buildStage();
    this._buildLights();

    // ---- render pipeline: sceneRT -> composite (AO / DOF / glass / TAA) -> blit ----
    this.sceneState = null;
    this.aoEnabled = true; this.taaEnabled = true; this.aoStrength = 2.4;
    this.rt = null; this.glassRT = null; this.compRT = [null, null]; this.compIdx = 0;
    this._histValid = false; this._taaFrame = 0;
    this._prevCamPos = new THREE.Vector3(1e9, 1e9, 1e9); this._prevCamQuat = new THREE.Quaternion();
    this._envState = { file: '', tex: null, pmrem: null, token: 0 };
    this.postScene = new THREE.Scene();
    this.postCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
    this.compMat = new THREE.ShaderMaterial({
      uniforms: {
        tDiffuse: { value: null }, tDepth: { value: null }, tGlass: { value: null }, tHistory: { value: null }, tBeam: { value: null }, tBloom: { value: null },
        uBeam: { value: 0 }, uBloom: { value: 0 },
        uTexel: { value: new THREE.Vector2(1 / 800, 1 / 500) }, uSize: { value: new THREE.Vector2(800, 500) },
        uNear: { value: 0.05 }, uFar: { value: 160 },
        uAO: { value: 1 }, uAOStrength: { value: 2.4 }, uGlass: { value: 1 },
        uTanHalf: { value: 0.3 }, uAspect: { value: 1.6 }, uAORadius: { value: 0.14 }, uAOBias: { value: 0.08 },
        uTAA: { value: 1 }, uBlend: { value: 1 }, uHistoryOk: { value: 0 },
        uAperture: { value: 0 }, uFocus: { value: 6 },
      },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: [
        'uniform sampler2D tDiffuse; uniform sampler2D tDepth; uniform sampler2D tGlass; uniform sampler2D tHistory; uniform sampler2D tBeam; uniform sampler2D tBloom;',
        'uniform float uBeam; uniform float uBloom;',
        'uniform vec2 uTexel; uniform vec2 uSize; uniform float uNear; uniform float uFar;',
        'uniform float uAO; uniform float uAOStrength; uniform float uGlass; uniform float uTAA; uniform float uBlend; uniform float uHistoryOk;',
        'uniform float uAperture; uniform float uFocus; uniform float uTanHalf; uniform float uAspect; uniform float uAORadius; uniform float uAOBias;',
        'varying vec2 vUv;',
        'float lin(float d){ float z = d * 2.0 - 1.0; return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear)); }',
        'vec3 vpos(vec2 uv, float d){ vec2 n = uv * 2.0 - 1.0; return vec3(n.x * uAspect * uTanHalf * d, n.y * uTanHalf * d, -d); }',
        'vec3 linCol(vec3 c){ return c; }',
        'void main(){',
        '  vec2 uv = vUv;',
        '  vec3 col = texture2D(tDiffuse, uv).rgb;',
        '  float c = lin(texture2D(tDepth, uv).x);',
        '  float glass = texture2D(tGlass, uv).r;',
        '  // ---- depth of field (photo mode): focus plane with spiral gather ----',
        '  if (uAperture > 0.001) {',
        '    float coc = clamp(abs(c - uFocus) / max(uFocus, 0.6) * uAperture, 0.0, 1.0);',
        '    if (coc > 0.012) {',
        '      float rad = coc * uSize.y * 0.016;',
        '      vec3 acc = col; float wsum = 1.0;',
        '      for (int i = 0; i < 14; i++) {',
        '        float fi = float(i);',
        '        float ang = fi * 2.3999632;',
        '        float rr = sqrt((fi + 0.5) / 14.0) * rad;',
        '        vec2 suv = uv + vec2(cos(ang), sin(ang)) * rr * uTexel;',
        '        float sd = lin(texture2D(tDepth, suv).x);',
        '        float sc2 = clamp(abs(sd - uFocus) / max(uFocus, 0.6) * uAperture, 0.0, 1.0);',
        '        float w = (sd < c - 0.2) ? 0.22 : 1.0;',
        '        w *= 1.0 + sc2 * 1.2;',
        '        acc += texture2D(tDiffuse, suv).rgb * w;',
        '        wsum += w;',
        '      }',
        '      col = acc / wsum;',
        '    }',
        '  }',
        '  // ---- HBAO: horizon-based AO in view space (normal-aware; stable at grazing angles) ----',
        '  if (uAO > 0.5) {',
        '    float farFade = 1.0 - smoothstep(9.0, 22.0, c);',
        '    float glassK = 1.0 - glass * 0.95;',
        '    vec3 P0 = vpos(uv, c);',
        '    vec2 ex = vec2(uTexel.x, 0.0), ey = vec2(0.0, uTexel.y);',
        '    float dR = lin(texture2D(tDepth, uv + ex).x);',
        '    float dL = lin(texture2D(tDepth, uv - ex).x);',
        '    float dU = lin(texture2D(tDepth, uv + ey).x);',
        '    float dD = lin(texture2D(tDepth, uv - ey).x);',
        '    // edge-safe neighbour pick keeps silhouettes from corrupting the reconstructed normal',
        '    vec3 dx = (abs(dR - c) < abs(c - dL)) ? (vpos(uv + ex, dR) - P0) : (P0 - vpos(uv - ex, dL));',
        '    vec3 dy = (abs(dU - c) < abs(c - dD)) ? (vpos(uv + ey, dU) - P0) : (P0 - vpos(uv - ey, dD));',
        '    vec3 N = normalize(cross(dx, dy));',
        '    if (dot(N, -P0) < 0.0) N = -N;',
        '    float rot = 0.0;',
        '    float focalPx = uSize.y * 0.5 / max(uTanHalf, 0.05);',
        '    float rPx = clamp(uAORadius * focalPx / max(c, 0.25), 2.0, uSize.y * 0.11);',
        '    float occT = 0.0;',
        '    for (int di = 0; di < 5; di++) {',
        '      float ang = rot + float(di) * 0.62831853;',
        '      vec2 dir = vec2(cos(ang), sin(ang));',
        '      float dirOcc = 0.0;',
        '      for (int sd = 0; sd < 2; sd++) {',
        '        float side = sd == 0 ? 1.0 : -1.0;',
        '        for (int st = 0; st < 3; st++) {',
        '          float frac = st == 0 ? 0.32 : (st == 1 ? 0.64 : 1.0);',
        '          vec2 suv = clamp(uv + dir * (side * frac * rPx) * uTexel, uTexel, 1.0 - uTexel);',
        '          float sd2 = lin(texture2D(tDepth, suv).x);',
        '          vec3 V = vpos(suv, sd2) - P0;',
        '          float len = length(V);',
        '          float hxy = length(V.xy);',
        '          if (len > 0.0001 && len < uAORadius && hxy > 0.0002) {',
        '            // per-sample horizontal azimuth: exact tangent-plane comparison even at screen edges',
        '            vec3 Th = vec3(V.x, V.y, 0.0) / hxy;',
        '            float sinA = V.z / len;',
        '            float nT = dot(N, Th);',
        '            float sinT = clamp(-N.z * nT / sqrt(max(1.0 - nT * nT, 0.02)), -1.0, 1.0);',
        '            float fall = 1.0 - len / uAORadius;',
        '            float oc = max(sinA - sinT - uAOBias, 0.0) * fall * fall;',
        '            if (oc > dirOcc) dirOcc = oc;',
        '          }',
        '        }',
        '      }',
        '      occT += dirOcc;',
        '    }',
        '    occT /= 5.0;',
        '    float ao = clamp(1.0 - occT * uAOStrength * farFade * glassK, 0.30, 1.0);',
        '    float lum = max(col.r, max(col.g, col.b));',
        '    float lit = smoothstep(0.35, 0.98, lum);',
        '    ao = mix(ao, 1.0, lit * 0.18);',
        '    col *= ao;',
        '  }',
        '  // ---- glass absorption: interior seen through tinted glass is slightly darker ----',
        '  if (uGlass > 0.5) {',
        '    float g = smoothstep(0.02, 0.8, glass);',
        '    col *= mix(1.0, 0.72, g);',
        '    col *= mix(vec3(1.0), vec3(0.97, 0.995, 1.035), g);',
        '  }',
        '  vec3 finalCol = col;',
        '  if (uTAA > 0.5 && uHistoryOk > 0.5) {',
        '    vec3 hist = texture2D(tHistory, uv).rgb;',
        '    vec3 mn = col, mx = col;',
        '    // 5-tap neighbourhood clamp (cheaper than 3x3, same ghost rejection)',
        '    vec3 sa = texture2D(tDiffuse, uv + vec2(uTexel.x, 0.0)).rgb;',
        '    vec3 sb = texture2D(tDiffuse, uv - vec2(uTexel.x, 0.0)).rgb;',
        '    vec3 sc = texture2D(tDiffuse, uv + vec2(0.0, uTexel.y)).rgb;',
        '    vec3 sd = texture2D(tDiffuse, uv - vec2(0.0, uTexel.y)).rgb;',
        '    mn = min(mn, min(min(sa, sb), min(sc, sd)));',
        '    mx = max(mx, max(max(sa, sb), max(sc, sd)));',
        '    hist = clamp(hist, mn, mx);',
        '    finalCol = mix(hist, col, uBlend);',
        '  }',
        '  if (uBloom > 0.001) { finalCol += texture2D(tBloom, uv).rgb * uBloom; }',
        '  if (uBeam > 0.001) {',
        '    vec2 bt = uTexel * 1.6;',
        '    vec3 bc = texture2D(tBeam, uv).rgb * 0.4 + texture2D(tBeam, uv + vec2(bt.x, bt.y)).rgb * 0.15 + texture2D(tBeam, uv + vec2(-bt.x, bt.y)).rgb * 0.15 + texture2D(tBeam, uv + vec2(bt.x, -bt.y)).rgb * 0.15 + texture2D(tBeam, uv + vec2(-bt.x, -bt.y)).rgb * 0.15;',
        '    finalCol += bc * uBeam;',
        '  }',
        '  // triangular dither: hides 8-bit banding in dark shadow gradients',
        '  float dn1 = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);',
        '  float dn2 = fract(sin(dot(gl_FragCoord.xy + vec2(37.7, 17.3), vec2(39.346, 11.135))) * 43758.5453);',
        '  finalCol += vec3((dn1 + dn2 - 1.0) * 0.38 / 255.0);',
        '  gl_FragColor = vec4(finalCol, 1.0);',
        '}',
      ].join('\n'),
      depthTest: false, depthWrite: false,
    });
    this.blitMat = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: ['uniform sampler2D tDiffuse; varying vec2 vUv;', 'void main(){ gl_FragColor = vec4(texture2D(tDiffuse, vUv).rgb, 1.0);', '}'].join('\n'),
      depthTest: false, depthWrite: false,
    });
    this.bloomBrightMat = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, uTexel: { value: new THREE.Vector2(1 / 800, 1 / 500) }, uThreshold: { value: 0.83 }, uKnee: { value: 0.17 } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: [
        'uniform sampler2D tDiffuse; uniform vec2 uTexel; uniform float uThreshold; uniform float uKnee; varying vec2 vUv;',
        'void main(){',
        '  vec2 d = uTexel * 0.75;',
        '  vec3 c = (texture2D(tDiffuse, vUv + vec2(-d.x, -d.y)).rgb + texture2D(tDiffuse, vUv + vec2(d.x, -d.y)).rgb + texture2D(tDiffuse, vUv + vec2(-d.x, d.y)).rgb + texture2D(tDiffuse, vUv + vec2(d.x, d.y)).rgb) * 0.25;',
        '  float l = max(c.r, max(c.g, c.b));',
        '  float w = smoothstep(uThreshold, uThreshold + uKnee, l);',
        '  gl_FragColor = vec4(c * w, 1.0);',
        '}',
      ].join('\n'),
      depthTest: false, depthWrite: false,
    });
    this.bloomBlurMat = new THREE.ShaderMaterial({
      uniforms: { tDiffuse: { value: null }, uDir: { value: new THREE.Vector2(1 / 400, 0) } },
      vertexShader: 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4(position.xy, 0.0, 1.0); }',
      fragmentShader: [
        'uniform sampler2D tDiffuse; uniform vec2 uDir; varying vec2 vUv;',
        'void main(){',
        '  vec3 c = texture2D(tDiffuse, vUv).rgb * 0.227027;',
        '  c += (texture2D(tDiffuse, vUv + uDir * 1.384615).rgb + texture2D(tDiffuse, vUv - uDir * 1.384615).rgb) * 0.316216;',
        '  c += (texture2D(tDiffuse, vUv + uDir * 3.230769).rgb + texture2D(tDiffuse, vUv - uDir * 3.230769).rgb) * 0.070270;',
        '  gl_FragColor = vec4(c, 1.0);',
        '}',
      ].join('\n'),
      depthTest: false, depthWrite: false,
    });
    this.postQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), this.compMat);
    this.postQuad.frustumCulled = false;
    this.postScene.add(this.postQuad);
    this._glassMaskWhite = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 1, depthWrite: false, side: THREE.DoubleSide, toneMapped: false, fog: false });
    this._glassMaskBlack = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: false, depthWrite: true, side: THREE.DoubleSide, toneMapped: false, fog: false });

    this.paintMats = new Map();
    this.alphaTileCfg = {};
    this.cfgRef = null;
    this.lightState = { head: false, tail: false, reverse: false, interior: false, underglow: false };
    this.lightColors = { head: '#f4f7ff', tail: '#ff2a1a', reverse: '#ffffff', interior: '#ffd8a8' };
    this.lightGroup = new THREE.Group(); this.lightGroup.name = 'lightFixtures';
    this.beamGroup = new THREE.Group(); this.beamGroup.name = 'volumetricBeams';
    this.underglowGroup = new THREE.Group(); this.underglowGroup.name = 'underglow';
    this.fxGroup = new THREE.Group(); this.fxGroup.name = 'fx';
    this.particles = [];
    this.particleGroup = new THREE.Group(); this.particleGroup.name = 'particles';
    this.smokeTimer = 0; this.engineOn = false; this.backfireFlash = 0;
    this.steerAngle = 0;
    this.doorStates = { L: null, R: null };
    this.toggleStates = { roof: null, wing: null };
    this.layers = []; this._layerSeq = 0; this._seqToken = 0; this._glowSprites = [];
    this.photo = { active: false, keys: {}, drag: null, fov: 34, focus: 6 };
    this._smokeTex = null;

    this.carGroup = new THREE.Group();
    this.carGroup.name = 'car';
    this.scene.add(this.carGroup);
    this.carGroup.add(this.lightGroup);
    this.carGroup.add(this.beamGroup);
    this.carGroup.add(this.underglowGroup);
    this.carGroup.add(this.fxGroup);
    this.carGroup.add(this.particleGroup);
    this.rigRoot = new THREE.Group();
    this.rigRoot.name = 'anim-rig';
    this.scene.add(this.rigRoot);
    this.skinnedParts = [];
    this._glassMeshes = [];
    this.wheelRigs = [];
    this.animCache = new Map();
    this.rootRig = null;
    this.anim = { anim: null, parsed: null, frames: 0, fps: 30, time: 0, playing: false, speed: 1, loop: true, duration: 0, lastTick: 0 };
    this.onAnimFrame = null;
    this.manifest = null;
    this.partCache = new Map();
    this.texCache = new Map();
    this.matCache = new Map();
    this.gltfLoader = new GLTFLoader();
    this.texLoader = new THREE.TextureLoader();
    this.rebuildSeq = 0;
    this.paintMat = new THREE.MeshPhysicalMaterial({
      color: new THREE.Color('#ff5b1f'), metalness: 0.72, roughness: 0.27,
      clearcoat: 0.9, clearcoatRoughness: 0.06, envMapIntensity: 1.25,
    });
    this._bindPhotoEvents();
    this.tween = null;
    this.fit = { target: new THREE.Vector3(0, 0.55, 0), dist: 7.4 };
    this.resize();
    this._lastW = 0; this._lastH = 0;
    new ResizeObserver(() => this.resize()).observe(this.stage);
    this._tick = this._tick.bind(this);
    requestAnimationFrame(this._tick);
    canvas.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
  }

  _buildStudioEnvironment() {
    // Studio HDR environment built in-scene: dark shell + soft-edged emissive softboxes.
    // Gives car paint distinct key/rim highlight streaks and deep shadow side reflections,
    // unlike the uniformly bright stock RoomEnvironment which flattened everything.
    const env = new THREE.Scene();
    const shellMat = new THREE.ShaderMaterial({
      uniforms: { uTop: { value: new THREE.Color(0x394656) }, uBottom: { value: new THREE.Color(0x0a0c10) } },
      vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: [
        'uniform vec3 uTop; uniform vec3 uBottom; varying vec3 vDir;',
        'void main(){',
        '  float t = smoothstep(-0.45, 0.9, vDir.y);',
        '  vec3 c = mix(uBottom, uTop, t);',
        '  gl_FragColor = vec4(c, 1.0);',
        '}',
      ].join('\n'),
      side: THREE.BackSide, depthWrite: false, toneMapped: false,
    });
    env.add(new THREE.Mesh(new THREE.SphereGeometry(30, 24, 16), shellMat));
    // soft-edged white panel texture for softboxes (luminance falloff to the edges)
    const W = 96, H = 48, cv = document.createElement('canvas'); cv.width = W; cv.height = H;
    const ctx = cv.getContext('2d'); const img = ctx.createImageData(W, H);
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        const nx = ((x + 0.5) / W) * 2 - 1, ny = ((y + 0.5) / H) * 2 - 1;
        const fx = Math.max(0, 1 - Math.pow(Math.abs(nx), 6));
        const fy = Math.max(0, 1 - Math.pow(Math.abs(ny), 6));
        const v = Math.round(255 * Math.pow(fx * fy, 0.75));
        const i = (y * W + x) * 4;
        img.data[i] = img.data[i + 1] = img.data[i + 2] = v; img.data[i + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const softTex = new THREE.CanvasTexture(cv);
    softTex.colorSpace = THREE.NoColorSpace;
    const addBox = (w, h, intensity, hex, pos, rot) => {
      const mat = new THREE.MeshBasicMaterial({
        map: softTex, color: new THREE.Color(hex).multiplyScalar(intensity),
        side: THREE.DoubleSide, toneMapped: false, depthWrite: false,
      });
      const m = new THREE.Mesh(new THREE.PlaneGeometry(w, h), mat);
      m.position.set(pos[0], pos[1], pos[2]);
      if (rot) m.rotation.set(rot[0], rot[1], rot[2]);
      env.add(m);
    };
    // overhead key softbox (long roof / hood highlight)
    addBox(7.4, 2.2, 6.2, '#fff5e8', [0.6, 7.2, 0.4], [Math.PI / 2, 0, 0.12]);
    // left cool vertical strip (long side reflection + cool fill)
    addBox(2.2, 5.2, 4.4, '#cfe2ff', [-7.2, 3.0, 1.4], [0, Math.PI / 2, 0]);
    // rear-right warm kicker strip
    addBox(2.0, 4.4, 4.8, '#ffe2c4', [5.4, 3.2, -5.6], [0, -Math.PI * 0.72, 0]);
    // low front fill so bumpers do not go pitch black
    addBox(5.0, 1.3, 1.7, '#dbe8ff', [1.2, 1.1, 7.2], [-0.28, -0.12, 0]);
    // front-right side fill panel envelope (soft wraparound fill)
    addBox(3.6, 2.2, 1.6, '#e6edf5', [7.0, 1.6, 2.6], [0, -Math.PI * 0.38, 0]);
    // small front-top accent strip for hood highlight separation
    addBox(3.2, 0.55, 2.6, '#ffffff', [-1.2, 5.6, 4.4], [Math.PI * 0.32, 0.15, 0]);
    // slim overhead light tubes: long liquid-like highlight streaks across roof / hood / shoulders,
    // the signature cue that makes a clearcoat read as wet glossy lacquer instead of matte film
    addBox(8.6, 0.50, 9.0, '#ffffff', [0.4, 6.7, 2.7], [Math.PI / 2, 0, 0]);
    addBox(8.6, 0.36, 4.6, '#e8f0ff', [0.2, 6.3, -3.5], [Math.PI / 2, 0, 0.06]);
    // faint floor bounce
    addBox(12, 12, 0.42, '#aab8cc', [0, -0.6, 0], [-Math.PI / 2, 0, 0]);
    const pmrem = new THREE.PMREMGenerator(this.renderer);
    const tex = pmrem.fromScene(env, 0.045).texture;
    pmrem.dispose();
    env.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material && o.material !== shellMat) o.material.dispose();
    });
    shellMat.dispose(); softTex.dispose();
    return tex;
  }

  _buildStage() {
    this.hemi = new THREE.HemisphereLight(0xd6e4ff, 0x2a1c12, 0.55);
    this.scene.add(this.hemi);

    // environment shell: large inward-facing sphere with a vertical gradient
    this.backdropMat = new THREE.ShaderMaterial({
      uniforms: {
        uTop: { value: new THREE.Color('#0b0f16') }, uBottom: { value: new THREE.Color('#1a2230') },
        uFogColor: { value: new THREE.Color('#1a2633') }, uFogMix: { value: 0.0 },
      },
      vertexShader: 'varying vec3 vDir; void main(){ vDir = normalize(position); gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      fragmentShader: [
        'uniform vec3 uTop; uniform vec3 uBottom; uniform vec3 uFogColor; uniform float uFogMix; varying vec3 vDir;',
        'void main(){',
        '  float t = clamp(vDir.y * 0.5 + 0.5, 0.0, 1.0);',
        '  vec3 col = mix(uBottom, uTop, smoothstep(0.42, 0.92, t));',
        '  col = mix(col, uFogColor, clamp(uFogMix, 0.0, 0.85));',
        '  gl_FragColor = vec4(col, 1.0);',
        '  #include <colorspace_fragment>',
        '}',
      ].join('\n'),
      side: THREE.BackSide, depthWrite: false, depthTest: false,
    });
    this.backdrop = new THREE.Mesh(new THREE.SphereGeometry(80, 32, 20), this.backdropMat);
    this.backdrop.renderOrder = -10;
    this.backdrop.frustumCulled = false;
    this.scene.add(this.backdrop);
    this.scene.background = null;

    this.ground = new THREE.Mesh(
      new THREE.PlaneGeometry(120, 120),
      new THREE.MeshStandardMaterial({ color: 0x0b0d11, roughness: 0.62, metalness: 0.3 })
    );
    this.ground.rotation.x = -Math.PI / 2;
    this.ground.position.y = -0.1;
    this.ground.receiveShadow = true;
    this.scene.add(this.ground);

    // stage floor: dielectric/matte-ish so the studio environment does not mirror as a bright halo around the car
    this.podiumMat = new THREE.MeshStandardMaterial({ color: 0x151920, roughness: 0.58, metalness: 0.06 });
    const podium = new THREE.Mesh(new THREE.CylinderGeometry(3.5, 3.62, 0.1, 96), this.podiumMat);
    podium.position.y = -0.05;
    podium.receiveShadow = true;
    podium.castShadow = false;
    this.scene.add(podium);

    this.plateMat = new THREE.MeshStandardMaterial({ color: 0x1a1e26, roughness: 0.64, metalness: 0.04 });
    const topPlate = new THREE.Mesh(new THREE.CircleGeometry(3.48, 96), this.plateMat);
    topPlate.rotation.x = -Math.PI / 2;
    topPlate.position.y = 0.002;
    topPlate.receiveShadow = true;
    this.scene.add(topPlate);

    // Underglow floor lighting: analytic line-light contribution from the curved underbody strip lamps,
    // evaluated per fragment on the stage floor materials (no decal planes / no textures).
    this.ugUniforms = {
      uUgA: { value: Array.from({ length: 16 }, () => new THREE.Vector3()) },
      uUgB: { value: Array.from({ length: 16 }, () => new THREE.Vector3()) },
      uUgCount: { value: 0 },
      uUgCol: { value: new THREE.Color(0x19e3ff) },
      uUgStrength: { value: 0.0 },
      uUgWidth: { value: 0.46 },
    };
    const injectUgFloor = (mat) => {
      mat.onBeforeCompile = (shader) => {
        Object.assign(shader.uniforms, this.ugUniforms);
        shader.vertexShader = shader.vertexShader
          .replace('#include <common>', '#include <common>\nvarying vec3 vUgWorld;')
          .replace('#include <begin_vertex>', '#include <begin_vertex>\nvUgWorld = (modelMatrix * vec4(transformed, 1.0)).xyz;');
        shader.fragmentShader = shader.fragmentShader
          .replace('#include <common>', [
            '#include <common>',
            'varying vec3 vUgWorld;',
            'uniform vec3 uUgA[16];',
            'uniform vec3 uUgB[16];',
            'uniform int uUgCount;',
            'uniform vec3 uUgCol;',
            'uniform float uUgStrength;',
            'uniform float uUgWidth;',
          ].join('\n'))
          .replace('#include <opaque_fragment>', [
            'if (uUgStrength > 0.0001 && uUgCount > 0) {',
            '  float ugGlow = 0.0;',
            '  vec2 up = vUgWorld.xz;',
            '  for (int i = 0; i < 16; i++) {',
            '    if (i >= uUgCount) break;',
            '    vec2 a = uUgA[i].xz;',
            '    vec2 ba = uUgB[i].xz - a;',
            '    vec2 pa = up - a;',
            '    float hh = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-5), 0.0, 1.0);',
            '    vec2 dd = pa - ba * hh;',
            '    float r2 = dot(dd, dd);',
            '    float w2 = uUgWidth * uUgWidth;',
            '    float g = exp(-r2 / w2) + 0.32 * exp(-r2 / (w2 * 3.0));',
            '    g *= smoothstep(0.25, 0.8, normal.y);',
            '    ugGlow += g;',
            '  }',
            '  outgoingLight += uUgCol * (uUgStrength * ugGlow);',
            '}',
            '#include <opaque_fragment>',
          ].join('\n'));
      };
      mat.customProgramCacheKey = () => 'ug-floor-v1';
      mat.needsUpdate = true;
    };
    injectUgFloor(this.ground.material);
    injectUgFloor(this.podiumMat);
    injectUgFloor(this.plateMat);

    // soft contact shadow under the car so it never looks like it is floating
    this.contactShadow = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        map: this._contactShadowTexture(), color: 0xffffff, transparent: true, opacity: 0.92,
        depthWrite: false, toneMapped: false, fog: false,
      })
    );
    this.contactShadow.rotation.x = -Math.PI / 2;
    this.contactShadow.position.set(0, 0.018, 0);
    this.contactShadow.renderOrder = 1;
    this.contactShadow.visible = false;
    this.scene.add(this.contactShadow);

    // per-tyre contact shadows (dense patch where rubber meets the podium)
    this.tireShadowGroup = new THREE.Group();
    this.tireShadowGroup.name = 'tireContactShadows';
    this.tireShadowGroup.visible = false;
    const tireMat = new THREE.MeshBasicMaterial({
      map: this._tireShadowTexture(), color: 0xffffff, transparent: true, opacity: 0.95,
      depthWrite: false, toneMapped: false, fog: false,
    });
    for (let i = 0; i < 4; i++) {
      const tm = new THREE.Mesh(new THREE.PlaneGeometry(1, 1), tireMat);
      tm.rotation.x = -Math.PI / 2;
      tm.position.set(0, 0.02, 0);
      tm.renderOrder = 2;
      tm.visible = false;
      this.tireShadowGroup.add(tm);
    }
    this.scene.add(this.tireShadowGroup);

    const ringMat = new THREE.MeshBasicMaterial({ color: 0xff5b1f, transparent: true, opacity: 0.85, toneMapped: false });
    const ring = new THREE.Mesh(new THREE.RingGeometry(3.26, 3.3, 128), ringMat);
    ring.rotation.x = -Math.PI / 2;
    ring.position.y = 0.006;
    this.scene.add(ring);
    this.accentRing = ringMat;
    const ring2 = new THREE.Mesh(new THREE.RingGeometry(3.42, 3.435, 128), new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.13 }));
    ring2.rotation.x = -Math.PI / 2;
    ring2.position.y = 0.006;
    this.scene.add(ring2);
    // tick marks around the turntable
    const tickGeo = new THREE.BoxGeometry(0.035, 0.006, 0.12);
    const tickMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.22 });
    for (let i = 0; i < 48; i++) {
      const a = (i / 48) * Math.PI * 2;
      const t = new THREE.Mesh(tickGeo, tickMat);
      t.position.set(Math.cos(a) * 3.58, 0.001, Math.sin(a) * 3.58);
      t.rotation.y = -a;
      this.scene.add(t);
    }
  }

  _buildLights() {
    // Studio lights are rebuilt from scene state (up to 3 configurable lights).
    this.studioGroup = new THREE.Group();
    this.studioGroup.name = 'studioLights';
    this.scene.add(this.studioGroup);
  }

  ENV_SHELLS() {
    return {
      dark: { top: '#0b0f16', bottom: '#1a2230', ground: 0x1c212b, groundR: 0.68, groundM: 0.08, podium: 0x252b36, plate: 0x2d3340, hemiSky: 0xd6e4ff, hemiGround: 0x1c130d, hemiInt: 0.42, envInt: 1.52, exposure: 1.06, fog: '#1a2633' },
      dawn: { top: '#1b2740', bottom: '#d98e63', ground: 0x1a1412, groundR: 0.55, groundM: 0.25, podium: 0x211b1a, plate: 0x2a2220, hemiSky: 0xffd6b0, hemiGround: 0x2a1a12, hemiInt: 0.4, envInt: 1.15, exposure: 1.0, fog: '#8a6a63' },
      day: { top: '#5f83ab', bottom: '#e6eef5', ground: 0x8f98a2, groundR: 0.82, groundM: 0.04, podium: 0xa4adb7, plate: 0xb0b8c0, hemiSky: 0xffffff, hemiGround: 0x7f858c, hemiInt: 0.5, envInt: 0.95, exposure: 0.9, fog: '#cfd9e3' },
      dusk: { top: '#2a1a35', bottom: '#d86a4a', ground: 0x1c1418, groundR: 0.55, groundM: 0.25, podium: 0x2a1e22, plate: 0x32252a, hemiSky: 0xffb27a, hemiGround: 0x1d1216, hemiInt: 0.38, envInt: 1.15, exposure: 1.0, fog: '#6b4a55' },
      midnight: { top: '#04060c', bottom: '#131c32', ground: 0x141922, groundR: 0.62, groundM: 0.08, podium: 0x1c222d, plate: 0x232a35, hemiSky: 0x6b7cff, hemiGround: 0x05060a, hemiInt: 0.26, envInt: 0.82, exposure: 1.1, fog: '#0c1526' },
    };
  }

  applySceneState(scene) {
    const sc = scene || normSceneState({});
    this._idleRev = (this._idleRev || 0) + 1;
    this.sceneState = sc;
    this.aoEnabled = !!sc.ao;
    this.taaEnabled = !!sc.taa;
    this._histValid = false;
    const r = this.renderer;
    r.shadowMap.enabled = !!sc.shadows;
    r.shadowMap.type = THREE.PCFShadowMap;
    r.shadowMap.needsUpdate = true;
    const scale = Math.max(0.5, Math.min(2, Number(sc.renderScale) || 1));
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2) * scale);
    this._lastW = 0; this._lastH = 0;
    this.resize();
    // environment shell
    const isCustom = sc.env === 'custom';
    const env = this.ENV_SHELLS()[sc.env] || this.ENV_SHELLS().dark;
    r.toneMappingExposure = isCustom ? 1.0 : (Number.isFinite(env.exposure) ? env.exposure : 1.0);
    this._applyEnvironment(sc, env, isCustom);
    this.backdrop.visible = !(isCustom && this._envState.tex);
    if (!isCustom) {
      this.backdropMat.uniforms.uTop.value.set(env.top);
      this.backdropMat.uniforms.uBottom.value.set(env.bottom);
    }
    const fd = Math.max(0, Math.min(1, Number.isFinite(Number(sc.fogDensity)) ? Number(sc.fogDensity) : 0.2));
    const fogCol = new THREE.Color(env.fog || '#1a2633');
    this.backdropMat.uniforms.uFogColor.value.copy(fogCol);
    this.backdropMat.uniforms.uFogMix.value = fd * 0.34;
    if (fd > 0.004) {
      if (!this.scene.fog) this.scene.fog = new THREE.FogExp2(fogCol.getHex(), 0.0);
      this.scene.fog.color.copy(fogCol);
      this.scene.fog.density = fd * 0.22;
    } else {
      this.scene.fog = null;
    }
    this.ground.material.color.setHex(env.ground);
    this.ground.material.roughness = env.groundR;
    this.ground.material.metalness = env.groundM;
    this.podiumMat.color.setHex(env.podium);
    this.plateMat.color.setHex(env.plate);
    this.hemi.color.setHex(env.hemiSky);
    this.hemi.groundColor.setHex(env.hemiGround);
    this.hemi.intensity = isCustom ? Math.min(0.28, env.hemiInt) : env.hemiInt;
    // studio lights (dispose old shadow maps first so repeated scene edits do not leak GPU memory)
    while (this.studioGroup.children.length) {
      const old = this.studioGroup.children[0];
      if (old && old.isLight && old.shadow && old.shadow.map) { old.shadow.map.dispose(); old.shadow.map = null; }
      this.studioGroup.remove(old);
    }
    const soft = Math.max(0, Math.min(3, Number(sc.shadowSoft) || 0));
    if (sc.studioOn) {
      (sc.studio || []).slice(0, 3).forEach((st, i) => {
        if (!st || !st.enabled) return;
        const col = new THREE.Color(st.color || '#ffffff');
        const inten = Math.max(0, Number(st.intensity) || 0);
        const p = st.pos || [3, 5, 3], t = st.target || [0, 0.5, 0];
        let light, targetObj = null;
        if (st.type === 'point') {
          light = new THREE.PointLight(col, inten * 22, 40, 2);
          light.position.set(p[0], p[1], p[2]);
        } else if (st.type === 'directional') {
          light = new THREE.DirectionalLight(col, inten);
          light.position.set(p[0], p[1], p[2]);
          targetObj = new THREE.Object3D(); targetObj.position.set(t[0], t[1], t[2]);
        } else {
          const ang = st.type === 'area' ? 72 : Math.max(8, Math.min(86, Number(st.angle) || 40));
          light = new THREE.SpotLight(col, inten * 26, 45, THREE.MathUtils.degToRad(ang), st.type === 'area' ? 1.0 : 0.45, 2);
          light.position.set(p[0], p[1], p[2]);
          targetObj = new THREE.Object3D(); targetObj.position.set(t[0], t[1], t[2]);
        }
        if (st.shadow && sc.shadows) {
          light.castShadow = true;
          if (light.shadow) {
            // 2048 is plenty for a ~12m car stage (≈6mm/texel) and 4x cheaper than 4096 on weak GPUs;
            // the Vogel-disk PCF in installSoftShadowChunk() turns it into a smooth penumbra.
            const maxTex = this.renderer.capabilities.maxTextureSize || 2048;
            const mapSz = i === 0 ? (maxTex >= 2048 ? 2048 : 1024) : 1024;
            light.shadow.mapSize.set(mapSz, mapSz);
            if (light.shadow.camera) {
              const cam = light.shadow.camera;
              if (cam.isOrthographicCamera) { cam.left = -6; cam.right = 6; cam.top = 6; cam.bottom = -6; cam.near = 0.5; cam.far = 30; }
              else { cam.near = 0.3; cam.far = 40; }
              cam.updateProjectionMatrix();
            }
            light.shadow.bias = -0.00022; light.shadow.normalBias = 0.032;
            // penumbra radius in shadow-map texels (consumed by the Vogel disk sampler)
            light.shadow.radius = light.isDirectionalLight ? (2.2 + soft * 2.3) : (1.2 + soft * 1.1);
          }
        }
        if (targetObj) { light.target = targetObj; this.studioGroup.add(targetObj); }
        this.studioGroup.add(light);
      });
    }
    for (const bm of (this._beamMats || [])) { if (bm && bm.uniforms && bm.uniforms.uFog) bm.uniforms.uFog.value = fd; }
    this.scene.traverse((o) => { if (o.isMesh && o.material) { const ms = Array.isArray(o.material) ? o.material : [o.material]; ms.forEach((m) => { if (m) m.needsUpdate = true; }); } });
  }

  _contactShadowTexture() {
    if (this._contactTex) return this._contactTex;
    const SZ = 160;
    const cv = document.createElement('canvas'); cv.width = cv.height = SZ;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(SZ, SZ);
    for (let y = 0; y < SZ; y++) {
      const ny = ((y + 0.5) / SZ) * 2 - 1;
      for (let x = 0; x < SZ; x++) {
        const nx = ((x + 0.5) / SZ) * 2 - 1;
        // rounded-rect superellipse footprint: denser under the body, soft edge falloff
        const d = Math.pow(Math.pow(Math.abs(nx), 2.6) + Math.pow(Math.abs(ny), 2.6), 1 / 2.6);
        const a = Math.pow(Math.max(0, 1 - d), 1.45) * 0.96;
        const i = (y * SZ + x) * 4;
        img.data[i] = 0; img.data[i + 1] = 0; img.data[i + 2] = 0; img.data[i + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    this._contactTex = new THREE.CanvasTexture(cv);
    this._contactTex.colorSpace = THREE.NoColorSpace;
    return this._contactTex;
  }

  _tireShadowTexture() {
    if (this._tireTex) return this._tireTex;
    const SZ = 96;
    const cv = document.createElement('canvas'); cv.width = cv.height = SZ;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(SZ, SZ);
    for (let y = 0; y < SZ; y++) {
      const ny = ((y + 0.5) / SZ) * 2 - 1;
      for (let x = 0; x < SZ; x++) {
        const nx = ((x + 0.5) / SZ) * 2 - 1;
        const d = Math.sqrt(nx * nx * 0.82 + ny * ny * 0.82);
        // dense contact core under the tyre patch with a soft halo
        const core = Math.pow(Math.max(0, 1 - d), 1.15) * 0.94;
        const halo = Math.pow(Math.max(0, 1 - Math.min(1, d * 1.25)), 2.6) * 0.34;
        const a = Math.min(1, core + halo);
        const i = (y * SZ + x) * 4;
        img.data[i] = 0; img.data[i + 1] = 0; img.data[i + 2] = 0; img.data[i + 3] = Math.round(a * 255);
      }
    }
    ctx.putImageData(img, 0, 0);
    this._tireTex = new THREE.CanvasTexture(cv);
    this._tireTex.colorSpace = THREE.NoColorSpace;
    return this._tireTex;
  }

  _applyEnvironment(sc, env, isCustom) {
    const st = this._envState;
    if (!isCustom) {
      st.token = (st.token || 0) + 1; st.loading = false;
      this.scene.environment = this.roomEnv;
      this.scene.environmentIntensity = env.envInt;
      this.scene.background = null;
      this.scene.backgroundIntensity = 1;
      return;
    }
    const rawFile = String(sc.envPath || sc.envFile || '').trim();
    const inten = Math.max(0.2, Math.min(3, Number(sc.envIntensity) || 1));
    if (!rawFile) { this._envFallback(env); return; }
    const isPath = !!(sc.envPath || /[\\/]|^[A-Za-z]:/.test(rawFile));
    const file = rawFile;
    if (st.file === file && (st.tex || st.loading)) {
      if (st.tex) { this.scene.environment = st.pmrem || this.roomEnv; this.scene.environmentIntensity = inten; this.scene.background = st.tex; this.scene.backgroundIntensity = inten; }
      return;
    }
    st.file = file; st.loading = true; const token = ++st.token;
    st.tex = null; st.pmrem = null;
    fetch('/api/hdri/preview?' + (isPath ? ('path=' + encodeURIComponent(file)) : ('name=' + encodeURIComponent(file))) + '&v=hdr3').then((res) => {
      if (!res.ok) throw new Error('HDR preview HTTP ' + res.status);
      return res.arrayBuffer();
    }).then((buf) => {
      if (token !== st.token) return;
      const parsed = parseRadianceHDR(buf);
      const tex = new THREE.DataTexture(parsed.data, parsed.width, parsed.height, THREE.RGBAFormat, THREE.FloatType);
      tex.mapping = THREE.EquirectangularReflectionMapping;
      tex.colorSpace = THREE.LinearSRGBColorSpace;
      tex.minFilter = THREE.LinearFilter; tex.magFilter = THREE.LinearFilter;
      tex.wrapS = THREE.RepeatWrapping; tex.wrapT = THREE.ClampToEdgeWrapping;
      tex.needsUpdate = true;
      const pm = new THREE.PMREMGenerator(this.renderer);
      let envTex = null;
      try { envTex = pm.fromEquirectangular(tex).texture; } catch (e) { console.error(e); }
      pm.dispose();
      if (token !== st.token) { tex.dispose(); return; }
      st.tex = tex; st.pmrem = envTex; st.loading = false;
      this.scene.environment = envTex || this.roomEnv;
      this.scene.background = tex;
      const cur = this.sceneState || sc;
      const i2 = Math.max(0.2, Math.min(3, Number(cur.envIntensity) || 1));
      this.scene.environmentIntensity = i2; this.scene.backgroundIntensity = i2;
      this.backdrop.visible = false;
      this._histValid = false;
      this._idleRev = (this._idleRev || 0) + 1;
    }).catch((err) => {
      if (token !== st.token) return;
      st.loading = false; st.tex = null; st.pmrem = null;
      console.error('custom env load failed', err);
      if (typeof toast === 'function') toast('自定义环境贴图加载失败，已回退到暗棚', 'err');
      this._envFallback(env);
    });
    // while loading use a neutral copy of the fallback environment
    this.scene.environment = this.roomEnv; this.scene.environmentIntensity = env.envInt; this.scene.background = null;
  }

  _envFallback(env) {
    this.scene.environment = this.roomEnv;
    this.scene.environmentIntensity = env.envInt;
    this.scene.background = null;
    this.backdrop.visible = true;
  }

  _ensureRT(w, h) {
    const dpr = this.renderer.getPixelRatio();
    const rw = Math.max(64, Math.floor(w * dpr)), rh = Math.max(64, Math.floor(h * dpr));
    if (this.rt && this.rt.width === rw && this.rt.height === rh) return;
    const disposeRT = (t) => { if (!t) return; if (t.depthTexture) t.depthTexture.dispose(); t.dispose(); };
    disposeRT(this.rt); disposeRT(this.glassRT); disposeRT(this.compRT[0]); disposeRT(this.compRT[1]); disposeRT(this.beamRT); disposeRT(this.bloomA); disposeRT(this.bloomB); disposeRT(this.glowRT);
    const dt = new THREE.DepthTexture(rw, rh);
    dt.format = THREE.DepthFormat; dt.type = THREE.UnsignedIntType;
    dt.minFilter = THREE.NearestFilter; dt.magFilter = THREE.NearestFilter;
    this.rt = new THREE.WebGLRenderTarget(rw, rh, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: true, depthTexture: dt });
    this.rt.texture.colorSpace = THREE.SRGBColorSpace;
    const gw = Math.max(64, rw >> 1), gh = Math.max(64, rh >> 1);
    this.glassRT = new THREE.WebGLRenderTarget(gw, gh, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: true });
    this.glassRT.texture.colorSpace = THREE.NoColorSpace;
    const hf = (this.renderer.capabilities.isWebGL2 && this.renderer.extensions.has('EXT_color_buffer_float')) ? THREE.HalfFloatType : THREE.UnsignedByteType;
    const mkComp = () => {
      const t = new THREE.WebGLRenderTarget(rw, rh, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, format: THREE.RGBAFormat, type: hf, depthBuffer: false });
      t.texture.colorSpace = THREE.NoColorSpace;
      return t;
    };
    this.compRT = [mkComp(), mkComp()];
    const bw = Math.max(64, rw >> 1), bh = Math.max(64, rh >> 1);
    this.beamRT = new THREE.WebGLRenderTarget(bw, bh, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: false });
    this.beamRT.texture.colorSpace = THREE.NoColorSpace;
    const qw = Math.max(32, rw >> 2), qh = Math.max(32, rh >> 2);
    const mkBloom = () => {
      const t = new THREE.WebGLRenderTarget(qw, qh, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: false });
      t.texture.colorSpace = THREE.NoColorSpace;
      return t;
    };
    this.bloomA = mkBloom(); this.bloomB = mkBloom();
    this.glowRT = new THREE.WebGLRenderTarget(qw, qh, { minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, format: THREE.RGBAFormat, type: THREE.UnsignedByteType, depthBuffer: true });
    this.glowRT.texture.colorSpace = THREE.NoColorSpace;
    this.compIdx = 0; this._histValid = false;
    this._maskReady = false; this._bloomValid = false; this._maskSigVal = '';
    const u = this.compMat.uniforms;
    u.tDiffuse.value = this.rt.texture; u.tDepth.value = dt; u.tGlass.value = this.glassRT.texture; u.tBeam.value = this.beamRT.texture; u.tBloom.value = this.bloomA.texture;
    u.uTexel.value.set(1 / rw, 1 / rh); u.uSize.value.set(rw, rh);
    u.uNear.value = this.camera.near; u.uFar.value = this.camera.far;
  }

  _renderGlassMask() {
    if (!this.glassRT || !this.rt) return;
    const car = this.carGroup;
    const savedMeshes = [], savedVis = [];
    for (const ch of this.scene.children) { if (ch !== car) { savedVis.push([ch, ch.visible]); ch.visible = false; } }
    for (const fg of [this.lightGroup, this.beamGroup, this.underglowGroup, this.fxGroup, this.particleGroup]) { savedVis.push([fg, fg.visible]); fg.visible = false; }
    car.traverse((o) => {
      if (!o.isMesh) return;
      savedMeshes.push([o, o.material]);
      o.material = o.userData && o.userData.glassMatName ? this._glassMaskWhite : this._glassMaskBlack;
    });
    const r = this.renderer;
    const prevColor = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
    const prevFog = this.scene.fog;
    this.scene.fog = null; // fog colour must never bleed into the glass / glow masks
    r.setClearColor(0x000000, 1);
    r.setRenderTarget(this.glassRT);
    r.clear();
    r.render(this.scene, this.camera);
    this.scene.fog = prevFog;
    r.setClearColor(prevColor, prevAlpha);
    for (const [o, m] of savedMeshes) o.material = m;
    for (const [o, v] of savedVis) o.visible = v;
  }

  _glowMatFor(tex) {
    if (!this._glowMatCache) this._glowMatCache = new Map();
    let m = this._glowMatCache.get(tex);
    if (!m) {
      m = new THREE.MeshBasicMaterial({ map: tex, color: 0xffffff, toneMapped: false, depthWrite: true, depthTest: true, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, transparent: true, fog: false });
      this._glowMatCache.set(tex, m);
    }
    return m;
  }

  _renderGlowMask() {
    if (!this.glowRT) return false;
    if (!this._glowBlack) this._glowBlack = new THREE.MeshBasicMaterial({ color: 0x000000, toneMapped: false, depthWrite: true, depthTest: true, side: THREE.DoubleSide, fog: false });
    const car = this.carGroup;
    const savedVis = [], savedMeshes = [];
    let glowCount = 0;
    for (const ch of this.scene.children) { if (ch !== car) { savedVis.push([ch, ch.visible]); ch.visible = false; } }
    for (const fg of [this.lightGroup, this.beamGroup, this.underglowGroup, this.fxGroup, this.particleGroup]) {
      if (!fg) continue;
      savedVis.push([fg, fg.visible]); fg.visible = false;
    }
    car.traverse((o) => {
      if (!o.isMesh) return;
      savedMeshes.push([o, o.material]);
      const ud = o.userData || {};
      // windows / transparent glass must not occlude interior lamps in the glow pass
      if (ud.glassMatName) { savedVis.push([o, o.visible]); o.visible = false; return; }
      const isLamp = !!(ud.lightMatName || ud.interiorMatName);
      const m = o.material;
      if (isLamp && m && m.emissiveMap && Number(m.emissiveIntensity) > 0.05 && o.visible) {
        o.material = this._glowMatFor(m.emissiveMap);
        glowCount++;
      } else {
        o.material = this._glowBlack;
      }
    });
    if (glowCount > 0) {
      const r = this.renderer;
      const prevBg = this.scene.background, prevColor = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
      const prevFog = this.scene.fog;
      this.scene.background = null;
      this.scene.fog = null; // fogged black occluder would turn into a bright fog-coloured silhouette in the glow mask
      r.setRenderTarget(this.glowRT);
      r.setClearColor(0x000000, 1);
      r.clear();
      r.render(this.scene, this.camera);
      this.scene.fog = prevFog;
      r.setClearColor(prevColor, prevAlpha);
      this.scene.background = prevBg;
    }
    for (const [o, m] of savedMeshes) o.material = m;
    for (const [ch, v] of savedVis) ch.visible = v;
    return glowCount > 0;
  }

  _renderFrame(opts = {}) {
    const w = opts.width || this.stage.clientWidth || 800, h = opts.height || this.stage.clientHeight || 500;
    if (!this.rt) this._ensureRT(w, h);
    const r = this.renderer, u = this.compMat.uniforms;
    this._ensureRT(w, h);
    const photoOn = opts.capture || this.photo.active;
    const prePhoto = (typeof S !== 'undefined' && S.photo) ? S.photo : null;
    const taaOn = this.taaEnabled && !opts.capture;
    // subpixel jitter for temporal AA (Halton 2,3)
    if (taaOn) {
      const j = Viewer._halton(this._taaFrame++, 2, 3);
      this.camera.setViewOffset(w, h, j[0] - 0.5, j[1] - 0.5, w, h);
    } else {
      this.camera.clearViewOffset();
    }
    this.camera.updateProjectionMatrix();
    this._sortGlass();
    r.setRenderTarget(this.rt);
    r.clear();
    r.render(this.scene, this.camera);
    if (!taaOn) { this.camera.clearViewOffset(); this.camera.updateProjectionMatrix(); }
    // glass / glow masks only change with the camera or the car pose: skip the two extra
    // full-car mask passes (and the bloom blur) when nothing moved.
    const needMask = this._maskSig() !== this._maskSigVal || !this._maskReady;
    if (needMask) this._renderGlassMask();
    if (taaOn) { this.camera.clearViewOffset(); this.camera.updateProjectionMatrix(); }
    // lamp / interior emissive bloom: dedicated emissive mask pass (1/4 res) + separable blur (2 passes)
    const lsNow = this.lightState || {};
    const wantGlow = !!(lsNow.head || lsNow.tail || lsNow.interior || lsNow.reverse);
    if (this.bloomA && this.bloomB) {
      if (needMask || (wantGlow && !this._bloomValid)) {
        const hasGlow = this._renderGlowMask();
        if (hasGlow) {
          const q = this.postQuad;
          const bx = 1 / this.bloomA.width, by = 1 / this.bloomA.height;
          const blur = (src, dst, dx, dy) => {
            this.bloomBlurMat.uniforms.tDiffuse.value = src.texture;
            this.bloomBlurMat.uniforms.uDir.value.set(dx, dy);
            q.material = this.bloomBlurMat;
            r.setRenderTarget(dst); r.clear(); r.render(this.postScene, this.postCam);
          };
          blur(this.glowRT, this.bloomB, bx, 0);
          blur(this.bloomB, this.bloomA, 0, by);
          for (const k of [1.25, 1.8]) {
            blur(this.bloomA, this.bloomB, bx * k, 0);
            blur(this.bloomB, this.bloomA, 0, by * k);
          }
          q.material = this.compMat;
          this._bloomValid = true;
        } else {
          this._bloomValid = false;
        }
        // only cache the masks once glow state is settled (or when no lamp is on)
        if (this._bloomValid || !wantGlow) {
          this._maskSigVal = this._maskSig();
          this._maskReady = true;
        }
      }
      if (this._bloomValid) {
        u.tBloom.value = this.bloomA.texture;
        u.uBloom.value = 1.15;
      } else {
        u.uBloom.value = 0.0;
      }
    } else {
      u.uBloom.value = 0.0;
    }
    // volumetric beams: dedicated additive pass at half res, soft-faded against scene depth
    if (this.beamRT && this.beamGroup && this.beamGroup.children.length) {
      const prevColor = r.getClearColor(new THREE.Color()), prevAlpha = r.getClearAlpha();
      for (const bm of this._beamMats) {
        if (!bm || !bm.uniforms) continue;
        if (bm.uniforms.tDepth) bm.uniforms.tDepth.value = this.rt.depthTexture;
        if (bm.uniforms.uNear) bm.uniforms.uNear.value = this.camera.near;
        if (bm.uniforms.uFar) bm.uniforms.uFar.value = this.camera.far;
        if (bm.uniforms.uBeamRes) bm.uniforms.uBeamRes.value.set(this.beamRT.width, this.beamRT.height);
      }
      const prevBg = this.scene.background;
      this.scene.background = null; // background ignores camera layers; don't draw it into the beam buffer
      this.camera.layers.set(2);
      r.setRenderTarget(this.beamRT);
      r.setClearColor(0x000000, 0);
      r.clear();
      r.render(this.scene, this.camera);
      this.scene.background = prevBg;
      r.setClearColor(prevColor, prevAlpha);
      this.camera.layers.set(0);
      u.uBeam.value = 1.0;
    } else {
      u.uBeam.value = 0.0;
    }
    const p = (typeof S !== 'undefined' && S.photo) ? S.photo : null;
    const dof = !!(photoOn && p && Number(p.aperture) > 0.001);
    // camera change detection for TAA history weight
    let moving = false;
    if (this._prevCamPos.distanceToSquared(this.camera.position) > 2e-4 || this._prevCamQuat.angleTo(this.camera.quaternion) > 0.0015) moving = true;
    const prev = this.compRT[1 - this.compIdx];
    const cur = this.compRT[this.compIdx];
    u.tHistory.value = prev.texture;
    u.tDiffuse.value = this.rt.texture;
    u.tGlass.value = this.glassRT.texture;
    u.uAO.value = this.aoEnabled ? 1 : 0;
    u.uAOStrength.value = Number(this.aoStrength) || 2.4;
    u.uTanHalf.value = Math.tan(THREE.MathUtils.degToRad((Number(this.camera.fov) || 34) * 0.5));
    u.uAspect.value = Number(this.camera.aspect) || 1.6;
    u.uGlass.value = 1;
    u.uTAA.value = taaOn ? 1 : 0;
    u.uHistoryOk.value = this._histValid ? 1 : 0;
    u.uBlend.value = moving ? 0.32 : 0.12;
    u.uAperture.value = dof ? Number(p.aperture) : 0;
    u.uFocus.value = dof ? Math.max(0.4, Number(p.focus) || 6) : 10;
    this.postQuad.material = this.compMat;
    r.setRenderTarget(cur);
    r.render(this.postScene, this.postCam);
    this.postQuad.material = this.blitMat;
    this.blitMat.uniforms.tDiffuse.value = cur.texture;
    r.setRenderTarget(null);
    r.render(this.postScene, this.postCam);
    this.postQuad.material = this.compMat;
    this.compIdx = 1 - this.compIdx;
    this._prevCamPos.copy(this.camera.position);
    this._prevCamQuat.copy(this.camera.quaternion);
    this._histValid = taaOn;
  }

  static _halton(i, b1, b2) {
    const f = (idx, base) => { let r = 0, f = 1 / base, n = idx + 1; while (n > 0) { r += f * (n % base); n = Math.floor(n / base); f /= base; } return r; };
    return [f(i, b1), f(i, b2)];
  }

  resize() {
    const w = this.stage.clientWidth || 800;
    const h = this.stage.clientHeight || 500;
    if (w === this._lastW && h === this._lastH) return;
    this._lastW = w; this._lastH = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
    if (this.rt) this._ensureRT(w, h);
  }

  _tick() {
    requestAnimationFrame(this._tick);
    const now = performance.now();
    const dt = Math.min(0.1, (now - (this._lastTick || now)) / 1000);
    this._lastTick = now;
    if (this.anim && this.anim.playing && this.anim.anim && this.anim.parsed) {
      this.anim.lastTick = now;
      const dur = Math.max(0.033, this.anim.duration);
      const dir = this.anim.direction || 1;
      let t = this.anim.time + dt * this.anim.speed * dir;
      if (dir > 0 && t >= dur) {
        if (this.anim.loop) t = t % dur;
        else { t = dur; this.anim.playing = false; }
      } else if (dir < 0 && t <= 0) {
        if (this.anim.loop) t = dur + (t % dur);
        else { t = 0; this.anim.playing = false; }
      }
      this.anim.time = Math.max(0, Math.min(dur, t));
      this.applyAnimationFrame(this.anim.time * this.anim.fps);
      if (this.onAnimFrame) this.onAnimFrame(this.animInfo());
    } else if (this.anim) {
      this.anim.lastTick = now;
    }
    // advance additional animation layers (multi-slot combo / sequential playback)
    let layerMoved = false;
    if (this.layers && this.layers.length) {
      for (const L of this.layers) {
        if (!L.playing || !L.parsed) continue;
        const dur = Math.max(0.033, L.duration);
        const dir = L.direction || 1;
        let t = L.time + dt * (L.speed || 1) * dir;
        let done = false;
        if (dir > 0 && t >= dur) {
          if (L.loop) t = t % dur; else { t = dur; L.playing = false; done = true; }
        } else if (dir < 0 && t <= 0) {
          if (L.loop) t = dur + (t % dur); else { t = 0; L.playing = false; done = true; }
        }
        L.time = Math.max(0, Math.min(dur, t));
        layerMoved = true;
        if (done) { const r = L._resolve; L._resolve = null; if (r) r(L); if (this.onSlotsChange) this.onSlotsChange(); }
      }
    }
    const primaryPlaying = !!(this.anim && this.anim.playing && this.anim.parsed);
    if (layerMoved && !primaryPlaying) {
      this._composePose();
      if (this.onAnimFrame && this.anim && this.anim.anim) this.onAnimFrame(this.animInfo());
    }
    this._tickDoors(dt, now);
    this._tickToggles(dt, now);
    this._tickParticles(dt, now);
    this._tickGlowSprites();
    this._tickPhoto(dt);
    if (this.tween) {
      const t = Math.min(1, (performance.now() - this.tween.time0) / this.tween.ms);
      const e = 1 - Math.pow(1 - t, 3);
      this.camera.position.lerpVectors(this.tween.p0, this.tween.p1, e);
      this.controls.target.lerpVectors(this.tween.v0, this.tween.v1, e);
      if (t >= 1) this.tween = null;
    }
    if (!this.photo.active) this.controls.update();
    else this._controlPhotoCamera(dt);
    // on-demand rendering: when nothing moved / changed, skip the whole pipeline.
    // A periodic safety refresh (500ms) still picks up any async texture/material updates.
    if (this.photo.active || this.tween) {
      this._lastSig = ''; this._lastRenderedAt = now;
      this._renderFrame();
      return;
    }
    const sig = this._frameSig();
    const same = sig === this._lastSig;
    // render a short convergence burst (TAA needs ~40 frames after a change) before idling
    if (same && this._stillFrames >= 40 && (now - (this._lastRenderedAt || 0)) < 500) return;
    this._stillFrames = same ? this._stillFrames + 1 : 0;
    this._lastSig = sig; this._lastRenderedAt = now;
    this._renderFrame();
  }

  _frameSig() {
    const c = this.camera, t = this.controls.target;
    const f = (n) => (Math.round(n * 10000) / 10000);
    let s = [this._idleRev, this.stage.clientWidth, this.stage.clientHeight,
      f(c.position.x), f(c.position.y), f(c.position.z),
      f(c.quaternion.x), f(c.quaternion.y), f(c.quaternion.z), f(c.quaternion.w),
      f(t.x), f(t.y), f(t.z), f(c.fov), f(c.zoom)].join(',');
    const a = this.anim;
    if (a) s += '|a' + (a.time || 0).toFixed(4) + (a.playing ? 'p' : '') + (a.speed || 1) + (a.direction || 1);
    if (this.layers && this.layers.length) {
      s += '|l';
      for (const L of this.layers) s += (L.time || 0).toFixed(4) + (L.playing ? 'p' : '') + (L.speed || 1);
    }
    if (this.doorStates) {
      for (const k of ['L', 'R']) {
        const st = this.doorStates[k];
        if (st) s += '|d' + k + (st.t || 0).toFixed(4) + (st.playing ? 'p' : '') + (st.target || 0);
      }
    }
    if (this.toggleStates) {
      for (const k of ['roof', 'wing']) {
        const st = this.toggleStates[k];
        if (st) s += '|t' + k + (st.t || 0).toFixed(4) + (st.playing ? 'p' : '') + (st.target || 0);
      }
    }
    s += '|p' + this.particles.length + (this.engineOn ? 'e' : '') + (this.backfireFlash > 0 ? 'b' : '');
    s += '|st' + f(this.steerAngle || 0);
    s += '|L' + JSON.stringify(this.lightState || {}) + JSON.stringify(this.lightColors || {});
    s += '|S' + JSON.stringify(this.sceneState || {});
    return s;
  }

  // signature for the cached glass / glow masks (camera pose + car pose only; no TAA jitter)
  _maskSig() {
    const c = this.camera;
    const f = (n) => (Math.round(n * 10000) / 10000);
    let s = [this._idleRev, f(c.position.x), f(c.position.y), f(c.position.z),
      f(c.quaternion.x), f(c.quaternion.y), f(c.quaternion.z), f(c.quaternion.w),
      f(c.fov), f(c.zoom), f(c.aspect), f(c.near), f(c.far)].join(',');
    if (this.anim) s += '|' + (this.anim.time || 0).toFixed(4);
    if (this.layers) for (const L of this.layers) s += '|' + (L.time || 0).toFixed(4);
    if (this.doorStates) for (const k of ['L', 'R']) { const st = this.doorStates[k]; if (st) s += '|' + (st.t || 0).toFixed(4); }
    if (this.toggleStates) for (const k of ['roof', 'wing']) { const st = this.toggleStates[k]; if (st) s += '|' + (st.t || 0).toFixed(4); }
    return s;
  }

  _tex(url, nonColor, alpha, channel = 0) {
    if (!url) return null;
    const full = alpha && url.includes('/api/tex?') && !url.includes('&a=') ? url + '&a=1' : url;
    const ch = Number(channel || 0);
    const key = full + '|' + (nonColor ? 'nc' : 'c') + '|uv' + ch;
    if (this.texCache.has(key)) return this.texCache.get(key);
    const entry = { tex: null, cbs: [], channel: ch };
    this.texCache.set(key, entry);
    this.texLoader.load(full, (t) => {
      t.colorSpace = nonColor ? THREE.NoColorSpace : THREE.SRGBColorSpace;
      t.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
      t.wrapS = t.wrapT = THREE.RepeatWrapping;
      t.channel = ch;
      // glTF UVs have their origin at the top-left of the image, so file textures must not be flipped
      t.flipY = false;
      entry.tex = t;
      entry.cbs.forEach((fn) => { try { fn(t); } catch (e) { console.error(e); } });
      this._idleRev = (this._idleRev || 0) + 1;
    }, undefined, () => {});
    return entry;
  }

  _carbonTex(tileU, tileV) {
    const key = `carbon|${tileU}|${tileV}`;
    if (!this.carbonCache) this.carbonCache = new Map();
    if (this.carbonCache.has(key)) return this.carbonCache.get(key);
    const size = 256, cells = 8, cell = size / cells;
    const cv = document.createElement('canvas');
    cv.width = cv.height = size;
    const ctx = cv.getContext('2d');
    const img = ctx.createImageData(size, size);
    for (let y = 0; y < size; y++) {
      const v = y / cell, iv = Math.floor(v), fv = v - iv;
      for (let x = 0; x < size; x++) {
        const u = x / cell, iu = Math.floor(u), fu = u - iu;
        const over = ((iu + iv) % 4) < 2;
        let g;
        if (over) {
          const bulge = Math.pow(Math.sin(Math.PI * fu), 0.7);
          const streak = 0.72 + 0.28 * Math.sin((fu * 0.35 + 0.08) * Math.PI);
          g = 0.052 + 0.075 * bulge * streak;
        } else {
          const bulge = Math.pow(Math.sin(Math.PI * fv), 0.7);
          const streak = 0.72 + 0.28 * Math.sin((fv * 0.35 + 0.08) * Math.PI);
          g = 0.032 + 0.045 * bulge * streak;
        }
        const edge = Math.min(fu, 1 - fu, fv, 1 - fv);
        if (edge < 0.06) g *= 0.72;
        const o = (y * size + x) * 4;
        img.data[o] = Math.round(g * 255);
        img.data[o + 1] = Math.round(g * 255 * 1.03);
        img.data[o + 2] = Math.round(g * 255 * 1.1);
        img.data[o + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
    const t = new THREE.CanvasTexture(cv);
    t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(tileU, tileV);
    t.channel = 2;
    t.anisotropy = Math.min(8, this.renderer.capabilities.getMaxAnisotropy());
    this.carbonCache.set(key, t);
    return t;
  }

  _b64json(obj) {
    return btoa(unescape(encodeURIComponent(JSON.stringify(obj)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }

  _lightEmitUrl(spec, st, cols) {
    const files = spec.files || {};
    const onRel = files.emissive, maskRel = files.mask;
    if (!onRel || !maskRel) return null;
    const stStr = [st.head ? 1 : 0, st.tail ? 1 : 0, st.reverse ? 1 : 0].join(',');
    const c = { head: cols.head || '#ffffff', tail: cols.tail || '#ff2a1a', reverse: cols.reverse || '#ffffff' };
    return '/api/tex?p=' + encodeURIComponent(onRel) + '&mode=lightEmit&m=' + encodeURIComponent(maskRel)
      + '&st=' + stStr + '&c=' + this._b64json(c) + '&size=1024';
  }

  _interiorEmitUrl(spec, invert) {
    const ie = spec.interiorEmissive;
    if (!ie || !ie.diffuse || !ie.arm) return null;
    // interior lights use the diffuse texture's own colours, with ARM.R as intensity mask
    // (invert flips R for cars whose packed ARM texture is authored inverted, e.g. Zonda Cinque)
    return '/api/tex?p=' + encodeURIComponent(ie.diffuse) + '&mode=intEmit&m=' + encodeURIComponent(ie.arm)
      + (invert ? '&inv=1' : '') + '&v=3&size=1024';
  }

  _alphaTileUrls(spec, at) {
    const files = spec.files || {};
    const q = '&mode=alphaTile&t=' + at.tiles + '&s=' + at.size;
    return {
      diffuse: files.diffuse ? ('/api/tex?p=' + encodeURIComponent(files.diffuse) + q + '&a=1') : null,
      normal: files.normal ? ('/api/tex?p=' + encodeURIComponent(files.normal) + q) : null,
    };
  }

  _carbonTileUrl(cfg, kind) {
    const c1 = cfg && cfg.color1 ? cfg.color1 : '#575757';
    const c2 = cfg && cfg.color2 ? cfg.color2 : '#424242';
    const t = Math.max(1, Math.min(128, Math.round(Number(cfg && cfg.tiles) || 11)));
    const f = (cfg && cfg.finish) || 'gloss';
    const w = (cfg && cfg.weave) || 'twill';
    const k = kind === 'normal' ? 'n' : 'd';
    // preview caps at 1024 for speed; export uses the configured texSize directly
    const ps = Math.min(1024, Math.max(256, Math.round(Number(cfg && cfg.texSize) || 1024)));
    return '/api/carbon-tex?c1=' + encodeURIComponent(c1) + '&c2=' + encodeURIComponent(c2) + '&t=' + t + '&s=' + ps + '&f=' + encodeURIComponent(f) + '&w=' + encodeURIComponent(w) + '&k=' + k + '&v=c10';
  }

  _configurePaint(mat, p) {
    const type = PAINT_TYPE_LABELS[p.type] ? p.type : 'metallic';
    const num = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
    mat.color.set(p.color || '#c0392b');
    mat.metalness = Math.max(0, Math.min(1, num(p.metallic, 0.72)));
    mat.roughness = Math.max(0.02, Math.min(1, num(p.roughness, 0.27)));
    const cc = Math.max(0, Math.min(1, num(p.clearcoat, 0.85)));
    const ccr = Math.max(0.01, Math.min(1, num(p.clearcoatRoughness, 0.06)));
    mat.clearcoat = cc;
    // wet-look lacquer: very sharp coat reflections (shader lowers Three's 0.0525 roughness floor),
    // stronger environment mirror, slightly deeper/richer base colour
    mat.clearcoatRoughness = Math.max(0.01, Math.min(0.6, ccr * 0.45));
    if (type === 'metallic' || type === 'chameleon') mat.metalness = Math.min(1, mat.metalness + 0.07);
    else if (type === 'pearl') mat.metalness = Math.min(1, mat.metalness + 0.04);
    if (type !== 'matte') mat.roughness = Math.max(0.02, mat.roughness * 0.86);
    mat.ior = 1.55;
    mat.specularIntensity = 1.0;
    mat.sheen = 0; mat.sheenRoughness = 0.35; mat.iridescence = 0; mat.iridescenceIOR = 1.4;
    if (type === 'pearl') {
      mat.sheen = 1.0; mat.sheenRoughness = 0.28; mat.sheenColor.set(p.color2 || '#ffffff'); mat.iridescence = 0.25; mat.iridescenceIOR = 1.4;
    } else if (type === 'chameleon') {
      mat.sheen = 1.0; mat.sheenRoughness = 0.22; mat.sheenColor.set(p.color2 || '#ffffff'); mat.iridescence = 0.65; mat.iridescenceIOR = 1.5;
    }
    const flakeAllowed = (type === 'metallic' || type === 'pearl' || type === 'chameleon');
    const flake = flakeAllowed ? Math.max(0, Math.min(1, num(p.flake, 0.5))) : 0;
    const pf = mat.userData && mat.userData.paintFlake;
    if (pf) {
      pf.uFlake.value = flake * (type === 'pearl' ? 0.75 : 1.0);
      pf.uFlakeSize.value = 1300 + Math.max(1, Math.min(24, num(p.flakeSize, 6))) * 100;
      pf.uFlakeColor.value.set(p.color || '#ffffff').lerp(new THREE.Color('#ffffff'), 0.42);
    }
    if (mat.userData._paintType !== type) { mat.userData._paintType = type; mat.needsUpdate = true; }
    mat.envMapIntensity = 1.25 + 0.95 * cc;
    const baseCol = new THREE.Color(p.color || '#c0392b');
    mat.color.copy(baseCol).multiplyScalar(1 - 0.105 * cc);
  }

  paintMaterial(name) {
    if (this.paintMats.has(name)) {
      const m = this.paintMats.get(name);
      const p = (this.paintCfg && this.paintCfg[name]) || null;
      if (p) this._configurePaint(m, p);
      return m;
    }
    const mat = new THREE.MeshPhysicalMaterial({ color: new THREE.Color('#c0392b'), metalness: 0.72, roughness: 0.27, clearcoat: 0.85, clearcoatRoughness: 0.06, envMapIntensity: 1.25 });
    mat.name = name;
    const pf = { uFlake: { value: 0 }, uFlakeSize: { value: 2400 }, uFlakeColor: { value: new THREE.Color('#ffffff') } };
    mat.userData.paintFlake = pf;
    mat.onBeforeCompile = (shader) => {
      shader.uniforms.uFlake = pf.uFlake;
      shader.uniforms.uFlakeSize = pf.uFlakeSize;
      shader.uniforms.uFlakeColor = pf.uFlakeColor;
      shader.vertexShader = shader.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vFlakePos;')
        .replace('#include <project_vertex>', 'vFlakePos = (modelMatrix * vec4(transformed, 1.0)).xyz;\n#include <project_vertex>');
      let fs = shader.fragmentShader;
      // Wet-look clearcoat: Three clamps coat roughness at 0.0525 and fixes coat F0 to 0.04, which
      // reads as a satin film rather than a glossy lacquer.  Sharpen + strengthen the coat layer
      // (crisp environment reflections + highlight streaks) while keeping the base coat intact.
      fs = fs.replace('#include <lights_physical_fragment>', [
        '#include <lights_physical_fragment>',
        'material.clearcoatF0 = vec3( 0.072 );',
        'material.clearcoatRoughness = max( material.clearcoatRoughness, 0.016 );',
      ].join('\n'));
      fs = fs.replace('#include <common>', '#include <common>\nuniform float uFlake; uniform float uFlakeSize; uniform vec3 uFlakeColor; varying vec3 vFlakePos;');
      fs = fs.replace('#include <normal_fragment_maps>', [
        '#include <normal_fragment_maps>',
        'float flakeGlint = 0.0;',
        'if (uFlake > 0.001) {',
        '  // sand-grain metallic flakes: ~0.5 mm cells, clamped to >=1.4 px so distant grains',
        '  // settle into a fine powder-like shimmer instead of noisy sub-pixel aliasing',
        '  float pixW = max(max(fwidth(vFlakePos.x), fwidth(vFlakePos.y)), fwidth(vFlakePos.z));',
        '  float fsize = min(uFlakeSize, 1.0 / max(pixW * 1.4, 1e-5));',
        '  float lodFade = smoothstep(0.15, 0.9, fsize / uFlakeSize);',
        '  vec3 fp = vFlakePos * fsize;',
        '  vec3 cell = floor(fp);',
        '  vec3 f3 = fract(fp) - 0.5;',
        '  float h1 = fract(sin(dot(cell, vec3(127.1, 311.7, 74.7))) * 43758.5453);',
        '  float h2 = fract(sin(dot(cell, vec3(269.5, 183.3, 246.1))) * 43758.5453);',
        '  float h3 = fract(sin(dot(cell, vec3(113.5, 271.9, 124.6))) * 43758.5453);',
        '  float sp = smoothstep(0.58, 0.97, h1);',
        '  float dotMask = 1.0 - smoothstep(0.12, 0.5, length(f3));',
        '  sp *= (0.45 + 0.55 * dotMask);',
        '  vec3 jit = normalize(vec3(h2 - 0.5, h3 - 0.5, h1 - 0.5) + vec3(0.0001));',
        '  normal = normalize(normal + jit * (0.008 + 0.034 * sp) * uFlake);',
        '  flakeGlint = sp * mix(0.55, 1.0, lodFade);',
        '}',
      ].join('\n'));
      fs = fs.replace('#include <opaque_fragment>', [
        'if (uFlake > 0.001 && flakeGlint > 0.001) {',
        '  vec3 vdG = normalize(vViewPosition);',
        '  float vf = pow(clamp(1.0 - abs(dot(vdG, normal)), 0.0, 1.0), 1.6);',
        '  outgoingLight += uFlakeColor * (flakeGlint * (0.02 + 0.28 * vf) * uFlake * 0.24);',
        '}',
        '#include <opaque_fragment>',
      ].join('\n'));
      shader.fragmentShader = fs;
    };
    mat.customProgramCacheKey = () => 'paintflake-v4';
    this.paintMats.set(name, mat);
    const p = (this.paintCfg && this.paintCfg[name]) || null;
    if (p) this._configurePaint(mat, p);
    return mat;
  }

  setPaints(paintsCfg, primaryHex) {
    this.paintCfg = paintsCfg || {};
    if (primaryHex) this.paintMat.color.set(primaryHex);
    for (const [name, mat] of this.paintMats) {
      const p = this.paintCfg[name];
      if (p) this._configurePaint(mat, p);
    }
    if (this.accentRing) this.accentRing.color.set(S && S.theme ? S.theme.accent : '#ff5b1f');
  }

  material(name, opts = {}) {
    const spec = (this.manifest && this.manifest.materials[name]) || null;
    if (!spec) {
      const key = 'missing|' + name;
      if (this.matCache.has(key)) return this.matCache.get(key);
      const mat = new THREE.MeshStandardMaterial({ color: 0x1c1e24, metalness: 0.4, roughness: 0.5 });
      mat.name = name; this.matCache.set(key, mat); return mat;
    }
    const kind = spec.kind || 'detail';
    if (kind === 'paint') return this.paintMaterial(name);

    const isGlass = kind === 'glass';
    const gkeys = ['front', 'rear', 'window'];
    const gcolors = isGlass ? normGlassColors({ glassColors: opts.glassColors || {} }) : null;
    const anyCustomGlass = !!isGlass && !!(gcolors.front || gcolors.rear || gcolors.window);
    const plateTex = (opts.plateTex && opts.plateTex.url) ? opts.plateTex : null;
    const alphaCfg = (kind === 'alpha' && spec.alphaTileCandidate && this.alphaTileCfg && this.alphaTileCfg[name])
      ? this.alphaTileCfg[name] : null;
    const alphaTile = (alphaCfg && alphaCfg.enabled) ? alphaCfg : null;
    const alphaUv = alphaCfg ? Math.max(0, Math.min(3, Number(alphaCfg.uv != null ? alphaCfg.uv : 0) || 0)) : null;
    const carbonCfg = (kind === 'carbon') ? ((this.carbonTileCfg || {})[name] || (((this.manifest || {}).defaultConfig || {}).carbonTile || {})[name] || null) : null;
    const carbonOn = !!(carbonCfg && carbonCfg.enabled !== false);
    const lightState = kind === 'light' ? (opts.lightState || null) : null;
    const lightActive = !!(lightState && (lightState.head || lightState.tail || lightState.reverse));
    const lightCols = (opts.lightColors && typeof opts.lightColors === 'object') ? opts.lightColors : {};
    const interiorOn = !!(kind === 'detail' && spec.interiorEmissive && opts.interiorOn);
    const interiorColor = opts.interiorColor || '#ffd8a8';
    const interiorInvert = !!opts.interiorInvert;
    const gcKey = isGlass ? gkeys.map((k) => gcolors[k] || '-').join(',') : '';
    const keyParts = [name];
    if (isGlass) keyParts.push('gc:' + gcKey);
    if (plateTex) keyParts.push('pt:' + plateTex.id);
    if (alphaTile) keyParts.push('at:' + alphaTile.tiles + ':' + alphaTile.size + ':' + alphaUv);
    else if (alphaCfg) keyParts.push('auv:' + alphaUv);
    if (carbonOn) keyParts.push('cb:' + carbonCfg.tiles + ':' + (carbonCfg.color1 || '') + ':' + (carbonCfg.color2 || '') + ':' + (carbonCfg.finish || 'gloss') + ':' + (carbonCfg.weave || 'twill') + ':' + (carbonCfg.texSize || 1024) + ':' + (carbonCfg.uv != null ? carbonCfg.uv : 2));
    if (lightActive) keyParts.push('lg:' + [lightState.head ? 1 : 0, lightState.tail ? 1 : 0, lightState.reverse ? 1 : 0].join('') + ':' + (lightCols.head || '') + ':' + (lightCols.tail || '') + ':' + (lightCols.reverse || ''));
    if (interiorOn) keyParts.push('in:on' + (interiorInvert ? ':inv' : ''));
    const cacheKey = keyParts.join('|');
    if (this.matCache.has(cacheKey)) return this.matCache.get(cacheKey);

    const maps = Object.assign({}, spec.maps || {});
    if (plateTex) {
      maps.diffuse = plateTex.url;
      // swap the companion normal / ARM maps when the selected plate artwork ships them
      if (plateTex.normalUrl) maps.normal = plateTex.normalUrl;
      if (plateTex.armUrl) maps.arm = plateTex.armUrl;
    }
    if (alphaTile) {
      const tu = this._alphaTileUrls(spec, alphaTile);
      if (tu.diffuse) maps.diffuse = tu.diffuse;
      if (tu.normal) maps.normal = tu.normal;
    }
    if (carbonOn) { maps.carbon = this._carbonTileUrl(carbonCfg, 'diffuse'); maps.carbonN = this._carbonTileUrl(carbonCfg, 'normal'); }
    const uvSpec = spec.uv || {};
    const hooks = [];
    let customTintEntry = null;
    const load = (slot, nonColor, alpha, chOverride) => {
      const url = maps[slot];
      if (!url) return null;
      const ch = Number(chOverride != null ? chOverride : (uvSpec[slot] != null ? uvSpec[slot] : 0));
      const e = this._tex(url, nonColor, alpha, ch);
      if (e) hooks.push(e);
      return e;
    };
    const useArm = !!maps.arm && spec.useArm !== false;
    let mat;

    if (kind === 'glass') {
      const c = (spec.baseColor || [0.109, 0.141, 0.162]).map((x) => Math.max(0.0, x));
      const anyCustom = anyCustomGlass;
      const hasTint = !!maps.glassTint;
      const hasAlpha = !!maps.glassAlpha;
      const baseColor = new THREE.Color().setRGB(c[0], c[1], c[2], THREE.SRGBColorSpace);
      const fallbackColor = hasTint ? baseColor
        : (anyCustom ? new THREE.Color(gcolors.window || gcolors.front || gcolors.rear || '#1c2028') : baseColor);
      mat = new THREE.MeshPhysicalMaterial({
        color: fallbackColor,
        metalness: 0.0, roughness: spec.roughness == null ? 0.04 : spec.roughness,
        transparent: true, opacity: hasAlpha ? 1.0 : (spec.opacity == null ? 0.30 : spec.opacity),
        clearcoat: 1.0, clearcoatRoughness: 0.03, envMapIntensity: 1.2, depthWrite: false, side: THREE.DoubleSide,
      });
      const n = load('normal', true, false); if (n) mat._normal = n;
      if (hasAlpha) { const ga = load('glassAlpha', true, false); if (ga) mat._glassAlpha = ga; }
      if (hasTint) {
        const chT = Number(uvSpec.glassTint != null ? uvSpec.glassTint : 1);
        const baseTint = load('glassTint', false, false);
        if (baseTint) mat._glassTint = baseTint;
        if (anyCustom) {
          let tintUrl = maps.glassTint;
          const gcObj = {};
          for (const k of gkeys) gcObj[k] = gcolors[k] || null;
          tintUrl += (tintUrl.includes('?') ? '&' : '?') + 'gc=' + this._b64json(gcObj);
          customTintEntry = this._tex(tintUrl, false, false, chT);
        }
      }
    } else if (kind === 'light') {
      mat = new THREE.MeshStandardMaterial({
        color: 0xffffff, metalness: useArm ? 1.0 : 0.15, roughness: useArm ? 1.0 : 0.2,
        emissive: new THREE.Color(0x000000), emissiveIntensity: 0,
        side: THREE.DoubleSide,
      });
      const d = load('diffuse', false, false); if (d) mat._map = d;
      const n = load('normal', true, false); if (n) mat._normal = n;
      if (useArm) { const a = load('arm', true, false); if (a) mat._arm = a; }
      if (lightActive) {
        const url = this._lightEmitUrl(spec, lightState, lightCols);
        if (url) {
          const luv = Number(uvSpec.diffuse != null ? uvSpec.diffuse : 0);
          const entry = this._tex(url, false, false, luv);
          if (entry) { this._attachEmit(mat, entry, 5.2); mat.color.setRGB(0.32, 0.32, 0.32); }
        }
      }
    } else if (kind === 'alpha') {
      mat = new THREE.MeshStandardMaterial({
        color: 0xffffff, metalness: spec.metallic == null ? 0.5 : spec.metallic,
        roughness: spec.roughness == null ? 0.55 : spec.roughness,
        alphaTest: spec.alphaTest == null ? 0.35 : spec.alphaTest, side: THREE.DoubleSide, transparent: false,
      });
      const auv = alphaUv;
      const d = load('diffuse', false, true, auv); if (d) mat._map = d;
      const n = load('normal', true, false, auv); if (n) mat._normal = n;
    } else if (kind === 'carbon') {
      const gen = carbonOn ? maps.carbon : null;
      const fd = CARBON_FINISH_DEFAULTS[(carbonCfg && carbonCfg.finish) || 'gloss'] || CARBON_FINISH_DEFAULTS.gloss;
      mat = new THREE.MeshPhysicalMaterial({
        color: gen ? 0xffffff : new THREE.Color().setRGB(...(spec.baseColor || [0.035, 0.038, 0.043]), THREE.SRGBColorSpace),
        metalness: spec.metallic == null ? 0.8 : spec.metallic,
        roughness: fd.roughness,
        clearcoat: fd.clearcoat,
        clearcoatRoughness: fd.clearcoatRoughness,
        envMapIntensity: fd.clearcoat > 0.5 ? 1.25 : 1.0,
      });
      if (gen) {
        const tCount = Math.max(1, Math.min(128, Math.round(Number(carbonCfg && carbonCfg.tiles) || 11)));
        const setRep = (e) => {
          const apply = (t2) => { t2.repeat.set(tCount, tCount); t2.needsUpdate = true; };
          if (e.tex) apply(e.tex); else e.cbs.push(apply);
        };
        const cuv = Number(carbonCfg && carbonCfg.uv != null ? carbonCfg.uv : 2) || 0;
        const cb = load('carbon', false, false, cuv);
        if (cb) { setRep(cb); mat._map = cb; }
        const cn = load('carbonN', true, false, cuv);
        if (cn) { setRep(cn); mat._normal = cn; mat.normalScale.set(fd.normal, fd.normal); }
      }
    } else {
      mat = new THREE.MeshStandardMaterial({
        color: maps.diffuse ? new THREE.Color(0xffffff) : new THREE.Color().setRGB(...(spec.baseColor || [0.3, 0.3, 0.3]), THREE.SRGBColorSpace),
        metalness: useArm ? 1.0 : (spec.metallic == null ? 0.3 : spec.metallic),
        roughness: useArm ? 1.0 : (spec.roughness == null ? 0.5 : spec.roughness),
        envMapIntensity: 1.05,
      });
      const d = load('diffuse', false, false); if (d) mat._map = d;
      const n = load('normal', true, false); if (n) { mat._normal = n; mat.normalScale.set(0.9, 0.9); }
      if (useArm) {
        const a = load('arm', true, false);
        if (a) mat._arm = a;
        else { mat.metalness = spec.metallic == null ? 0.3 : spec.metallic; mat.roughness = spec.roughness == null ? 0.5 : spec.roughness; }
      }
      if (interiorOn) {
        const url = this._interiorEmitUrl(spec, interiorInvert);
        if (url) {
          const iuv = Number(uvSpec.diffuse != null ? uvSpec.diffuse : 0);
          const entry = this._tex(url, false, false, iuv);
          if (entry) this._attachEmit(mat, entry, interiorInvert ? 3.2 : 3.0);
        }
      }
    }
    const applyBase = () => {
      if (mat._map) { const t = mat._map.tex; if (t) { mat.map = t; mat.needsUpdate = true; } }
      if (mat._normal) { const t = mat._normal.tex; if (t) { mat.normalMap = t; mat.needsUpdate = true; } }
      if (mat._rough) { const t = mat._rough.tex; if (t) { mat.roughnessMap = t; mat.roughness = 1.0; mat.needsUpdate = true; } }
      if (mat._metal) { const t = mat._metal.tex; if (t) { mat.metalnessMap = t; mat.metalness = 1.0; mat.needsUpdate = true; } }
      if (mat._glassTint) { const t = mat._glassTint.tex; if (t) { mat.map = t; mat.color.set(0xffffff); mat.needsUpdate = true; } }
      if (mat._glassAlpha) { const t = mat._glassAlpha.tex; if (t) { mat.alphaMap = t; mat.opacity = 1.0; mat.transparent = true; mat.needsUpdate = true; } }
      if (mat._arm) {
        const t = mat._arm.tex;
        if (t) { mat.roughnessMap = t; mat.metalnessMap = t; mat.roughness = 1.0; mat.metalness = 1.0; mat.needsUpdate = true; }
      }
    };
    applyBase();
    for (const h of hooks) if (!h.tex) h.cbs.push(() => applyBase());
    if (customTintEntry) {
      const swapCustom = () => { mat._glassTint = customTintEntry; applyBase(); };
      if (customTintEntry.tex) swapCustom(); else customTintEntry.cbs.push(swapCustom);
    }
    mat.name = anyCustomGlass ? `${name} (glass custom)` : (plateTex ? `${name} (${plateTex.id || 'tex'})` : (alphaTile ? `${name} (预平铺 ${alphaTile.tiles}×)` : (alphaCfg ? `${name} (UV${alphaUv})` : (carbonOn ? `${name} (碳纤 ${carbonCfg.tiles}×)` : name))));
    this.matCache.set(cacheKey, mat);
    return mat;
  }

  _attachEmit(mat, entry, intensity) {
    mat.emissive.set(0xffffff);
    mat.emissiveIntensity = intensity;
    const apply = () => {
      if (entry.tex) { mat.emissiveMap = entry.tex; mat.needsUpdate = true; }
    };
    if (entry.tex) apply(); else entry.cbs.push(apply);
  }

  loadPart(id) {
    if (this.partCache.has(id)) return this.partCache.get(id);
    const p = (async () => {
      const gltf = await this.gltfLoader.loadAsync(encPath(id));
      gltf.scene.updateMatrixWorld(true);
      const entries = [];
      let tris = 0;
      gltf.scene.traverse((o) => {
        if (!o.isMesh) return;
        const g = o.geometry;
        if (!g || !g.attributes || !g.attributes.position) return;
        // Game glTF ships legacy TANGENT data that does not match our UV2 carbon / custom UV
        // channels. Three would then use USE_TANGENT and produce faceted triangle shading;
        // dropping it makes the renderer derive a per-pixel tangent frame from the actual UV.
        if (g.attributes.tangent) g.deleteAttribute('tangent');
        const idx = g.index ? g.index.count : g.attributes.position.count;
        tris += Math.floor(idx / 3);
        const mname = (o.material && o.material.name) || (o.material && o.material[0] && o.material[0].name) || '';
        let skin = null;
        if (o.isSkinnedMesh && o.skeleton && o.skeleton.bones && o.skeleton.bones.length) {
          const bones0 = o.skeleton.bones;
          const idxByName = new Map();
          bones0.forEach((b, i) => { if (!idxByName.has(b.name)) idxByName.set(b.name, i); });
          const bones = bones0.map((b, i) => {
            let parentIndex = -1;
            let p = b.parent;
            while (p && !p.isBone) p = p.parent;
            if (p && idxByName.has(p.name)) parentIndex = idxByName.get(p.name);
            return {
              name: b.name, parentIndex,
              pos: b.position.clone(), quat: b.quaternion.clone(), scale: b.scale.clone(),
            };
          });
          skin = {
            bones,
            inverses: o.skeleton.boneInverses.map((m) => m.clone()),
            bindMatrix: o.bindMatrix.clone(),
          };
        }
        entries.push({ geometry: g, matrix: o.matrixWorld.clone(), matName: mname.replace(/\.\d{3}$/, ''), skin });
      });
      return { entries, tris };
    })();
    this.partCache.set(id, p);
    return p;
  }

  _makeSkinned(entry, mat, parent, matrix) {
    const sk = entry.skin;
    // THREE.SkinnedMesh (attached bind mode) ignores its own matrixWorld for deformation — the
    // bones drive the final position.  So an external mount (local-origin wings, common spoilers)
    // must be applied to the skeleton root via a mount group under rigRoot.
    const mountRoot = new THREE.Group();
    mountRoot.matrixAutoUpdate = false;
    mountRoot.matrix.copy(matrix || new THREE.Matrix4());
    this.rigRoot.add(mountRoot);
    const bones = sk.bones.map((b, i) => {
      const bone = new THREE.Bone();
      bone.name = b.name;
      bone.position.copy(b.pos);
      bone.quaternion.copy(b.quat);
      bone.scale.copy(b.scale);
      bone.userData.rest = { pos: b.pos.clone(), quat: b.quat.clone(), scale: b.scale.clone() };
      bone.userData.boneIndex = i;
      return bone;
    });
    sk.bones.forEach((b, i) => {
      if (b.parentIndex >= 0 && bones[b.parentIndex]) bones[b.parentIndex].add(bones[i]);
      else mountRoot.add(bones[i]);
    });
    const skeleton = new THREE.Skeleton(bones, sk.inverses.map((m) => m.clone()));
    const mesh = new THREE.SkinnedMesh(entry.geometry, mat);
    mesh.matrixAutoUpdate = false;
    mesh.matrix.copy(entry.matrix);
    mesh.bind(skeleton, sk.bindMatrix.clone());
    mesh.frustumCulled = false;
    mesh.castShadow = !mat.transparent;
    mesh.receiveShadow = true;
    parent.add(mesh);
    const inst = {
      mesh, skeleton, bones,
      boneByName: new Map(bones.filter((b) => b.name).map((b) => [b.name, b])),
      entry,
    };
    this.skinnedParts.push(inst);
    return mesh;
  }

  _glassMeta(mesh) {
    const geo = mesh.geometry, pos = geo.attributes.position, ia = geo.index;
    let sx = 0, sy = 0, sz = 0, cnt = 0;
    if (ia) {
      const step = Math.max(1, Math.floor(ia.count / 240));
      for (let i = 0; i < ia.count; i += step) { const vi = ia.getX(i); sx += pos.getX(vi); sy += pos.getY(vi); sz += pos.getZ(vi); cnt++; }
    } else {
      const step = Math.max(1, Math.floor(pos.count / 240));
      for (let i = 0; i < pos.count; i += step) { sx += pos.getX(i); sy += pos.getY(i); sz += pos.getZ(i); cnt++; }
    }
    mesh.userData._glassLocalCenter = new THREE.Vector3(cnt ? sx / cnt : 0, cnt ? sy / cnt : 0, cnt ? sz / cnt : 0);
  }

  _splitGlassMesh(mesh, parent) {
    const geo = mesh.geometry;
    if (!geo || !geo.attributes || !geo.attributes.position) return [mesh];
    const pos = geo.attributes.position, n = pos.count, ia = geo.index;
    const triCount = ia ? Math.floor(ia.count / 3) : Math.floor(n / 3);
    if (triCount < 2) { this._glassMeta(mesh); return [mesh]; }
    const uf = new Int32Array(n); for (let i = 0; i < n; i++) uf[i] = i;
    const find = (x) => { let r = x; while (uf[r] !== r) r = uf[r]; while (uf[x] !== r) { const p = uf[x]; uf[x] = r; x = p; } return r; };
    const union = (a, b) => { a = find(a); b = find(b); if (a !== b) uf[b] = a; };
    const vid = (t, k) => ia ? ia.getX(t * 3 + k) : t * 3 + k;
    for (let t = 0; t < triCount; t++) { const a = vid(t, 0), b = vid(t, 1), c = vid(t, 2); union(a, b); union(b, c); }
    const groups = new Map();
    for (let t = 0; t < triCount; t++) { const r = find(vid(t, 0)); let g = groups.get(r); if (!g) { g = []; groups.set(r, g); } g.push(t); }
    if (groups.size <= 1) { this._glassMeta(mesh); return [mesh]; }
    const parts = [], mat = mesh.matrix.clone(), ud = mesh.userData;
    const par = mesh.parent || parent;
    par.remove(mesh);
    for (const tris of groups.values()) {
      const arr = new (n > 65535 ? Uint32Array : Uint16Array)(tris.length * 3);
      for (let k = 0; k < tris.length; k++) { const t = tris[k]; arr[k * 3] = vid(t, 0); arr[k * 3 + 1] = vid(t, 1); arr[k * 3 + 2] = vid(t, 2); }
      const sub = new THREE.BufferGeometry();
      for (const key of Object.keys(geo.attributes)) sub.setAttribute(key, geo.attributes[key]);
      sub.setIndex(new THREE.BufferAttribute(arr, 1));
      let m;
      if (mesh.isSkinnedMesh) {
        // keep the shared skeleton so door / body animations still carry the glass pane
        m = new THREE.SkinnedMesh(sub, mesh.material);
        m.bind(mesh.skeleton, mesh.bindMatrix);
      } else {
        m = new THREE.Mesh(sub, mesh.material);
      }
      m.matrixAutoUpdate = false; m.matrix.copy(mat);
      m.castShadow = mesh.castShadow; m.receiveShadow = mesh.receiveShadow; m.frustumCulled = false;
      m.userData = Object.assign({}, ud);
      par.add(m);
      this._glassMeta(m);
      parts.push(m);
    }
    return parts;
  }

  _sortGlass() {
    const list = this._glassMeshes;
    if (!list || !list.length) return;
    const cam = this.camera.position, tmp = new THREE.Vector3(), arr = [];
    for (const m of list) {
      if (!m || !m.visible) continue;
      m.updateMatrixWorld();
      tmp.copy(m.userData._glassLocalCenter || tmp.set(0, 0, 0)).applyMatrix4(m.matrixWorld);
      arr.push([m, tmp.distanceToSquared(cam)]);
    }
    arr.sort((a, b) => b[1] - a[1]);   // farthest first (back-to-front blending)
    for (let i = 0; i < arr.length; i++) arr[i][0].renderOrder = i;
  }

  _addEntry(entry, matrix, parent, opts = {}) {
    const gspec = entry.matName && this.manifest && this.manifest.materials[entry.matName];
    const kind = gspec ? (gspec.kind || 'detail') : '';
    const isGlass = kind === 'glass';
    const matOpts = {};
    if (isGlass) matOpts.glassColors = opts.glassColors || this.glassColors;
    else if (opts.plateTex) matOpts.plateTex = opts.plateTex;
    if (kind === 'light') { matOpts.lightState = this.lightState; matOpts.lightColors = this.lightColors; }
    if (kind === 'detail' && gspec.interiorEmissive) { matOpts.interiorOn = !!(this.lightState && this.lightState.interior); matOpts.interiorColor = this.lightColors.interior; matOpts.interiorInvert = !!this.interiorInvert; }
    const mat = this.material(entry.matName || '', matOpts);
    let mesh;
    if (entry.skin && opts.skinned) {
      mesh = this._makeSkinned(entry, mat, parent, matrix);
    } else {
      mesh = new THREE.Mesh(entry.geometry, mat);
      mesh.matrixAutoUpdate = false;
      mesh.matrix.copy(matrix).multiply(entry.matrix);
      mesh.castShadow = !mat.transparent;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      parent.add(mesh);
    }
    if (isGlass) {
      mesh.userData.glassMatName = entry.matName;
      // split merged glass panes into connected components and draw far -> near so overlapping
      // windows (windshield vs. far side window) blend in the right order from every angle
      const parts = this._splitGlassMesh(mesh, parent);
      for (const pm of parts) this._glassMeshes.push(pm);
    }
    if (kind === 'light') mesh.userData.lightMatName = entry.matName;
    if (kind === 'detail' && gspec.interiorEmissive) mesh.userData.interiorMatName = entry.matName;
    if (kind === 'paint') mesh.userData.paintMatName = entry.matName;
    if (kind === 'alpha' && gspec.alphaTileCandidate) mesh.userData.alphaMatName = entry.matName;
    if (kind === 'carbon') mesh.userData.carbonMatName = entry.matName;
    return mesh;
  }

  refreshLightMaterials() {
    const ls = this.lightState || {};
    const lc = this.lightColors || {};
    this.carGroup.traverse((o) => {
      if (!o.isMesh || !o.userData) return;
      if (o.userData.lightMatName) {
        o.material = this.material(o.userData.lightMatName, { lightState: ls, lightColors: lc });
      } else if (o.userData.interiorMatName) {
        o.material = this.material(o.userData.interiorMatName, { interiorOn: !!ls.interior, interiorColor: lc.interior || '#ffd8a8', interiorInvert: !!this.interiorInvert });
      }
    });
    this.scene.updateMatrixWorld(true);
  }

  refreshAlphaMaterials() {
    this.matCache.clear();
    this.carGroup.traverse((o) => {
      if (!o.isMesh || !o.userData || !o.userData.alphaMatName) return;
      const nm = o.userData.alphaMatName;
      o.material = this.material(nm, {});
    });
    this.scene.updateMatrixWorld(true);
  }

  refreshCarbonMaterials() {
    this.matCache.clear();
    this.carGroup.traverse((o) => {
      if (!o.isMesh || !o.userData || !o.userData.carbonMatName) return;
      o.material = this.material(o.userData.carbonMatName, {});
    });
    this.scene.updateMatrixWorld(true);
  }

  refreshPaintMaterials() {
    for (const [name, mat] of this.paintMats) {
      const p = this.paintCfg && this.paintCfg[name];
      if (p) this._configurePaint(mat, p);
    }
  }

  _glowTexture() {
    if (this._glowTex) return this._glowTex;
    const cv = document.createElement('canvas'); cv.width = cv.height = 128;
    const ctx = cv.getContext('2d');
    const g = ctx.createRadialGradient(64, 64, 0, 64, 64, 64);
    g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.35, 'rgba(255,255,255,0.55)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 128, 128);
    this._glowTex = new THREE.CanvasTexture(cv); this._glowTex.colorSpace = THREE.SRGBColorSpace;
    return this._glowTex;
  }

  _smokeTexture() {
    if (this._smokeTex) return this._smokeTex;
    const cv = document.createElement('canvas'); cv.width = cv.height = 64;
    const ctx = cv.getContext('2d');
    const g = ctx.createRadialGradient(32, 32, 2, 32, 32, 32);
    g.addColorStop(0, 'rgba(255,255,255,0.85)'); g.addColorStop(0.5, 'rgba(255,255,255,0.35)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, 64, 64);
    this._smokeTex = new THREE.CanvasTexture(cv); this._smokeTex.colorSpace = THREE.SRGBColorSpace;
    return this._smokeTex;
  }

  _flameTexture(variant = 0) {
    if (!this._flameTexs) this._flameTexs = {};
    if (this._flameTexs[variant]) return this._flameTexs[variant];
    const S1 = 128;
    const cv = document.createElement('canvas'); cv.width = cv.height = S1;
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, S1, S1);
    const tongue = (cx, baseY, tipY, w, colStops) => {
      const g = ctx.createLinearGradient(0, tipY, 0, baseY);
      colStops.forEach(([o, c]) => g.addColorStop(o, c));
      ctx.fillStyle = g;
      ctx.beginPath();
      ctx.moveTo(cx, tipY);
      ctx.bezierCurveTo(cx + w * 0.55, tipY + (baseY - tipY) * 0.35, cx + w * 1.02, baseY - (baseY - tipY) * 0.18, cx + w * 0.42, baseY);
      ctx.quadraticCurveTo(cx, baseY + w * 0.22, cx - w * 0.46, baseY);
      ctx.bezierCurveTo(cx - w * 1.05, baseY - (baseY - tipY) * 0.16, cx - w * 0.5, tipY + (baseY - tipY) * 0.32, cx, tipY);
      ctx.closePath(); ctx.fill();
    };
    const off = variant ? 6 : -5;
    // outer orange flame body
    tongue(64 + off * 0.3, 118, 8, 34, [[0, 'rgba(255,120,10,0)'], [0.08, 'rgba(255,105,10,0.92)'], [0.45, 'rgba(255,150,30,0.98)'], [1, 'rgba(255,92,12,0.95)']]);
    // side tongue
    tongue(64 - 20 + off, 116, 38, 19, [[0, 'rgba(255,80,0,0)'], [0.15, 'rgba(255,96,8,0.85)'], [0.7, 'rgba(255,140,25,0.92)'], [1, 'rgba(255,86,10,0.9)']]);
    tongue(64 + 22 - off, 117, 44, 16, [[0, 'rgba(255,80,0,0)'], [0.15, 'rgba(255,100,10,0.8)'], [0.7, 'rgba(255,150,30,0.9)'], [1, 'rgba(255,86,10,0.9)']]);
    // bright yellow-white core
    tongue(64 + off * 0.2, 112, 44, 17, [[0, 'rgba(255,240,180,0)'], [0.12, 'rgba(255,236,170,0.95)'], [0.55, 'rgba(255,214,110,0.98)'], [1, 'rgba(255,168,48,0.95)']]);
    // hot inner core
    tongue(64, 108, 70, 8, [[0, 'rgba(255,255,245,0)'], [0.2, 'rgba(255,252,232,1)'], [1, 'rgba(255,236,170,0.95)']]);
    // blue base
    const gb = ctx.createRadialGradient(64, 114, 1, 64, 114, 22);
    gb.addColorStop(0, 'rgba(150,205,255,0.9)'); gb.addColorStop(0.55, 'rgba(70,140,255,0.55)'); gb.addColorStop(1, 'rgba(40,90,255,0)');
    ctx.fillStyle = gb; ctx.beginPath(); ctx.ellipse(64, 114, 20, 11, 0, 0, Math.PI * 2); ctx.fill();
    const t = new THREE.CanvasTexture(cv); t.colorSpace = THREE.SRGBColorSpace;
    this._flameTexs[variant] = t;
    return t;
  }

  _fixturePoints(info, kind) {
    const src = kind === 'backfire' ? (info.exhaust.backfire && info.exhaust.backfire.length ? info.exhaust.backfire : info.exhaust.items) : info.exhaust.items;
    const pts = [];
    for (const e of (src || [])) {
      if (!e.matrix) continue;
      pts.push(new THREE.Vector3(e.matrix[12], e.matrix[13], e.matrix[14]));
    }
    return pts;
  }

  syncLighting(cfg, lightState) {
    this.cfgRef = cfg;
    this.alphaTileCfg = cfg.alphaTile || {};
    if (!cfg.lights) cfg.lights = {};
    const lc = cfg.lights || {};
    this.lightColors = {
      head: lc.head ? lc.head.color : '#f4f7ff', tail: lc.tail ? lc.tail.color : '#ff2a1a',
      reverse: lc.reverse ? lc.reverse.color : '#ffffff', interior: lc.interior ? lc.interior.color : '#ffd8a8',
    };
    this.interiorInvert = !!(lc.interior && lc.interior.invert);
    this.lightState = Object.assign({ head: false, tail: false, reverse: false, interior: false, underglow: false }, lightState || {});
    this.refreshLightMaterials();
    this._buildLightFixtures(cfg);
    this._buildUnderglow(cfg);
    try { this._refreshExhaustReady(); } catch (e) {}
  }

  setLightState(st) {
    this._idleRev = (this._idleRev || 0) + 1;
    this.lightState = Object.assign({ head: false, tail: false, reverse: false, interior: false, underglow: false }, st || {});
    this.refreshLightMaterials();
    if (this.cfgRef) { this._buildLightFixtures(this.cfgRef); this._buildUnderglow(this.cfgRef); this._refreshExhaustReady(); }
  }

  _fixtureWorldPos(e) {
    return new THREE.Vector3(e.matrix[12], e.matrix[13], e.matrix[14]);
  }

  _buildLightFixtures(cfg) {
    const g = this.lightGroup;
    while (g.children.length) g.remove(g.children[0]);
    const bg = this.beamGroup;
    while (bg.children.length) bg.remove(bg.children[0]);
    this._glowSprites = [];
    this._headBlooms = [];
    this._beamMats = [];
    const fogVal = Math.max(0, Math.min(1, Number((this.sceneState || {}).fogDensity) || 0));
    const info = lightFixtureInfo(cfg);
    const ls = this.lightState || {};
    const cols = this.lightColors || {};
    // Headlights: realistic projected beams (dual cone spot + volumetric shaft that fades near/at the source)
    if (ls.head && info.head.ready) {
      let items = info.head.items.filter((e) => /Light_L_01|Light_R_01|FrontLight_[LR]/.test(e.name || ''));
      if (!items.length) items = info.head.items.slice(0, 2);
      const hcol = new THREE.Color(cols.head || '#f4f7ff');
      for (const e of items) {
        const pos = this._fixtureWorldPos(e);
        const dir = new THREE.Vector3(1, 0, 0);
        if (info.head.redundant && cfg.lights && cfg.lights.head) {
          const ha = normMountAdj(cfg.lights.head, 1500);
          dir.applyEuler(new THREE.Euler(THREE.MathUtils.degToRad(ha.rx), THREE.MathUtils.degToRad(ha.ry), THREE.MathUtils.degToRad(ha.rz), 'XYZ'));
        }
        dir.y -= 0.07; dir.normalize();
        // main projector beam
        const sp = new THREE.SpotLight(hcol, 230, 50, 0.42, 0.9, 2);
        sp.position.copy(pos).addScaledVector(dir, 0.05);
        const tgt = new THREE.Object3D(); tgt.position.copy(pos).addScaledVector(dir, 12);
        g.add(tgt); sp.target = tgt; g.add(sp);
        // wide low-intensity spill for a softer falloff around the beam
        const spill = new THREE.SpotLight(hcol, 12, 16, 0.9, 1.0, 2);
        spill.position.copy(pos).addScaledVector(dir, 0.06);
        const tgt2 = new THREE.Object3D(); tgt2.position.copy(pos).addScaledVector(dir, 6);
        g.add(tgt2); spill.target = tgt2; g.add(spill);
        // volumetric shaft: elliptical soft cone with drifting mist density (no hard silhouette edges)
        const bcfg = Object.assign({}, LIGHT_BEAM_DEFAULTS, (cfg && cfg.lights && cfg.lights.beam) || {});
        const beamLen = 7.0;
        const beamAngle = Math.max(8, Math.min(55, Number(bcfg.angle) || LIGHT_BEAM_DEFAULTS.angle));
        const beamRatio = Math.max(0.35, Math.min(1.3, Number(bcfg.ratio) || LIGHT_BEAM_DEFAULTS.ratio));
        const beamSource = Math.max(0.03, Math.min(0.4, (Number(bcfg.source) || LIGHT_BEAM_DEFAULTS.source) * 0.001));
        const radH = beamLen * Math.tan(THREE.MathUtils.degToRad(beamAngle * 0.5)), radV = radH * beamRatio;
        if (!this._beamGeo) {
          // unit cylinder expanded into a truncated cone in the vertex shader (top radius set per layer)
          const bg = new THREE.CylinderGeometry(1, 1, 1, 64, 16, true);
          bg.translate(0, -0.5, 0);
          this._beamGeo = bg;
        }
        const beamQ = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, -1, 0), dir);
        const beamAxX = new THREE.Vector3(1, 0, 0).applyQuaternion(beamQ);
        const beamAxZ = new THREE.Vector3(0, 0, 1).applyQuaternion(beamQ);
        const beamSwap = Math.abs(beamAxX.y) > Math.abs(beamAxZ.y);
        const mkBeam = (rxMul, lenMul, opacity, sharp) => {
          const rx = radH * rxMul, rz = radV * rxMul;
          const uTop = Math.max(0.015, beamSource / Math.max(0.05, rx));
          const bMat = new THREE.ShaderMaterial({
            uniforms: {
              uColor: { value: hcol.clone() }, uOpacity: { value: opacity }, uFog: { value: fogVal },
              uApex: { value: pos.clone() }, uDir: { value: dir.clone() }, uTime: { value: 0 }, uSharp: { value: sharp },
              uTop: { value: uTop },
              tDepth: { value: null }, uNear: { value: 0.05 }, uFar: { value: 160 }, uBeamRes: { value: new THREE.Vector2(400, 250) },
            },
            vertexShader: [
              'uniform float uTop;',
              'varying float vT; varying vec3 vWorld; varying vec3 vN; varying vec3 vViewPos; varying float vViewZ;',
              'void main(){',
              '  float t = clamp(-position.y, 0.0, 1.0); vT = t;',
              '  vec3 p = position; p.xz *= mix(uTop, 1.0, t);',
              '  vec4 wp = modelMatrix * vec4(p, 1.0); vWorld = wp.xyz;',
              '  vec4 mv = modelViewMatrix * vec4(p, 1.0); vViewPos = mv.xyz; vViewZ = -mv.z;',
              '  vN = normalize(normalMatrix * normal);',
              '  gl_Position = projectionMatrix * mv;',
              '}',
            ].join('\n'),
            fragmentShader: [
              'uniform vec3 uColor; uniform float uOpacity; uniform float uFog; uniform vec3 uApex; uniform vec3 uDir; uniform float uTime; uniform float uSharp;',
              'uniform sampler2D tDepth; uniform float uNear; uniform float uFar; uniform vec2 uBeamRes;',
              'varying float vT; varying vec3 vWorld; varying vec3 vN; varying vec3 vViewPos; varying float vViewZ;',
              'float hash31(vec3 p){ p = fract(p * 0.1031); p += dot(p, p.yzx + 33.33); return fract((p.x + p.y) * p.z); }',
              'float vnoise(vec3 p){ vec3 i = floor(p); vec3 f = fract(p); f = f * f * (3.0 - 2.0 * f);',
              '  float n000 = hash31(i), n100 = hash31(i + vec3(1.0,0.0,0.0)), n010 = hash31(i + vec3(0.0,1.0,0.0)), n110 = hash31(i + vec3(1.0,1.0,0.0));',
              '  float n001 = hash31(i + vec3(0.0,0.0,1.0)), n101 = hash31(i + vec3(1.0,0.0,1.0)), n011 = hash31(i + vec3(0.0,1.0,1.0)), n111 = hash31(i + vec3(1.0,1.0,1.0));',
              '  return mix(mix(mix(n000,n100,f.x), mix(n010,n110,f.x), f.y), mix(mix(n001,n101,f.x), mix(n011,n111,f.x), f.y), f.z); }',
              'float fbm(vec3 p){ return 0.58 * vnoise(p) + 0.30 * vnoise(p * 2.07 + 13.1) + 0.12 * vnoise(p * 4.13 + 7.7); }',
              'void main(){',
              '  float t = clamp(vT, 0.0, 1.0);',
              '  float ndv = abs(dot(normalize(vN), normalize(-vViewPos)));',
              '  // soft volumetric body: bright through the middle, fades smoothly to zero at the silhouette',
              '  float body = pow(smoothstep(0.0, 0.88, ndv), uSharp);',
              '  // fade in from the lamp and dissolve toward the far end (no visible end cap)',
              '  float along = smoothstep(0.0, 0.075, t) * pow(1.0 - t, 1.55) * (1.0 - smoothstep(0.58, 1.0, t));',
              '  // drifting mist density (two scales, slowly animated)',
              '  float n1 = fbm(vWorld * vec3(1.45, 1.05, 1.45) + vec3(uTime * 0.038, -uTime * 0.016, uTime * 0.026));',
              '  float n2 = vnoise(vWorld * vec3(3.8, 2.3, 3.8) - vec3(uTime * 0.070, uTime * 0.042, 0.0));',
              '  float wisp = n1 * 0.76 + n2 * 0.24;',
              '  float density = 0.36 + 0.64 * smoothstep(0.20, 0.80, wisp);',
              '  float distCam = length(cameraPosition - vWorld);',
              '  float nearFade = smoothstep(0.45, 2.1, distCam);',
              '  vec3 toCam = normalize(cameraPosition - uApex);',
              '  float alongLook = max(dot(toCam, uDir), 0.0);',
              '  float look = 1.0 - 0.25 * smoothstep(0.5, 0.98, alongLook);',
              '  float haze = 0.68 + uFog * 2.3;',
              '  float a = body * along * uOpacity * density * nearFade * look * haze;',
              '  // soft intersection with the scene (car body / ground): fade instead of a hard clip line',
              '  vec2 suv = gl_FragCoord.xy / uBeamRes;',
              '  float sd = texture2D(tDepth, suv).x;',
              '  float zz = sd * 2.0 - 1.0;',
              '  float sceneZ = (2.0 * uNear * uFar) / (uFar + uNear - zz * (uFar - uNear));',
              '  a *= smoothstep(0.0, 0.6, sceneZ - vViewZ);',
              '  // per-pixel dither to hide 8-bit banding in the soft gradient',
              '  float dth = (hash31(vec3(gl_FragCoord.xy, floor(uTime * 60.0))) - 0.5) / 255.0;',
              '  a = clamp(a + dth * smoothstep(0.0, 0.05, a), 0.0, 1.0);',
              '  vec3 col = mix(uColor * vec3(1.0, 0.98, 0.95), uColor * vec3(0.82, 0.90, 1.0), smoothstep(0.1, 0.95, t));',
              '  gl_FragColor = vec4(col * a, a);',
              '}',
            ].join('\n'),
            transparent: true, blending: THREE.AdditiveBlending, premultipliedAlpha: true, depthWrite: false, side: THREE.DoubleSide, toneMapped: false,
          });
          const beam = new THREE.Mesh(this._beamGeo, bMat);
          beam.position.copy(pos);
          beam.scale.set(beamSwap ? rz : rx, beamLen * lenMul, beamSwap ? rx : rz);
          beam.quaternion.copy(beamQ);
          beam.renderOrder = 3;
          beam.frustumCulled = false;
          beam.layers.set(2);
          bg.add(beam);
          this._beamMats.push(bMat);
        };
        // inner core beam + wide faint scattering haze
        mkBeam(0.80, 0.92, 0.20, 1.65);
        mkBeam(1.45, 1.15, 0.065, 0.95);
        // headlight bloom: strong bloom when the lamp faces the camera, fades away obliquely
        const mkBloom = (scale, opacity) => {
          const sp = new THREE.Sprite(new THREE.SpriteMaterial({
            map: this._glowTexture(), color: hcol.clone(), transparent: true, opacity: 0,
            blending: THREE.AdditiveBlending, depthWrite: false, depthTest: false, toneMapped: false,
          }));
          const at = pos.clone().addScaledVector(dir, 0.055);
          sp.position.copy(at); sp.scale.setScalar(scale); sp.renderOrder = 6;
          g.add(sp);
          this._headBlooms.push({ sprite: sp, pos: at, dir: dir.clone(), base: opacity });
        };
        mkBloom(0.15, 0.95);
        mkBloom(0.46, 0.24);
      }
    }
    // Taillights + reverse lights: light the surroundings only (no glow/bloom halo) — the emissive
    // texture itself is normalised & bright so the lit lamp shapes read clearly.
    const pointSet = (items, color, intensity, distance) => {
      for (const e of items) {
        const pos = this._fixtureWorldPos(e);
        const pl = new THREE.PointLight(new THREE.Color(color), intensity, distance, 2);
        pl.position.copy(pos); g.add(pl);
      }
    };
    if (ls.tail && info.tail.ready) {
      let items = info.tail.items.filter((e) => /RearLight_[LR]|Light_L_01|Light_R_01/.test(e.name || ''));
      if (!items.length) items = info.tail.items.filter((e) => e.name !== 'TailCenter').slice(0, 2);
      pointSet(items, cols.tail || '#ff2a1a', 2.6, 3.8);
    }
    if (ls.reverse && info.reverse.ready) {
      let items = info.reverse.items.filter((e) => /RearLight_[LR]|TailCenter/.test(e.name || ''));
      if (!items.length) items = info.reverse.items.slice(0, 2);
      pointSet(items, cols.reverse || '#ffffff', 1.8, 3.2);
    }
  }

  _tickGlowSprites() {
    const tSec = performance.now() * 0.001;
    for (const bm of (this._beamMats || [])) { if (bm && bm.uniforms && bm.uniforms.uTime) bm.uniforms.uTime.value = tSec; }
    const v = this._tmpV || (this._tmpV = new THREE.Vector3());
    const d = this._tmpD || (this._tmpD = new THREE.Vector3());
    for (const gs of (this._glowSprites || [])) {
      const sp = gs.sprite;
      if (!sp || !sp.parent) continue;
      sp.getWorldPosition(v);
      const dist = this.camera.position.distanceTo(v);
      const f = THREE.MathUtils.smoothstep(dist, 0.3, 2.2);
      sp.material.opacity = gs.base * f;
    }
    const fogBoost = 1 + Math.max(0, Math.min(1, Number((this.sceneState || {}).fogDensity) || 0)) * 0.35;
    for (const hb of (this._headBlooms || [])) {
      const sp = hb.sprite;
      if (!sp) continue;
      d.copy(this.camera.position).sub(hb.pos);
      const dist = Math.max(0.001, d.length());
      d.multiplyScalar(1 / dist);
      const dot = d.dot(hb.dir);
      // bloom comes from the lamp shining towards the camera; oblique angles fade gradually
      let k = Math.pow(Math.max(0, dot), 1.55) * fogBoost;
      if (dist < 0.22) k *= Math.max(0, dist / 0.22);
      sp.material.opacity = Math.max(0, Math.min(1, hb.base * k));
      sp.visible = sp.material.opacity > 0.003;
    }
  }

  _buildUnderglow(cfg) {
    const g = this.underglowGroup;
    while (g.children.length) g.remove(g.children[0]);
    g.position.set(0, 0, 0); g.quaternion.identity(); g.scale.set(1, 1, 1);
    if (this.ugUniforms) { this.ugUniforms.uUgCount.value = 0; this.ugUniforms.uUgStrength.value = 0; }
    const info = lightFixtureInfo(cfg);
    const ug = cfg.underglow || {};
    const ls = this.lightState || {};
    if (!ls.underglow || !info.underglow.ready) return;
    const zones = ug.zones || {};
    if (!Object.values(zones).some(Boolean)) return;
    const col = new THREE.Color(ug.color || '#19e3ff');
    const bright = Math.max(0.1, Number(ug.brightness) || 1);
    const bx = info.bbox || { min: [-2.2, 0, -0.9], max: [2.2, 1.2, 0.9] };
    const [mn, mx] = [bx.min, bx.max];
    const cx = (mn[0] + mx[0]) * 0.5, cz = (mn[2] + mx[2]) * 0.5;
    const halfW = Math.max(0.45, (mx[2] - mn[2]) * 0.5);
    const zS = Math.max(0.35, halfW * 0.68);
    const y0 = Math.max(mn[1] + 0.035, 0.028);
    let pivot = new THREE.Vector3(cx, y0, cz);
    if (info.underglow.source === 'socket' && info.underglow.items.length) {
      pivot.set(info.underglow.items[0].matrix[12], info.underglow.items[0].matrix[13], info.underglow.items[0].matrix[14]);
    }
    const adj = normT3(ug, 2000);
    const red = !!ug.redundant;
    const pos = pivot.clone();
    if (red) pos.add(new THREE.Vector3(adj.dx, adj.dy, adj.dz).multiplyScalar(0.001));
    const q = red ? new THREE.Quaternion().setFromEuler(new THREE.Euler(THREE.MathUtils.degToRad(adj.rx), THREE.MathUtils.degToRad(adj.ry), THREE.MathUtils.degToRad(adj.rz), 'XYZ')) : new THREE.Quaternion();
    const scl = red ? new THREE.Vector3(adj.sx, adj.sy, adj.sz) : new THREE.Vector3(1, 1, 1);
    g.position.copy(pos); g.quaternion.copy(q); g.scale.copy(scl);

    // Physical underglow: curved strip lamps mounted at the underbody mount (arc along the strip length,
    // downward-arched cross-section) that shine down onto the floor. The floor glow is computed as
    // analytic line lighting from these very strip curves on the stage floor materials — no decal planes.
    const carLen = Math.max(1.8, mx[0] - mn[0]);
    const stripW = 0.085;
    const arcDrop = 0.022;
    const bendAmt = 0.075;
    const mkStripGeo = (L, W, bend, alongX) => {
      const nu = 32, nv = 4;
      const p = [], idx = [], uv = [];
      for (let i = 0; i <= nu; i++) {
        const u = -1 + (2 * i) / nu;
        const along = u * L * 0.5;
        const latBend = bend * (1 - u * u);
        for (let j = 0; j <= nv; j++) {
          const v = -1 + (2 * j) / nv;
          const across = v * W * 0.5;
          const y = -arcDrop * (1 - v * v);
          if (alongX) p.push(along, y, latBend + across);
          else p.push(latBend + across, y, along);
          uv.push(u * 0.5 + 0.5, v * 0.5 + 0.5);
        }
      }
      for (let i = 0; i < nu; i++) {
        for (let j = 0; j < nv; j++) {
          const a = i * (nv + 1) + j, b = a + 1, c = a + (nv + 1), d = c + 1;
          idx.push(a, c, b, b, c, d);
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      return geo;
    };
    const stripMat = (intensity, halo) => new THREE.ShaderMaterial({
      uniforms: { uColor: { value: col.clone() }, uIntensity: { value: intensity }, uHalo: { value: halo ? 1 : 0 } },
      vertexShader: [
        'varying vec2 vUv;',
        'void main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }',
      ].join('\n'),
      fragmentShader: [
        'uniform vec3 uColor; uniform float uIntensity; uniform float uHalo; varying vec2 vUv;',
        'void main(){',
        '  float u = vUv.x * 2.0 - 1.0; float v = vUv.y * 2.0 - 1.0;',
        '  float ends = smoothstep(1.0, 0.80, abs(u));',
        '  float core = max(0.0, 1.0 - abs(v));',
        '  if (uHalo > 0.5) {',
        '    float a = ends * pow(core, 2.2) * uIntensity;',
        '    gl_FragColor = vec4(uColor * a, a);',
        '    return;',
        '  }',
        '  float body = pow(core, 1.35);',
        '  float a = ends * (0.20 + 0.80 * body) * uIntensity;',
        '  vec3 c = mix(uColor, vec3(1.0), pow(body, 3.0) * 0.22);',
        '  gl_FragColor = vec4(c * a, a);',
        '}',
      ].join('\n'),
      transparent: true, blending: THREE.AdditiveBlending, premultipliedAlpha: true,
      depthWrite: false, depthTest: true, side: THREE.DoubleSide, toneMapped: false,
    });

    const defs = {
      front: { c: [mx[0] - 0.09, y0, cz], alongX: false, L: halfW * 1.30, bend: bendAmt, dir: 1 },
      rear:  { c: [mn[0] + 0.09, y0, cz], alongX: false, L: halfW * 1.30, bend: -bendAmt, dir: -1 },
      left:  { c: [cx, y0, cz + zS * 0.92], alongX: true, L: carLen * 0.72, bend: 0.085, dir: 1 },
      right: { c: [cx, y0, cz - zS * 0.92], alongX: true, L: carLen * 0.72, bend: -0.085, dir: -1 },
    };
    const zadjAll = ug.zoneAdj || {};
    const built = [];
    for (const zk of UG_ZONES) {
      if (!zones[zk]) continue;
      const df = defs[zk];
      const za = normT3(zadjAll[zk] || {}, 2000);
      const zg = new THREE.Group();
      zg.position.set(df.c[0] - pivot.x + za.dx * 0.001, df.c[1] - pivot.y + za.dy * 0.001, df.c[2] - pivot.z + za.dz * 0.001);
      zg.rotation.y = THREE.MathUtils.degToRad(za.ry || 0);
      zg.scale.set(za.sx, za.sy, za.sz);
      g.add(zg);
      const coreMesh = new THREE.Mesh(mkStripGeo(df.L, stripW, df.bend, df.alongX), stripMat(Math.min(1.2, 0.82 * bright), false));
      coreMesh.renderOrder = 2; coreMesh.frustumCulled = false;
      zg.add(coreMesh);
      const haloMesh = new THREE.Mesh(mkStripGeo(df.L * 1.01, stripW * 3.0, df.bend, df.alongX), stripMat(Math.min(0.6, 0.30 * bright), true));
      haloMesh.position.y = -0.012;
      haloMesh.renderOrder = 2; haloMesh.frustumCulled = false;
      zg.add(haloMesh);
      built.push({ zg, df });
    }
    if (this.ugUniforms && built.length) {
      this.carGroup.updateMatrixWorld(true);
      const A = this.ugUniforms.uUgA.value, B = this.ugUniforms.uUgB.value;
      let seg = 0;
      const wp = new THREE.Vector3();
      for (const { zg, df } of built) {
        const NL = 4; // 4 segments (5 points) along the arc per zone
        let prev = null;
        for (let i = 0; i <= NL; i++) {
          const u = -1 + (2 * i) / NL;
          const along = u * df.L * 0.5;
          const lat = df.bend * (1 - u * u);
          const y = -0.012;
          if (df.alongX) wp.set(along, y, lat); else wp.set(lat, y, along);
          wp.applyMatrix4(zg.matrixWorld);
          if (prev && seg < 16) { A[seg].copy(prev); B[seg].copy(wp); seg++; }
          prev = (prev || new THREE.Vector3()).copy(wp);
        }
      }
      this.ugUniforms.uUgCount.value = seg;
      this.ugUniforms.uUgCol.value.copy(col);
      this.ugUniforms.uUgStrength.value = 0.22 * bright;
    }
  }

  _refreshExhaustReady() {
    const info = this.cfgRef ? lightFixtureInfo(this.cfgRef) : null;
    this._exhaustReady = !!(info && info.exhaust.ready);
    if (!this._exhaustReady) this.engineOn = false;
  }

  setEngine(on) {
    this._refreshExhaustReady();
    if (on && !this._exhaustReady) return false;
    this.engineOn = !!on; this.smokeTimer = 0;
    return true;
  }

  _exhaustDir(p, info) {
    const dirs = (info && info.exhaust && info.exhaust.dirs) || [];
    for (const d of dirs) {
      if (Math.abs(p.x - d.p[0]) < 1e-3 && Math.abs(p.y - d.p[1]) < 1e-3 && Math.abs(p.z - d.p[2]) < 1e-3) {
        return new THREE.Vector3(d.d[0], d.d[1], d.d[2]).normalize();
      }
    }
    const bx = (info && info.bbox) || { min: [-2.2, 0, -0.9], max: [2.2, 1.2, 0.9] };
    const cz = (bx.min[2] + bx.max[2]) * 0.5, halfW = Math.max(0.4, (bx.max[2] - bx.min[2]) * 0.5);
    const lat = Math.max(-1, Math.min(1, (p.z - cz) / halfW));
    return new THREE.Vector3(-1, 0.025, lat * 0.24).normalize();
  }

  _exhaustPorts(info) {
    // backfire anchor sockets are the authoritative exhaust positions; idle smoke uses the same list
    let pts = this._fixturePoints(info, 'backfire');
    if (!pts.length) pts = this._fixturePoints(info, 'exhaust');
    return pts.length ? pts : [new THREE.Vector3(0, 0.25, 0)];
  }

  triggerBackfire() {
    this._refreshExhaustReady();
    if (!this._exhaustReady || !this.cfgRef) return false;
    const info = lightFixtureInfo(this.cfgRef);
    const pts = this._exhaustPorts(info);
    const col = new THREE.Color((this.cfgRef.exhaust && this.cfgRef.exhaust.color) || '#ff7a1a');
    const glow = this._glowTexture(), smoke = this._smokeTexture();
    for (const p of pts) {
      const dir = this._exhaustDir(p, info);
      const base = p.clone().addScaledVector(dir, 0.06);
      // 1) instantaneous bright flash core (very short, crisp)
      for (let i = 0; i < 2; i++) {
        const mat = new THREE.SpriteMaterial({ map: glow, color: new THREE.Color('#fff6da'), transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
        const sp = new THREE.Sprite(mat);
        sp.position.copy(base);
        this.particleGroup.add(sp);
        const life = 0.07 + Math.random() * 0.05;
        this.particles.push({ sprite: sp, vel: dir.clone().multiplyScalar(1.4 + Math.random() * 1.4), life, maxLife: life, s0: 0.12 + Math.random() * 0.05, s1: 0.42 + Math.random() * 0.12, o0: 1.0, additive: true, ease: 0.5 });
      }
      // 2) sharp flame tongues: fast, short-lived, aligned along exhaust direction
      const nFl = 5;
      for (let i = 0; i < nFl; i++) {
        const tex = this._flameTexture(i % 2);
        const tint = i % 3 === 0 ? new THREE.Color('#fff0c8') : col.clone().offsetHSL((Math.random() - 0.5) * 0.03, 0.05, (Math.random() - 0.5) * 0.1);
        const mat = new THREE.SpriteMaterial({ map: tex, color: tint, transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
        mat.rotation = Math.PI / 2 + (Math.random() - 0.5) * 0.7;
        const sp = new THREE.Sprite(mat);
        const back = 0.04 + Math.random() * 0.22;
        sp.position.copy(base).addScaledVector(dir, back).add(new THREE.Vector3((Math.random() - 0.5) * 0.035, (Math.random() - 0.5) * 0.03, (Math.random() - 0.5) * 0.04));
        this.particleGroup.add(sp);
        const life = 0.11 + Math.random() * 0.11;
        const spd = 1.6 + Math.random() * 3.2;
        this.particles.push({ sprite: sp, vel: dir.clone().multiplyScalar(spd).add(new THREE.Vector3((Math.random() - 0.5) * 0.5, 0.15 + Math.random() * 0.35, (Math.random() - 0.5) * 0.5)), life, maxLife: life, s0: 0.055 + Math.random() * 0.03, s1: 0.20 + Math.random() * 0.14, o0: 1.0, additive: true, ease: 0.45 });
      }
      // 3) tiny ember sparks
      for (let i = 0; i < 10; i++) {
        const mat = new THREE.SpriteMaterial({ map: glow, color: new THREE.Color(Math.random() < 0.5 ? '#ffe9a8' : col.getHex()), transparent: true, opacity: 1, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
        const sp = new THREE.Sprite(mat);
        sp.position.copy(base).addScaledVector(dir, Math.random() * 0.12);
        this.particleGroup.add(sp);
        const life = 0.18 + Math.random() * 0.26;
        const v = dir.clone().multiplyScalar(3.0 + Math.random() * 4.5);
        v.x += (Math.random() - 0.5) * 1.6; v.y += (Math.random() - 0.2) * 1.4; v.z += (Math.random() - 0.5) * 1.6;
        this.particles.push({ sprite: sp, vel: v, life, maxLife: life, s0: 0.024 + Math.random() * 0.018, s1: 0.004, o0: 1.0, additive: true, ease: 0.2, grav: 1.6 });
      }
      // 4) a touch of light grey smoke (not black)
      for (let i = 0; i < 3; i++) {
        const mat = new THREE.SpriteMaterial({ map: smoke, color: new THREE.Color('#eef1f5'), transparent: true, opacity: 0.12, depthWrite: false });
        const sp = new THREE.Sprite(mat);
        sp.position.copy(base).addScaledVector(dir, 0.10 + Math.random() * 0.10);
        this.particleGroup.add(sp);
        const life = 0.45 + Math.random() * 0.35;
        this.particles.push({ sprite: sp, vel: dir.clone().multiplyScalar(0.55 + Math.random() * 0.5).add(new THREE.Vector3(0, 0.25 + Math.random() * 0.2, (Math.random() - 0.5) * 0.25)), life, maxLife: life, s0: 0.07, s1: 0.42 + Math.random() * 0.15, o0: 0.11, additive: false, ease: 0.7 });
      }
    }
    // brief coloured flash light
    if (!this._flashLight) {
      this._flashLight = new THREE.PointLight(col, 0, 6, 2);
      this.particleGroup.add(this._flashLight);
    }
    const first = pts[0] || new THREE.Vector3(0, 0.25, 0);
    const fdir = this._exhaustDir(first, info);
    this._flashLight.position.copy(first).addScaledVector(fdir, 0.12);
    this._flashLight.color.copy(col); this._flashLight.intensity = 26;
    this.backfireFlash = 0.13; this._backfireFlashMax = 0.13;
    return true;
  }

  _tickParticles(dt, now) {
    if (this.backfireFlash > 0) {
      this.backfireFlash -= dt;
      const mx = this._backfireFlashMax || 0.13;
      if (this._flashLight) this._flashLight.intensity = Math.max(0, 26 * Math.max(0, this.backfireFlash) / mx);
    }
    // exhaust idle smoke: same anchor points as backfire, light & subtle
    if (this.engineOn && this._exhaustReady && this.cfgRef) {
      this.smokeTimer -= dt;
      if (this.smokeTimer <= 0) {
        this.smokeTimer = 0.07;
        const info = lightFixtureInfo(this.cfgRef);
        const pts = this._exhaustPorts(info);
        for (const p of pts.slice(0, 4)) {
          if (Math.random() > 0.55) continue;
          const dir = this._exhaustDir(p, info);
          const mat = new THREE.SpriteMaterial({ map: this._smokeTexture(), color: new THREE.Color('#f2f4f7'), transparent: true, opacity: 0.12, depthWrite: false });
          const sp = new THREE.Sprite(mat);
          sp.position.copy(p).addScaledVector(dir, 0.07 + Math.random() * 0.06).add(new THREE.Vector3((Math.random() - 0.5) * 0.025, (Math.random() - 0.5) * 0.02, (Math.random() - 0.5) * 0.03));
          this.particleGroup.add(sp);
          const life = 1.0 + Math.random() * 0.7;
          this.particles.push({ sprite: sp, vel: dir.clone().multiplyScalar(0.32 + Math.random() * 0.28).add(new THREE.Vector3(0, 0.16 + Math.random() * 0.16, (Math.random() - 0.5) * 0.16)), life, maxLife: life, s0: 0.055, s1: 0.36 + Math.random() * 0.18, o0: 0.115, additive: false, ease: 0.7 });
        }
      }
    }
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.life -= dt;
      if (p.life <= 0) {
        this.particleGroup.remove(p.sprite);
        if (p.sprite.material) p.sprite.material.dispose();
        this.particles.splice(i, 1);
        continue;
      }
      const k = 1 - p.life / p.maxLife;
      p.sprite.position.addScaledVector(p.vel, dt);
      if (p.grav) p.vel.y -= p.grav * dt;
      else p.vel.y += (p.additive ? 0.1 : 0.16) * dt;
      p.vel.multiplyScalar(1 - 1.45 * dt);
      const s = p.s0 + (p.s1 - p.s0) * Math.pow(k, p.ease || 0.65);
      p.sprite.scale.set(s, s, 1);
      const env = p.additive ? Math.pow(1 - k, 0.55) : Math.sin(Math.PI * Math.min(1, k * 0.85 + 0.1));
      p.sprite.material.opacity = p.o0 * env;
    }
    if (this.particles.length > 220) {
      const drop = this.particles.splice(0, this.particles.length - 220);
      for (const p of drop) { this.particleGroup.remove(p.sprite); if (p.sprite.material) p.sprite.material.dispose(); }
    }
  }

  _applyWheelSteer() {
    const rad = THREE.MathUtils.degToRad(this.steerAngle || 0);
    const rot = new THREE.Matrix4().makeRotationY(rad);
    for (const wr of this.wheelRigs) {
      if (!wr.center) continue;
      const T = new THREE.Matrix4().makeTranslation(wr.center.x, wr.center.y, wr.center.z);
      const base = wr.baseMatrix ? wr.baseMatrix.clone() : new THREE.Matrix4();
      const m = new THREE.Matrix4().multiplyMatrices(base, T);
      if (wr.steerable) m.multiply(rot);
      wr.group.matrixAutoUpdate = false;
      wr.group.matrix.copy(m);
    }
    this.scene.updateMatrixWorld(true);
  }

  _applySteeringBone() {
    const rad = THREE.MathUtils.degToRad(this.steerAngle || 0) * -10;  // steering wheel turns ~10x front wheel angle
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), rad);
    for (const inst of this.skinnedParts) {
      for (const bone of inst.bones) {
        if (bone.name !== 'ANC_SteeringWheel_00') continue;
        const rest = bone.userData.rest;
        if (this.anim && this.anim.playing && this.anim.parsed && this.anim.parsed.tracks.has(bone.name)) continue;
        if ((this.layers || []).some((L) => L.playing && L.parsed && L.parsed.tracks.has(bone.name))) continue;
        if (Math.abs(this.steerAngle) < 0.01) {
          bone.quaternion.copy(rest.quat);
        } else {
          bone.quaternion.copy(rest.quat).multiply(q);
        }
      }
    }
  }

  setSteer(angle) {
    this.steerAngle = Math.max(-45, Math.min(45, Number(angle) || 0));
    this._applyWheelSteer();
    this._applySteeringBone();
    this.scene.updateMatrixWorld(true);
  }

  _applySteering() {
    this._applyWheelSteer();
    this._applySteeringBone();
  }


  refreshGlassColors(colors) {
    this.glassColors = normGlassColors({ glassColors: colors });
    this.carGroup.traverse((o) => {
      if (!o.isMesh || !o.userData || !o.userData.glassMatName) return;
      const base = o.userData.glassMatName || 'MAT_Glass';
      const m = this.material(base, { glassColors: this.glassColors });
      o.material = m;
      o.castShadow = !m.transparent;
    });
    this.scene.updateMatrixWorld(true);
  }

  // Remove connected shells that lie completely inside the embedded-wing box (Zonda rear kit):
  // used when the spoiler slot is 不安装 or a separately mounted wing replaces the stock wing.
  _pruneEmbeddedWing(geo, rule) {
    if (!geo || !geo.attributes || !geo.attributes.position) return null;
    if (!this._wingCache) this._wingCache = new Map();
    const key = geo.uuid + '|' + rule.xMax + '|' + rule.yMin + '|' + rule.yMax;
    if (this._wingCache.has(key)) return this._wingCache.get(key);
    const pos = geo.attributes.position, n = pos.count;
    // weld vertices by rounded position (hard edges / UV seams duplicate corners)
    const weld = new Map(), vid = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const k = Math.round(pos.getX(i) * 1e4) + ',' + Math.round(pos.getY(i) * 1e4) + ',' + Math.round(pos.getZ(i) * 1e4);
      let id = weld.get(k);
      if (id === undefined) { id = weld.size; weld.set(k, id); }
      vid[i] = id;
    }
    const m = weld.size, par = new Int32Array(m);
    for (let i = 0; i < m; i++) par[i] = i;
    const find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
    const unite = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) par[ra] = rb; };
    const idx = geo.index ? geo.index.array : null;
    const triCount = idx ? Math.floor(idx.length / 3) : Math.floor(n / 3);
    const vAt = (t, k) => vid[idx ? idx[t * 3 + k] : t * 3 + k];
    for (let t = 0; t < triCount; t++) { unite(vAt(t, 0), vAt(t, 1)); unite(vAt(t, 1), vAt(t, 2)); }
    const x1 = new Float32Array(m).fill(-Infinity), y0 = new Float32Array(m).fill(Infinity), y1 = new Float32Array(m).fill(-Infinity);
    for (let i = 0; i < n; i++) {
      const r = find(vid[i]), x = pos.getX(i), y = pos.getY(i);
      if (x > x1[r]) x1[r] = x;
      if (y < y0[r]) y0[r] = y;
      if (y > y1[r]) y1[r] = y;
    }
    const wing = new Uint8Array(m);
    for (let r = 0; r < m; r++) if (x1[r] > -Infinity && x1[r] < rule.xMax && y0[r] > rule.yMin && y1[r] > rule.yMax) wing[r] = 1;
    const out = new (n > 65535 ? Uint32Array : Uint16Array)(triCount * 3);
    let w = 0;
    for (let t = 0; t < triCount; t++) {
      if (wing[find(vAt(t, 0))]) continue;
      for (let k = 0; k < 3; k++) out[w++] = idx ? idx[t * 3 + k] : t * 3 + k;
    }
    const g = geo.clone();
    g.setIndex(new THREE.BufferAttribute(out.subarray(0, w), 1));
    g.boundingBox = null; g.boundingSphere = null;
    this._wingCache.set(key, g);
    return g;
  }

  _fitTyreGeometry(srcGeo, fit) {
    if (!this.tyreGeoCache) this.tyreGeoCache = new Map();
    const key = [srcGeo.uuid, fit.innerNatural.toFixed(5), fit.outerNatural.toFixed(5), fit.innerTarget.toFixed(5), fit.outerTarget.toFixed(5), fit.widthScale.toFixed(5)].join('|');
    if (this.tyreGeoCache.has(key)) return this.tyreGeoCache.get(key);
    const b0 = fit.innerNatural, R0 = fit.outerNatural, r1 = fit.innerTarget, R1 = fit.outerTarget, ws = fit.widthScale;
    const a = (R1 - r1) / Math.max(1e-6, R0 - b0);
    const b = r1 - a * b0;
    const pos = srcGeo.attributes.position;
    const arr = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      const rho = Math.hypot(x, y);
      const k = rho > 1e-7 ? (a * rho + b) / rho : a;
      arr[i * 3] = x * k;
      arr[i * 3 + 1] = y * k;
      arr[i * 3 + 2] = z * ws;
    }
    const geo = srcGeo.clone();
    geo.setAttribute('position', new THREE.BufferAttribute(arr, 3));
    if (geo.attributes.normal) geo.deleteAttribute('normal');
    if (geo.attributes.tangent) geo.deleteAttribute('tangent');
    geo.computeVertexNormals();
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
    if (this.tyreGeoCache.size > 48) this.tyreGeoCache.clear();
    this.tyreGeoCache.set(key, geo);
    return geo;
  }

  _clearCar() {
    while (this.carGroup.children.length) this.carGroup.remove(this.carGroup.children[0]);
    while (this.rigRoot.children.length) this.rigRoot.remove(this.rigRoot.children[0]);
    for (const g of [this.lightGroup, this.beamGroup, this.underglowGroup, this.particleGroup, this.fxGroup]) {
      if (!g) continue;
      while (g.children.length) g.remove(g.children[0]);
      this.carGroup.add(g);
    }
    for (const p of this.particles) { if (p.sprite && p.sprite.material) p.sprite.material.dispose(); }
    this.particles = [];
    this._flashLight = null; this.backfireFlash = 0; this.engineOn = false;
    this.skinnedParts = [];
    this._glassMeshes = [];
    this.wheelRigs = [];
    this.doorStates = { L: null, R: null };
    this.toggleStates = { roof: null, wing: null };
    if (this.tireShadowGroup) { this.tireShadowGroup.visible = false; for (const m of this.tireShadowGroup.children) m.visible = false; }
    if (this.contactShadow) this.contactShadow.visible = false;
    this.carGroup.position.set(0, 0, 0);
    this.rigRoot.position.set(0, 0, 0);
    this.carGroup.quaternion.identity();
    this.rigRoot.quaternion.identity();
  }

  setManifest(m) {
    this.manifest = m;
    this.partCache.clear();
    this.matCache.clear();
    this.paintMats.clear();
    this.paintCfg = (m.defaultConfig && m.defaultConfig.paints) || null;
    this.alphaTileCfg = (m.defaultConfig && m.defaultConfig.alphaTile) || {};
    this.carbonTileCfg = (m.defaultConfig && m.defaultConfig.carbonTile) || {};
    this.cfgRef = m.defaultConfig || null;
    this.lightState = { head: false, tail: false, reverse: false, interior: false, underglow: false };
    this.lightColors = { head: '#f4f7ff', tail: '#ff2a1a', reverse: '#ffffff', interior: '#ffd8a8' };
    this.paintMat.color.set(m.defaultConfig.paint || '#ff5b1f');
    const ps = Object.values(m.materials || {}).find((x) => x.kind === 'paint');
    if (ps) {
      this.paintMat.metalness = ps.metallic == null ? 0.72 : ps.metallic;
      this.paintMat.roughness = ps.roughness == null ? 0.27 : ps.roughness;
      this.paintMat.clearcoat = ps.clearcoat == null ? 0.85 : ps.clearcoat;
      this.paintMat.clearcoatRoughness = ps.clearcoatRoughness == null ? 0.06 : ps.clearcoatRoughness;
      this.paintMat.needsUpdate = true;
    }
    this._clearCar();
  }

  setPaint(hex) {
    this.paintMat.color.set(hex);
    if (this.paintCfg) {
      const first = Object.keys(this.paintCfg)[0];
      if (first) this.paintCfg[first].color = hex;
    }
    this.refreshPaintMaterials();
    if (this.accentRing) this.accentRing.color.set((typeof S !== 'undefined' && S.theme) ? S.theme.accent : hex);
  }

  async rebuild(manifest, cfg, opts = {}) {
    const token = ++this.rebuildSeq;
    this._idleRev = (this._idleRev || 0) + 1;
    this.manifest = manifest;
    if (!manifest) return null;
    this.cfgRef = cfg;
    this.paintCfg = cfg.paints || null;
    this.alphaTileCfg = cfg.alphaTile || {};
    this.carbonTileCfg = cfg.carbonTile || this.carbonTileCfg || {};
    this.lightState = Object.assign({ head: false, tail: false, reverse: false, interior: false, underglow: false },
      (typeof S !== 'undefined' && S.scene && S.scene.lights) ? S.scene.lights : (this.lightState || {}));
    if (cfg.lights) {
      this.lightColors = {
        head: cfg.lights.head ? cfg.lights.head.color : '#f4f7ff', tail: cfg.lights.tail ? cfg.lights.tail.color : '#ff2a1a',
        reverse: cfg.lights.reverse ? cfg.lights.reverse.color : '#ffffff', interior: cfg.lights.interior ? cfg.lights.interior.color : '#ffd8a8',
      };
    }
    this.matCache.clear();
    const glassColors = this.glassColors = normGlassColors(cfg);
    const spInfo = spoilerMountInfo(cfg);
    const plInfo = plateMountsInfo(cfg);
    const need = new Map();
    const body = [];
    const slotOf = (sid) => (manifest.slots || []).find((s) => s.id === sid);
    const optOf = (sid) => { const s = slotOf(sid); return s ? (s.options.find((o) => o.id === cfg.parts[sid]) || null) : null; };
    const rearOpt = optOf('rear_kit');
    const rearSock = (rearOpt || {}).sockets || {};
    const frontOpt = optOf('front_kit');
    const spoilerOpt = optOf('spoiler');
    // Cars whose stock wing shells are baked into the rear kit mesh (Zonda Cinque): drop those
    // shells when the selected spoiler is 不安装 (spoilerOpt == null) or a separately mounted wing.
    const embSel = !!(spoilerOpt && (spoilerOpt.embedded || spoilerOpt.id === '__embedded__'));
    const pruneWing = !!(rearOpt && rearOpt.wingPrune && !embSel);
    for (const slot of manifest.slots) {
      const oid = cfg.parts[slot.id];
      if (!oid || oid === '__none__') continue;
      const opt = slot.options.find((o) => o.id === oid);
      if (!opt || opt.embedded) continue;
      let mount = null;
      if (slot.id === 'spoiler' && opt.mount) {
        // Series / Tuning wings are authored around the origin and ride on the *current* rear
        // kit's Spoiler socket (position + rotation + scale), like universal wings.  The
        // redundant/manual spoiler adjustment applies here too.
        if (!spInfo.installable) continue;
        mount = new THREE.Matrix4().fromArray(spInfo.matrix);
      } else if (opt.mount && opt.mount.matrix) {
        mount = new THREE.Matrix4().fromArray(opt.mount.matrix);
      }
      if (slot.id === 'common_spoiler') {
        // universal wing: rear kit Spoiler socket / geometry anchor + manual redundancy adjustment
        if (!spInfo.installable) continue;
        mount = new THREE.Matrix4().fromArray(spInfo.matrix);
      }
      body.push({ slot, opt, mount, pruneWing: slot.id === 'rear_kit' && pruneWing });
      need.set(opt.id, opt);
    }
    // license plates: front / rear toggles are independent; each needs its mount on the selected kit
    const platesCfg = cfg.plates || {};
    const plateDef = (manifest.plates || []).find((p) => p.id === platesCfg.model);
    const plateTexSel = platesCfg.texture
      ? ((manifest.plateTextures || []).find((t) => t.id === platesCfg.texture) || null) : null;
    const plateItems = [];
    if (plateDef) {
      if (platesCfg.rear && plInfo.rear.ready) plateItems.push({ opt: plateDef, mount: new THREE.Matrix4().fromArray(plInfo.rear.matrix), role: 'plate_rear' });
      if (platesCfg.front && plInfo.front.ready) plateItems.push({ opt: plateDef, mount: new THREE.Matrix4().fromArray(plInfo.front.matrix), role: 'plate_front' });
      if (plateItems.length) need.set(plateDef.id, plateDef);
    }
    const wp = computeWheelPlan(manifest, cfg);
    if (wp) {
      for (const c of Object.values(wp.corners)) {
        for (const k of ['hub', 'tyre', 'disk', 'brake']) {
          if (c[k] && c[k].path) need.set(c[k].path, {});
        }
      }
    }
    let loaded;
    try {
      loaded = await Promise.all(Array.from(need.keys()).map(async (id) => [id, await this.loadPart(id)]));
    } catch (e) {
      console.error(e);
      if (opts.onError) opts.onError(e);
      return null;
    }
    if (token !== this.rebuildSeq) return null;
    const partsMap = new Map(loaded);
    this._clearCar();
    let tris = 0, meshes = 0;
    const ids = new Set();
    for (const { slot, opt, mount, pruneWing: doPrune } of body) {
      const part = partsMap.get(opt.id);
      if (!part) continue;
      ids.add(opt.id);
      const M = mount || new THREE.Matrix4();
      for (const e of part.entries) {
        let entry = e;
        if (doPrune && opt.wingPrune) {
          const g = this._pruneEmbeddedWing(e.geometry, opt.wingPrune);
          if (g) entry = Object.assign({}, e, { geometry: g });
        }
        this._addEntry(entry, M, this.carGroup, { skinned: true, glassColors });
        tris += Math.floor((entry.geometry.index ? entry.geometry.index.count : entry.geometry.attributes.position.count) / 3);
        meshes++;
      }
    }
    for (const it of plateItems) {
      const part = partsMap.get(it.opt.id);
      if (!part) continue;
      ids.add(it.opt.id);
      for (const e of part.entries) {
        this._addEntry(e, it.mount, this.carGroup, { skinned: false, plateTex: plateTexSel });
        tris += Math.floor((e.geometry.index ? e.geometry.index.count : e.geometry.attributes.position.count) / 3);
        meshes++;
      }
    }
    if (wp) {
      const order = ['brake', 'disk', 'hub', 'tyre'];
      for (const corner of ['FL', 'FR', 'RL', 'RR']) {
        const c = wp.corners[corner];
        const cornerGroup = new THREE.Group();
        cornerGroup.name = 'wheel_' + corner;
        cornerGroup.matrixAutoUpdate = false;
        this.carGroup.add(cornerGroup);
        const boneName = 'D_Rim_' + (corner[1] === 'L' ? 'L' : 'R') + '_' + (corner[0] === 'F' ? '01' : '02');
        const pivot = new THREE.Vector3(c.center[0], c.center[1], c.center[2]);
        this.wheelRigs.push({ group: cornerGroup, boneName, center: pivot, steerable: corner[0] === 'F', baseMatrix: new THREE.Matrix4() });
        for (const comp of order) {
          const info = c[comp];
          if (!info || !info.path) continue;
          const part = partsMap.get(info.path);
          if (!part) continue;
          ids.add(info.path);
          const cc = (comp === 'brake' || comp === 'disk') ? (c.brakeCenter || c.center) : c.center;
          // components are stored relative to the corner pivot so steering rotates around the wheel centre
          const local = new THREE.Vector3(cc[0] - pivot.x, cc[1] - pivot.y, cc[2] - pivot.z);
          let M;
          if (comp === 'tyre') {
            M = new THREE.Matrix4().makeTranslation(local.x, local.y, local.z);
          } else {
            const sc = new THREE.Vector3(info.scale[0], info.scale[1], info.scale[2]);
            M = new THREE.Matrix4().compose(local, new THREE.Quaternion(), sc);
          }
          for (const e of part.entries) {
            let useEntry = e;
            if (comp === 'tyre' && info.remap) {
              useEntry = Object.assign({}, e, { geometry: this._fitTyreGeometry(e.geometry, info.remap) });
            }
            this._addEntry(useEntry, M, cornerGroup, { skinned: false });
            tris += Math.floor((e.geometry.index ? e.geometry.index.count : e.geometry.attributes.position.count) / 3);
            meshes++;
          }
        }
      }
      this._applyWheelSteer();
    }
    this.scene.updateMatrixWorld(true);
    // Natural placement: wheels keep their stock hub bone positions (+ suspension offsets), and
    // the whole car is seated on the ground plane (y = 0) through its tyre contact points —
    // pitch/roll/height come from solveGroundPose() so bigger rear tyres lift the tail etc.
    // Cars without wheel data fall back to aligning the lowest assembled point.
    let poseQ, offsetY;
    if (wp && wp.pose) {
      poseQ = new THREE.Quaternion(wp.pose.quat[0], wp.pose.quat[1], wp.pose.quat[2], wp.pose.quat[3]);
      offsetY = wp.pose.translation[1];
    } else {
      const rawBox = new THREE.Box3().setFromObject(this.carGroup);
      poseQ = new THREE.Quaternion();
      offsetY = rawBox.isEmpty() ? 0 : -rawBox.min.y;
    }
    this.carGroup.quaternion.copy(poseQ);
    this.carGroup.position.set(0, offsetY, 0);
    this.rigRoot.quaternion.copy(poseQ);
    this.rigRoot.position.set(0, offsetY, 0);
    this.scene.updateMatrixWorld(true);
    const box = new THREE.Box3().setFromObject(this.carGroup);
    if (this.contactShadow && !box.isEmpty()) {
      const cs = box.getSize(new THREE.Vector3());
      const cc = box.getCenter(new THREE.Vector3());
      this.contactShadow.position.set(cc.x, 0.018, cc.z);
      this.contactShadow.scale.set(Math.max(1.2, cs.x * 1.02), Math.max(0.8, cs.z * 1.34), 1);
      this.contactShadow.visible = true;
      // tire contact patches straight under the four wheels
      if (this.tireShadowGroup) {
        const tw = new THREE.Vector3();
        const n = this.tireShadowGroup.children.length;
        for (let i = 0; i < n; i++) this.tireShadowGroup.children[i].visible = false;
        if (this.wheelRigs.length) {
          this.wheelRigs.forEach((wr, i) => {
            const m = this.tireShadowGroup.children[i];
            if (!m) return;
            tw.copy(wr.center).applyMatrix4(this.carGroup.matrixWorld);
            m.position.set(tw.x, 0.021, tw.z);
            m.scale.set(0.86, 0.62, 1);
            m.visible = true;
          });
        } else {
          // fallback: approximate four tire positions from the footprint
          const offX = cs.x * 0.31, offZ = cs.z * 0.36;
          [[-offX, -offZ], [-offX, offZ], [offX, -offZ], [offX, offZ]].forEach((o, i) => {
            const m = this.tireShadowGroup.children[i];
            if (!m) return;
            m.position.set(cc.x + o[0], 0.021, cc.z + o[1]);
            m.scale.set(0.82, 0.58, 1);
            m.visible = true;
          });
        }
        this.tireShadowGroup.visible = true;
      }
    }
    this.anim.active = !!this.anim.anim;
    if (this.anim.anim && this.anim.parsed) this.applyAnimationFrame(this.anim.time * this.anim.fps);
    else { this.doorStates = { L: null, R: null }; this.toggleStates = { roof: null, wing: null }; this.resetPose(); }
    // lighting fixtures, emissive maps, underglow, exhaust readiness & steering
    this.sceneState = (typeof S !== 'undefined' && S.scene) ? S.scene : this.sceneState;
    this._histValid = false;
    this.syncLighting(cfg, this.sceneState ? this.sceneState.lights : this.lightState);
    this.steerAngle = 0;
    this.setSteer(cfg.steer ? cfg.steer.angle : 0);
    if (opts.frame && !box.isEmpty()) this.frameBox(box);
    return { tris, meshes, parts: ids.size, box, wheelPlan: wp };
  }

  frameBox(box) {
    const center = box.getCenter(new THREE.Vector3());
    const size = box.getSize(new THREE.Vector3());
    const maxDim = Math.max(size.x, size.y, size.z, 3.2);
    const target = new THREE.Vector3(center.x, Math.max(0.42, box.min.y + size.y * 0.46), center.z);
    const dist = maxDim * 1.16 + 1.55;
    this.fit = { target, dist, maxDim };
    this.setView('front', true);
  }

  viewDir(name) {
    const map = {
      front: [0.86, 0.35, 0.72], side: [0.10, 0.22, 1.0], rear: [-0.84, 0.34, 0.70],
      top: [0.32, 1.25, 0.48], frontlow: [1.0, 0.12, 0.34], backlow: [-1.0, 0.14, 0.36],
    };
    return new THREE.Vector3(...(map[name] || map.front)).normalize();
  }

  setView(name, instant = false) {
    const dir = this.viewDir(name);
    const dist = this.fit.dist * (name === 'top' ? 1.08 : 1.0);
    const p1 = this.fit.target.clone().add(dir.multiplyScalar(dist));
    const t1 = this.fit.target.clone();
    if (instant) {
      this.camera.position.copy(p1);
      this.controls.target.copy(t1);
      this.controls.update();
      this.tween = null;
      return;
    }
    this.tween = { time0: performance.now(), ms: 620, p0: this.camera.position.clone(), p1, v0: this.controls.target.clone(), v1: t1 };
  }

  setAutoRotate(on) { this.controls.autoRotate = !!on; }

  /* ------------------------- animation preview ------------------------- */
  async prepareAnimations(manifest) {
    this.anim = { anim: null, parsed: null, frames: 0, fps: 30, time: 0, playing: false, speed: 1, loop: false, direction: 1, sideFilter: null, duration: 0, lastTick: 0 };
    this.doorStates = { L: null, R: null };
    this.toggleStates = { roof: null, wing: null };
    this.rootRig = null;
    this._animToken = (this._animToken || 0) + 1;
    const root = manifest && manifest.skeleton && manifest.skeleton.rootGltf;
    if (!root) return;
    try {
      const res = await fetch(encPath(root));
      const j = await res.json();
      const nodes = j.nodes || [];
      const parentOf = {};
      (nodes || []).forEach((n, i) => (n.children || []).forEach((c) => { parentOf[c] = i; }));
      const scenes = j.scenes || [];
      let roots = scenes.length ? (scenes[j.scene || 0].nodes || []) : [];
      if (!roots.length) { const ch = new Set(Object.keys(parentOf).map(Number)); roots = nodes.map((_, i) => i).filter((i) => !ch.has(i)); }
      const order = [];
      const walk = (idx, parent) => {
        if (idx == null || idx >= nodes.length) return;
        order.push({ idx, parent, node: nodes[idx] });
        (nodes[idx].children || []).forEach((c) => walk(c, idx));
      };
      roots.forEach((r) => walk(r, -1));
      const rest = {};
      const entries = [];
      const byName = new Map();
      this.restBones = new Map();
      for (const { idx, parent, node } of order) {
        const pos = new THREE.Vector3().fromArray(node.translation || [0, 0, 0]);
        const quat = new THREE.Quaternion().fromArray(node.rotation || [0, 0, 0, 1]);
        const scl = new THREE.Vector3().fromArray(node.scale || [1, 1, 1]);
        const local = node.matrix ? new THREE.Matrix4().fromArray(node.matrix) : new THREE.Matrix4().compose(pos, quat, scl);
        const world = parent >= 0 ? new THREE.Matrix4().multiplyMatrices(rest[parent], local) : local.clone();
        rest[idx] = world;
        const name = node.name || '';
        if (name && !byName.has(name)) byName.set(name, { idx, orderPos: entries.length, restInv: world.clone().invert() });
        if (name && !this.restBones.has(name)) this.restBones.set(name, { pos: pos.clone(), quat: quat.clone() });
        entries.push({ idx, parent, name, local, orderPos: entries.length });
      }
      // parents must appear before children: DFS guarantees this, so parent orderPos < child orderPos
      const posOf = new Map(order.map((o, i) => [o.idx, i]));
      entries.forEach((e) => { e.parentPos = e.parent >= 0 && posOf.has(e.parent) ? posOf.get(e.parent) : -1; });
      this.rootRig = { entries, byName };
    } catch (e) {
      console.warn('root skeleton for animation not available', e);
      this.rootRig = null;
    }
  }

  _ueDelta(pos, quat, perm = [0, 2, 1], signs = [-1, -1, -1]) {
    // Raw PSA quaternion -> glTF bone-local rotation:
    //   q_gltf = (signs[0]*raw[perm[0]], signs[1]*raw[perm[1]], signs[2]*raw[perm[2]], w)
    // Default perm [0,2,1] swaps UE y(right)/z(up) into glTF (y up, z right).  The manifest
    // supplies the per-animation transform (auto default + optional user axis corrections).
    const rv = [quat[0], quat[1], quat[2]];
    const v0 = signs[0] * rv[perm[0]], v1 = signs[1] * rv[perm[1]], v2 = signs[2] * rv[perm[2]];
    const q = new THREE.Quaternion(v0, v1, v2, quat[3]);
    if (q.lengthSq() > 1e-12) q.normalize(); else q.set(0, 0, 0, 1);
    // The PSA delta space is Y-mirrored relative to the glTF axes: lateral delta = -UE Y.
    // With +UE Y every left/right door pair slid toward the centre; negated they move outward.
    const t = new THREE.Vector3(pos[0] * 0.01, pos[2] * 0.01, -pos[1] * 0.01);
    return { q, t };
  }

  async _loadParsedAnim(anim) {
    if (this.animCache.has(anim.id)) return this.animCache.get(anim.id);
    const res = await fetch(encPath(anim.id));
    if (!res.ok) throw new Error('动画文件读取失败: ' + anim.label);
    const buf = await res.arrayBuffer();
    const dv = new DataView(buf);
    const dec = new TextDecoder('latin1');
    let p = 0, bones = [], keysOff = 0, keysLen = 0, keysCount = 0, nb = 0, frames = 0;
    while (p + 32 <= buf.byteLength) {
      let name = '';
      for (let i = 0; i < 20 && buf.byteLength > p + i; i++) { const c = dv.getUint8(p + i); if (c === 0) break; name += String.fromCharCode(c); }
      const size = dv.getInt32(p + 24, true), cnt = dv.getInt32(p + 28, true);
      if (size < 0 || cnt < 0 || p + 32 + size * cnt > buf.byteLength) break;
      const dataOff = p + 32;
      if (name === 'BONENAMES') {
        for (let i = 0; i < cnt; i++) {
          let s = '';
          for (let k = 0; k < 64; k++) { const c = dv.getUint8(dataOff + i * 120 + k); if (c === 0) break; s += String.fromCharCode(c); }
          bones.push(s);
        }
      } else if (name === 'ANIMINFO' && size * cnt >= 168) {
        nb = dv.getInt32(dataOff + 64 + 16 * 4, true);
        keysCount = dv.getInt32(dataOff + 64 + 19 * 4, true);
        frames = dv.getInt32(dataOff + 64 + 25 * 4, true);
      } else if (name === 'ANIMKEYS') {
        keysOff = dataOff; keysLen = size * cnt; keysCount = cnt;
      }
      p = dataOff + size * cnt;
    }
    nb = nb || bones.length;
    frames = frames || Math.floor(keysCount / Math.max(1, nb));
    const tracks = new Map();
    const flip = !!anim.flipRotation;
    const rotPerm = Array.isArray(anim.rotPerm) && anim.rotPerm.length === 3 ? anim.rotPerm : [0, 2, 1];
    const rotSigns = Array.isArray(anim.rotSigns) && anim.rotSigns.length === 3 ? anim.rotSigns : (flip ? [1, 1, 1] : [-1, -1, -1]);
    const absSet = new Set(anim.absoluteBones || []);
    // per-side door axis fixes: bones of the L / R door use their own perm/signs when configured
    const sideFixes = (anim.sideFixes && typeof anim.sideFixes === 'object') ? anim.sideFixes : {};
    const boneSide = {};
    for (const sk of ['L', 'R']) {
      if (!sideFixes[sk]) continue;
      for (const bn of ((anim.doorSides || {})[sk] || [])) boneSide[bn] = sk;
    }
    if (nb && frames > 1) {
      for (let bi = 0; bi < nb; bi++) {
        let moved = false;
        const q = new Float32Array(frames * 4), t = new Float32Array(frames * 3);
        const bn = bones[bi] || '';
        const abs = absSet.has(bn);
        const sf = boneSide[bn] ? sideFixes[boneSide[bn]] : null;
        const trPerm = (sf && Array.isArray(sf.perm) && sf.perm.length === 3) ? sf.perm : rotPerm;
        const trSigns = (sf && Array.isArray(sf.signs) && sf.signs.length === 3) ? sf.signs : rotSigns;
        for (let fi = 0; fi < frames; fi++) {
          const off = keysOff + (fi * nb + bi) * 32;
          if (off + 32 > buf.byteLength) break;
          const pos = [dv.getFloat32(off, true), dv.getFloat32(off + 4, true), dv.getFloat32(off + 8, true)];
          const quat = [dv.getFloat32(off + 12, true), dv.getFloat32(off + 16, true), dv.getFloat32(off + 20, true), dv.getFloat32(off + 24, true)];
          const d = this._ueDelta(pos, quat, trPerm, trSigns);
          q[fi * 4] = d.q.x; q[fi * 4 + 1] = d.q.y; q[fi * 4 + 2] = d.q.z; q[fi * 4 + 3] = d.q.w;
          t[fi * 3] = d.t.x; t[fi * 3 + 1] = d.t.y; t[fi * 3 + 2] = d.t.z;
          if (!moved && (Math.abs(pos[0]) + Math.abs(pos[1]) + Math.abs(pos[2]) > 0.05 || Math.abs(quat[3] + 1) > 0.002 || Math.abs(quat[0]) + Math.abs(quat[1]) + Math.abs(quat[2]) > 0.002)) moved = true;
        }
        if (moved && bn) tracks.set(bn, { q, t, abs });
      }
    }
    const parsed = { frames, fps: 30, duration: Math.max(0.1, (frames - 1) / 30), tracks, bones };
    this.animCache.set(anim.id, parsed);
    return parsed;
  }

  async _loadSyncTwins(anim) {
    if (!anim || !Array.isArray(anim.syncWith) || !anim.syncWith.length) return;
    for (const tid of anim.syncWith) {
      if (this.animCache.has(tid)) continue;
      const ta = ((this.manifest && this.manifest.animations) || []).find((x) => x.id === tid);
      if (!ta || ta.compatible === false) continue;
      try { await this._loadParsedAnim(ta); } catch (e) { console.error(e); }
    }
  }

  animInfo() {
    const a = this.anim;
    return {
      has: !!(a && a.anim), label: a && a.anim ? a.anim.label : '', time: a ? a.time : 0, duration: a ? a.duration : 0,
      playing: !!(a && a.playing), speed: a ? a.speed : 1, loop: a ? !!(a && a.loop) : false,
      frames: a ? a.frames : 0, fps: a ? a.fps : 30, group: a && a.anim ? a.anim.group : 'car',
      direction: a ? (a.direction || 1) : 1,
    };
  }

  async playAnimation(anim, autoplay = true, opts = {}) {
    const token = (this._animToken = (this._animToken || 0) + 1);
    let parsed;
    try { parsed = await this._loadParsedAnim(anim); } catch (e) { console.error(e); toast('动画读取失败：' + e.message, 'err'); return false; }
    await this._loadSyncTwins(anim);
    if (token !== this._animToken) return false;
    const dur = Math.max(0.1, parsed.duration);
    const reverse = !!opts.reverse;
    this.doorStates = { L: null, R: null };
    this.toggleStates = { roof: null, wing: null };
    if (typeof S !== 'undefined' && S.toggles) S.toggles = { roof: false, wing: false };
    this._seqToken = (this._seqToken || 0) + 1;
    for (const L of (this.layers || [])) { const r = L._resolve; L._resolve = null; if (r) r(L); }
    this.layers = [];
    if (this.onSlotsChange) this.onSlotsChange();
    this.anim = { anim, parsed, frames: parsed.frames, fps: parsed.fps, time: reverse ? dur : 0, playing: !!autoplay,
      speed: opts.speed || (this.anim ? this.anim.speed || 1 : 1), loop: opts.loop === true, direction: reverse ? -1 : 1,
      sideFilter: opts.side || null, duration: dur, lastTick: performance.now() };
    this.applyAnimationFrame(this.anim.time * this.anim.fps);
    if (this.onAnimFrame) this.onAnimFrame(this.animInfo());
    return true;
  }

  async refreshAnimationTransform(animId) {
    // Drop cached keys for one animation and re-apply it in place if it is currently playing/held.
    this.animCache.delete(animId);
    if (!this.anim || !this.anim.anim || this.anim.anim.id !== animId) return;
    const t = this.anim.time, playing = this.anim.playing;
    // Always take the refreshed animation record (new rotPerm / rotSigns) from the manifest:
    // this.anim.anim still points at the object that was passed to playAnimation().
    const fresh = ((this.manifest && this.manifest.animations) || []).find((a) => a.id === animId);
    const anim = fresh || this.anim.anim;
    let parsed;
    try { parsed = await this._loadParsedAnim(anim); } catch (e) { console.error(e); return; }
    this.anim = { anim, parsed, frames: parsed.frames, fps: parsed.fps, time: Math.min(t, parsed.duration), playing,
      speed: this.anim.speed || 1, loop: !!this.anim.loop, direction: this.anim.direction || 1,
      sideFilter: this.anim.sideFilter || null, duration: parsed.duration, lastTick: performance.now() };
    this.applyAnimationFrame(this.anim.time * this.anim.fps);
    // refresh door poses if a side fix changed while a door was held
    if (this.doorStates && (this.doorStates.L || this.doorStates.R)) {
      for (const sk of ['L', 'R']) {
        const st = this.doorStates[sk];
        if (st) { const fresh = ((this.manifest && this.manifest.animations) || []).find((a) => a.id === st.anim.id); if (fresh) st.anim = fresh; st.parsed = this.animCache.get(st.anim.id) || await this._loadParsedAnim(st.anim); }
      }
      this.applyDoorPose();
    }
    if (this.toggleStates && (this.toggleStates.roof || this.toggleStates.wing)) {
      for (const k of ['roof', 'wing']) {
        const st = this.toggleStates[k];
        if (!st) continue;
        const fresh = ((this.manifest && this.manifest.animations) || []).find((a) => a.id === st.anim.id);
        if (fresh) st.anim = fresh;
        st.parsed = this.animCache.get(st.anim.id) || await this._loadParsedAnim(st.anim);
        const tws = [];
        for (const tid of (st.anim.syncWith || [])) {
          const tp = this.animCache.get(tid);
          const ta = ((this.manifest && this.manifest.animations) || []).find((x) => x.id === tid);
          if (tp && ta) tws.push({ anim: ta, parsed: tp });
        }
        st.twins = tws;
      }
      if (!(this.anim && this.anim.anim)) this.applyDoorPose();
    }
    for (const L of (this.layers || [])) {
      if (L.anim && L.anim.id === animId) {
        const fresh2 = ((this.manifest && this.manifest.animations) || []).find((a) => a.id === animId) || L.anim;
        try { L.anim = fresh2; L.parsed = await this._loadParsedAnim(fresh2); } catch (e) { console.error(e); }
      }
    }
    if (this.layers && this.layers.length) this._composePose();
    if (this.onAnimFrame) this.onAnimFrame(this.animInfo());
  }

  stopAnimation() {
    this._animToken = (this._animToken || 0) + 1;
    this._seqToken = (this._seqToken || 0) + 1;
    for (const L of (this.layers || [])) { const r = L._resolve; L._resolve = null; if (r) r(L); }
    this.layers = [];
    this.anim = { anim: null, parsed: null, frames: 0, fps: 30, time: 0, playing: false, speed: 1, loop: false, direction: 1, sideFilter: null, duration: 0, lastTick: 0 };
    this.doorStates = { L: null, R: null };
    this.toggleStates = { roof: null, wing: null };
    if (typeof S !== 'undefined') { S.doors = { L: false, R: false }; S.toggles = { roof: false, wing: false }; }
    this.resetPose();
    if (this.onAnimFrame) this.onAnimFrame(this.animInfo());
    if (this.onSlotsChange) this.onSlotsChange();
  }

  _stopPrimaryOnly() {
    this._animToken = (this._animToken || 0) + 1;
    this.anim = { anim: null, parsed: null, frames: 0, fps: 30, time: 0, playing: false, speed: 1, loop: false, direction: 1, sideFilter: null, duration: 0, lastTick: 0 };
  }

  async playLayer(anim, opts = {}) {
    if (!anim) return null;
    let parsed;
    try { parsed = await this._loadParsedAnim(anim); } catch (e) { console.error(e); toast('动画读取失败：' + e.message, 'err'); return null; }
    await this._loadSyncTwins(anim);
    const dur = Math.max(0.1, parsed.duration);
    const reverse = !!opts.reverse;
    if (opts.stopPrimary !== false) this._stopPrimaryOnly();
    if (opts.clearOthers) {
      for (const L of this.layers) { const r = L._resolve; L._resolve = null; if (r) r(L); }
      this.layers = [];
    }
    const key = opts.key || ('layer' + (++this._layerSeq));
    const layer = {
      key, anim, parsed, frames: parsed.frames, fps: parsed.fps, duration: dur,
      time: reverse ? dur : 0, playing: opts.autoplay !== false, speed: opts.speed || 1,
      loop: !!opts.loop, direction: reverse ? -1 : 1, sideFilter: opts.side || null, _resolve: null,
    };
    this.layers = this.layers.filter((L) => L.key !== key);
    this.layers.push(layer);
    this._composePose();
    if (this.onSlotsChange) this.onSlotsChange();
    return layer;
  }

  stopLayer(key) {
    const L = this.layers.find((x) => x.key === key);
    if (!L) return;
    const r = L._resolve; L._resolve = null; if (r) r(L);
    this.layers = this.layers.filter((x) => x !== L);
    this._composePose();
    if (this.onSlotsChange) this.onSlotsChange();
  }

  clearLayers() {
    this._seqToken = (this._seqToken || 0) + 1;
    for (const L of this.layers) { const r = L._resolve; L._resolve = null; if (r) r(L); }
    const had = this.layers.length > 0;
    this.layers = [];
    if (had) this._composePose();
    if (this.onSlotsChange) this.onSlotsChange();
  }

  stopSequence() {
    this._seqToken = (this._seqToken || 0) + 1;
    for (const L of this.layers) { const r = L._resolve; L._resolve = null; if (r) r(L); }
    this.layers = [];
    this._composePose();
    if (this.onSlotsChange) this.onSlotsChange();
  }

  async playSlotSequence(steps) {
    const token = (this._seqToken = (this._seqToken || 0) + 1);
    this._stopPrimaryOnly();
    for (const L of this.layers) { const r = L._resolve; L._resolve = null; if (r) r(L); }
    this.layers = [];
    this._composePose();
    if (this.onSlotsChange) this.onSlotsChange();
    for (let i = 0; i < steps.length; i++) {
      if (token !== this._seqToken) return false;
      const st = steps[i];
      // Keep every completed slot layer in the held pose so the next animation starts from
      // the previous slot's end state instead of resetting to the rest pose.
      const key = st.key || ('seq:' + i + ':' + Date.now());
      const layer = await this.playLayer(st.anim, { key, reverse: !!st.reverse, loop: false, speed: st.speed || 1, stopPrimary: false });
      if (!layer) continue;
      if (token !== this._seqToken) return false;
      await new Promise((res) => { layer._resolve = res; if (!layer.playing) res(layer); });
      if (token !== this._seqToken) return false;
      this._composePose();
    }
    if (token === this._seqToken) { this._composePose(); if (this.onSlotsChange) this.onSlotsChange(); }
    return true;
  }
  layerPlaying(key) { return !!(this.layers || []).find((L) => L.key === key && L.playing); }

  toggleAnimation() {
    if (!this.anim || !this.anim.anim || !this.anim.parsed) return;
    const dir = this.anim.direction || 1;
    if (!this.anim.playing) {
      if (dir > 0 && this.anim.time >= this.anim.duration - 0.01) this.anim.time = 0;
      if (dir < 0 && this.anim.time <= 0.01) this.anim.time = this.anim.duration;
    }
    this.anim.playing = !this.anim.playing;
    this.anim.lastTick = performance.now();
    if (this.onAnimFrame) this.onAnimFrame(this.animInfo());
  }

  seekAnimation(t, keepPlaying = false) {
    if (!this.anim || !this.anim.anim || !this.anim.parsed) return;
    this.anim.time = Math.max(0, Math.min(this.anim.duration, t));
    if (!keepPlaying) this.anim.playing = false;
    this.anim.lastTick = performance.now();
    this.applyAnimationFrame(this.anim.time * this.anim.fps);
    if (this.onAnimFrame) this.onAnimFrame(this.animInfo());
  }

  resetPose() {
    for (const inst of this.skinnedParts) {
      for (const bone of inst.bones) {
        const rest = bone.userData.rest;
        bone.position.copy(rest.pos); bone.quaternion.copy(rest.quat); bone.scale.copy(rest.scale);
      }
    }
    for (const wr of this.wheelRigs) wr.baseMatrix = new THREE.Matrix4();
    this._applySteering();
  }

  /* ------------------------- door open / close ------------------------- */
  async playDoor(anim, side, open, speed = 1.0) {
    if (!anim || !side) return false;
    let parsed;
    try { parsed = await this._loadParsedAnim(anim); } catch (e) { console.error(e); toast('车门动画读取失败：' + e.message, 'err'); return false; }
    const bones = new Set(((anim.doorSides || {})[side]) || []);
    if (!bones.size) return false;
    // door actions take over from generic playback (keeps other side's pose and extra animation layers intact)
    this._stopPrimaryOnly();
    const dur = Math.max(0.1, parsed.duration);
    const existing = this.doorStates[side];
    const cur = existing && existing.anim.id === anim.id && existing.parsed.classKey === undefined ? existing : null;
    const startT = cur ? existing.t : (open ? 0 : dur);
    this.doorStates[side] = { anim, parsed, side, t: startT, target: open ? dur : 0, dur, playing: true, speed: Math.max(0.2, speed || 1), bones };
    this.applyDoorPose();
    return true;
  }

  /* --------------------- convertible roof / active wing --------------------- */
  async playToggle(kind, anim, open, speed = 1.0) {
    if (!anim || !kind) return false;
    let parsed;
    try { parsed = await this._loadParsedAnim(anim); } catch (e) { console.error(e); toast('动画读取失败：' + e.message, 'err'); return false; }
    await this._loadSyncTwins(anim);
    this._stopPrimaryOnly();
    const dur = Math.max(0.1, parsed.duration);
    const existing = this.toggleStates ? this.toggleStates[kind] : null;
    const cur = existing && existing.anim.id === anim.id ? existing : null;
    const startT = cur ? existing.t : (open ? 0 : dur);
    const twins = [];
    for (const tid of (anim.syncWith || [])) {
      const tp = this.animCache.get(tid);
      const ta = ((this.manifest && this.manifest.animations) || []).find((x) => x.id === tid);
      if (tp && ta) twins.push({ anim: ta, parsed: tp });
    }
    if (!this.toggleStates) this.toggleStates = { roof: null, wing: null };
    this.toggleStates[kind] = { anim, parsed, twins, t: startT, target: open ? dur : 0, dur, playing: true, speed: Math.max(0.2, speed || 1) };
    this.applyDoorPose();
    return true;
  }

  _tickToggles(dt, now) {
    const ts = this.toggleStates;
    if (!ts) return;
    let any = false, active = false;
    for (const k of ['roof', 'wing']) {
      const st = ts[k];
      if (!st) continue;
      any = true;
      if (!st.playing) continue;
      active = true;
      // play at the clip's natural 30 fps rate (long roof folds take their real duration;
      // 2-frame instant swaps finish in ~0.12 s)
      const total = Math.max(0.12, st.dur);
      const step = (st.dur / total) * dt * (st.speed || 1);
      if (st.target >= st.t) st.t = Math.min(st.target, st.t + step);
      else st.t = Math.max(st.target, st.t - step);
      if (Math.abs(st.t - st.target) < 1e-4) { st.t = st.target; st.playing = false; }
      if (typeof S !== 'undefined' && S.toggles) S.toggles[k] = st.target > 0 ? st.t > 0.001 : st.t > st.dur * 0.5;
    }
    if (any && active) this.applyDoorPose();
  }

  _applyTogglesPose() {
    const ts = this.toggleStates;
    if (!ts) return;
    for (const k of ['roof', 'wing']) {
      const st = ts[k];
      if (!st || !st.parsed) continue;
      this._applyTrackPose(st.parsed, st.t, null, { anim: st.anim });
      for (const tw of (st.twins || [])) this._applyTrackPose(tw.parsed, st.t, null, { anim: tw.anim });
    }
  }

  _tickDoors(dt, now) {
    let any = false, active = false;
    for (const sk of ['L', 'R']) {
      const st = this.doorStates && this.doorStates[sk];
      if (!st) continue;
      any = true;
      if (st.playing) {
        active = true;
        const step = dt * (st.dur / 1.15) * (st.speed || 1);
        if (st.target >= st.t) st.t = Math.min(st.target, st.t + step);
        else st.t = Math.max(st.target, st.t - step);
        if (Math.abs(st.t - st.target) < 1e-4) { st.t = st.target; st.playing = false; }
        if (typeof S !== 'undefined' && S.doors) S.doors[sk] = st.target > 0 ? st.t > 0.001 : st.t > st.dur * 0.5;
      }
    }
    if (any && active) this.applyDoorPose();
    if (any && typeof S !== 'undefined' && S.updateDoorButtons) S.updateDoorButtons();
  }

  _resetBones() {
    for (const inst of this.skinnedParts) {
      for (const bone of inst.bones) {
        const rest = bone.userData.rest;
        bone.position.copy(rest.pos); bone.quaternion.copy(rest.quat); bone.scale.copy(rest.scale);
      }
    }
    for (const wr of this.wheelRigs) wr.baseMatrix = new THREE.Matrix4();
  }

  _applyDoorsPoseOnly() {
    for (const sk of ['L', 'R']) {
      const st = this.doorStates && this.doorStates[sk];
      if (!st || !st.parsed) continue;
      const parsed = st.parsed;
      const frames = parsed.frames;
      const frame = Math.max(0, Math.min(frames - 1, st.t * parsed.fps));
      const f0 = Math.floor(frame), f1 = Math.min(frames - 1, f0 + 1), k = frame - f0;
      const samples = new Map();
      for (const bn of st.bones) {
        const tr = parsed.tracks.get(bn);
        if (tr) samples.set(bn, this._sampleTrack(tr, f0, f1, k));
      }
      for (const inst of this.skinnedParts) {
        for (const bone of inst.bones) {
          const d = samples.get(bone.name);
          if (!d) continue;
          const rest = bone.userData.rest;
          if (d.abs) { bone.position.copy(d.t); bone.quaternion.copy(d.q); bone.scale.copy(rest.scale); }
          else { bone.position.copy(rest.pos).add(d.t); bone.quaternion.copy(d.q).multiply(rest.quat); bone.scale.copy(rest.scale); }
        }
      }
    }
  }

  applyDoorPose() {
    this._composePose();
  }

  _applyTrackPose(parsed, time, sideFilter, opt = {}) {
    if (!parsed) return;
    const frames = parsed.frames;
    const frame = Math.max(0, Math.min(frames - 1, time * parsed.fps));
    const f0 = Math.floor(frame), f1 = Math.min(frames - 1, f0 + 1), k = frame - f0;
    const samples = new Map();
    for (const [name, tr] of parsed.tracks) samples.set(name, this._sampleTrack(tr, f0, f1, k));
    const sideAllowed = (sideFilter && opt.anim && opt.anim.doorSides) ? new Set((opt.anim.doorSides[sideFilter] || [])) : null;
    for (const inst of this.skinnedParts) {
      for (const bone of inst.bones) {
        const rest = bone.userData.rest;
        const d = (sideAllowed && !sideAllowed.has(bone.name)) ? null : samples.get(bone.name);
        if (!d) continue;
        if (d.abs) {
          bone.position.copy(d.t); bone.quaternion.copy(d.q); bone.scale.copy(rest.scale);
        } else {
          // Additive on top of the current pose (rest for the first track, previous held layers
          // for sequential slots) so overlapping bones compose instead of snapping back to rest.
          bone.position.add(d.t);
          bone.quaternion.premultiply(d.q);
          bone.scale.copy(rest.scale);
        }
      }
    }
    if (this.rootRig && this.wheelRigs.length) {
      const entries = this.rootRig.entries;
      const rootDriven = entries.some((e) => e.name && samples.has(e.name));
      if (rootDriven) {
        const worlds = new Array(entries.length);
        for (let i = 0; i < entries.length; i++) {
          const e = entries[i];
          let local = e.local;
          const d = e.name ? samples.get(e.name) : null;
          if (d) {
            const dm = new THREE.Matrix4().compose(d.t, d.q, new THREE.Vector3(1, 1, 1));
            local = d.abs ? dm : dm.multiply(e.local.clone());
          }
          worlds[i] = e.parentPos >= 0 ? new THREE.Matrix4().multiplyMatrices(worlds[e.parentPos], local) : local.clone();
        }
        for (const wr of this.wheelRigs) {
          const info = this.rootRig.byName.get(wr.boneName);
          const base = new THREE.Matrix4();
          if (info) base.multiplyMatrices(worlds[info.orderPos != null ? info.orderPos : info.idx], info.restInv);
          wr.baseMatrix = base;
        }
      }
    }
  }

  _composePose(primaryFrameOverride) {
    this._resetBones();
    const allAnims = (this.manifest && this.manifest.animations) || [];
    const explicit = new Set();
    if (this.anim && this.anim.anim) explicit.add(this.anim.anim.id);
    for (const L of (this.layers || [])) if (L && L.anim && L.anim.id) explicit.add(L.anim.id);
    const applyTwins = (anim, time) => {
      if (!anim || !Array.isArray(anim.syncWith) || !anim.syncWith.length) return;
      for (const tid of anim.syncWith) {
        if (explicit.has(tid)) continue;                 // user already drives this one in its own slot
        const tp = this.animCache.get(tid);
        if (!tp) continue;
        const ta = allAnims.find((x) => x.id === tid) || null;
        this._applyTrackPose(tp, time, null, { anim: ta });
      }
    };
    if (this.anim && this.anim.parsed) {
      const fr = primaryFrameOverride != null ? primaryFrameOverride : this.anim.time * this.anim.fps;
      const tSec = fr / Math.max(1, this.anim.fps);
      this._applyTrackPose(this.anim.parsed, tSec, this.anim.sideFilter || null, { anim: this.anim.anim });
      applyTwins(this.anim.anim, tSec);
    }
    for (const L of (this.layers || [])) {
      if (!L || !L.parsed) continue;
      this._applyTrackPose(L.parsed, L.time, L.sideFilter || null, { anim: L.anim });
      applyTwins(L.anim, L.time);
    }
    this._applyDoorsPoseOnly();
    this._applyTogglesPose();
    this._applySteering();
    this.scene.updateMatrixWorld(true);
  }

  _sampleTrack(tr, f0, f1, k) {
    const q0 = new THREE.Quaternion(tr.q[f0 * 4], tr.q[f0 * 4 + 1], tr.q[f0 * 4 + 2], tr.q[f0 * 4 + 3]);
    let q;
    if (f1 === f0) q = q0;
    else {
      const q1 = new THREE.Quaternion(tr.q[f1 * 4], tr.q[f1 * 4 + 1], tr.q[f1 * 4 + 2], tr.q[f1 * 4 + 3]);
      q = q0.clone().slerp(q1, k);
    }
    const t = new THREE.Vector3(
      tr.t[f0 * 3] + (tr.t[f1 * 3] - tr.t[f0 * 3]) * k,
      tr.t[f0 * 3 + 1] + (tr.t[f1 * 3 + 1] - tr.t[f0 * 3 + 1]) * k,
      tr.t[f0 * 3 + 2] + (tr.t[f1 * 3 + 2] - tr.t[f0 * 3 + 2]) * k,
    );
    return { q, t, abs: !!tr.abs };
  }

  applyAnimationFrame(frameFloat) {
    if (!this.anim || !this.anim.parsed) { this._composePose(); return; }
    this._composePose(frameFloat);
  }

  /* ------------------------- photo mode ------------------------- */
  _bindPhotoEvents() {
    const cv = this.canvas;
    cv.addEventListener('contextmenu', (e) => e.preventDefault());
    cv.addEventListener('pointerdown', (e) => {
      if (!this.photo.active) return;
      try { cv.setPointerCapture(e.pointerId); } catch (err) {}
      this.photo.drag = { button: e.button, x: e.clientX, y: e.clientY };
    });
    cv.addEventListener('pointermove', (e) => {
      const d = this.photo.drag;
      if (!this.photo.active || !d) return;
      const dx = e.clientX - d.x, dy = e.clientY - d.y;
      d.x = e.clientX; d.y = e.clientY;
      if (Math.abs(dx) + Math.abs(dy) > 1.5) d.moved = true;
      if (d.moved && d.button === 0) {
        // left drag: rotate the scene around the current target
        const off = this.camera.position.clone().sub(this.controls.target);
        const sph = new THREE.Spherical().setFromVector3(off);
        sph.theta -= dx * 0.006;
        sph.phi = Math.max(0.05, Math.min(Math.PI * 0.495, sph.phi - dy * 0.006));
        off.setFromSpherical(sph);
        this.camera.position.copy(this.controls.target).add(off);
        this.camera.lookAt(this.controls.target);
      } else if (d.moved && d.button === 2) {
        // right drag: rotate the camera in place (look around)
        const eul = new THREE.Euler().setFromQuaternion(this.camera.quaternion, 'YXZ');
        eul.y -= dx * 0.005;
        eul.x = Math.max(-1.45, Math.min(1.45, eul.x - dy * 0.005));
        this.camera.quaternion.setFromEuler(eul);
        const dist = Math.max(1.5, this.camera.position.distanceTo(this.controls.target));
        const fwd = new THREE.Vector3(); this.camera.getWorldDirection(fwd);
        this.controls.target.copy(this.camera.position).addScaledVector(fwd, dist);
      }
    });
    const end = (e) => {
      const d = this.photo.drag;
      if (d && e.button === d.button) {
        if (this.photo.active && d.button === 0 && !d.moved && e.type === 'pointerup') this._photoFocusAt(e.clientX, e.clientY);
        this.photo.drag = null;
      }
    };
    cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
    cv.addEventListener('wheel', (e) => {
      if (!this.photo.active) return;
      e.preventDefault();
      this.photo.fov = Math.max(12, Math.min(100, this.photo.fov + Math.sign(e.deltaY) * 2.5));
      this.camera.fov = this.photo.fov; this.camera.updateProjectionMatrix();
      if (typeof S !== 'undefined' && S.photo) { S.photo.fov = this.photo.fov; if (S.syncPhotoUI) S.syncPhotoUI(); }
    }, { passive: false });
    window.addEventListener('keydown', (e) => {
      if (!this.photo.active) return;
      if (['KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyQ', 'KeyE', 'ShiftLeft', 'ShiftRight'].includes(e.code)) { this.photo.keys[e.code] = true; e.preventDefault(); }
    });
    window.addEventListener('keyup', (e) => { this.photo.keys[e.code] = false; });
    window.addEventListener('blur', () => { this.photo.keys = {}; this.photo.drag = null; });
  }

  _photoFocusAt(clientX, clientY) {
    if (typeof S === 'undefined' || !S.photo) return;
    const rect = this.canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    const ndc = new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -(((clientY - rect.top) / rect.height) * 2 - 1));
    const rc = new THREE.Raycaster();
    this.scene.updateMatrixWorld(true);
    this.camera.updateMatrixWorld(true);
    rc.setFromCamera(ndc, this.camera);
    const hits = rc.intersectObject(this.carGroup, true).filter((h) => h.object.isMesh && h.object.visible && !(h.object.material && h.object.material.transparent));
    let dist = null;
    if (hits.length) dist = hits[0].distance;
    else {
      // fall back to the distance to the orbit target plane
      const fwd = new THREE.Vector3(); this.camera.getWorldDirection(fwd);
      const toT = this.controls.target.clone().sub(this.camera.position);
      dist = Math.max(0.5, toT.dot(fwd));
    }
    dist = Math.max(0.4, Math.min(60, dist));
    S.photo.focus = Math.round(dist * 100) / 100;
    this.photo.focus = S.photo.focus;
    if (typeof savePhotoState === 'function') savePhotoState();
    if (typeof syncPhotoUI === 'function') syncPhotoUI();
    if (typeof toast === 'function') toast(`已对焦：${dist.toFixed(2)} m`, 'ok');
  }

  _controlPhotoCamera(dt) {
    const k = this.photo.keys || {};
    if (!k.KeyW && !k.KeyS && !k.KeyA && !k.KeyD && !k.KeyQ && !k.KeyE) return;
    const speed = ((k.ShiftLeft || k.ShiftRight) ? 6.5 : 3.0) * dt;
    const fwd = new THREE.Vector3(); this.camera.getWorldDirection(fwd);
    fwd.y = 0; if (fwd.lengthSq() < 1e-6) fwd.set(0, 0, -1); fwd.normalize();
    const right = new THREE.Vector3().crossVectors(fwd, new THREE.Vector3(0, 1, 0)).normalize();
    const move = new THREE.Vector3();
    if (k.KeyW) move.addScaledVector(fwd, speed);
    if (k.KeyS) move.addScaledVector(fwd, -speed);
    if (k.KeyD) move.addScaledVector(right, speed);
    if (k.KeyA) move.addScaledVector(right, -speed);
    if (k.KeyE) move.y += speed;
    if (k.KeyQ) move.y -= speed;
    this.camera.position.add(move);
    this.controls.target.add(move);
  }

  _tickPhoto(dt) {}

  enterPhoto() {
    this.photo.active = true;
    this.photo.keys = {}; this.photo.drag = null;
    this.photo.focus = (typeof S !== 'undefined' && S.photo && S.photo.focus) ? S.photo.focus : 6;
    this.photo.prevFov = this.camera.fov;
    this.photo.fov = (typeof S !== 'undefined' && S.photo && S.photo.fov) ? S.photo.fov : this.camera.fov;
    this.camera.fov = this.photo.fov; this.camera.updateProjectionMatrix();
    this.controls.enabled = false;
    this.controls.autoRotate = false;
    document.body.classList.add('photo-mode');
    const pn = $('#photoPanel'), vg = $('#photoVignette'), ht = $('#photoHint');
    if (pn) pn.hidden = false; if (vg) vg.hidden = false; if (ht) ht.hidden = false;
    this.applyPhotoLive();
  }

  exitPhoto() {
    this.photo.active = false;
    this.photo.keys = {}; this.photo.drag = null;
    this.controls.enabled = true;
    this.camera.fov = this.photo.prevFov || 34; this.camera.updateProjectionMatrix();
    document.body.classList.remove('photo-mode');
    const pn = $('#photoPanel'), vg = $('#photoVignette'), ht = $('#photoHint');
    if (pn) pn.hidden = true; if (vg) vg.hidden = true; if (ht) ht.hidden = true;
    this.canvas.style.filter = '';
  }

  applyPhotoLive() {
    if (!this.canvas) return;
    const p = (typeof S !== 'undefined' && S.photo) ? S.photo : defaultPhoto();
    if (!this.photo.active) { this.canvas.style.filter = ''; return; }
    this.canvas.style.filter = (typeof photoCssFilter === 'function') ? photoCssFilter(p) : '';
    const vg = $('#photoVignette');
    if (vg) vg.style.opacity = String(Math.max(0, Math.min(1, Number(p.vignette) || 0)));
  }

  capturePhoto() {
    const p = (typeof S !== 'undefined' && S.photo) ? S.photo : defaultPhoto();
    const res = String(p.resolution || '1920x1080').split('x').map(Number);
    const W = Math.max(64, res[0] || 1920), H = Math.max(64, res[1] || 1080);
    const r = this.renderer;
    const prevPR = r.getPixelRatio();
    const prevSize = new THREE.Vector2(); r.getSize(prevSize);
    const prevAspect = this.camera.aspect;
    // supersampled capture for clean anti-aliasing (TAA history is off in still captures)
    const px = W * H;
    const ss = px <= 1920 * 1080 * 1.15 ? 2 : (px <= 2560 * 1440 * 1.15 ? 1.5 : 1.25);
    const RW = Math.max(64, Math.round(W * ss)), RH = Math.max(64, Math.round(H * ss));
    r.setPixelRatio(1); r.setSize(RW, RH, false);
    this.camera.aspect = W / H; this.camera.updateProjectionMatrix();
    // full pipeline at supersampled resolution: SSAO + depth-of-field (focus/aperture) + glass absorption + bloom/beams
    this._ensureRT(RW, RH);
    this._renderFrame({ capture: true, width: RW, height: RH });
    const out = document.createElement('canvas'); out.width = W; out.height = H;
    const ctx = out.getContext('2d');
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.filter = (typeof photoCssFilter === 'function') ? photoCssFilter(p) : 'none';
    ctx.drawImage(r.domElement, 0, 0, W, H);
    ctx.filter = 'none';
    const temp = Number(p.temperature) || 0, tint = Number(p.tint) || 0;
    if (Math.abs(temp) > 0.5) {
      ctx.save(); ctx.globalCompositeOperation = 'soft-light';
      ctx.fillStyle = temp > 0 ? `rgba(255,150,60,${Math.min(0.5, Math.abs(temp) / 100 * 0.42)})` : `rgba(70,140,255,${Math.min(0.5, Math.abs(temp) / 100 * 0.42)})`;
      ctx.fillRect(0, 0, W, H); ctx.restore();
    }
    if (Math.abs(tint) > 0.5) {
      ctx.save(); ctx.globalCompositeOperation = 'soft-light';
      ctx.fillStyle = tint > 0 ? `rgba(255,60,180,${Math.min(0.4, Math.abs(tint) / 100 * 0.3)})` : `rgba(60,255,140,${Math.min(0.4, Math.abs(tint) / 100 * 0.3)})`;
      ctx.fillRect(0, 0, W, H); ctx.restore();
    }
    const vig = Math.max(0, Math.min(1, Number(p.vignette) || 0));
    if (vig > 0.001) {
      ctx.save(); ctx.globalCompositeOperation = 'multiply';
      const g = ctx.createRadialGradient(W / 2, H / 2, Math.min(W, H) * 0.32, W / 2, H / 2, Math.hypot(W, H) * 0.56);
      g.addColorStop(0, 'rgba(255,255,255,1)'); g.addColorStop(0.72, `rgba(${Math.round(255 * (1 - vig * 0.35))},${Math.round(255 * (1 - vig * 0.35))},${Math.round(255 * (1 - vig * 0.35))},1)`); g.addColorStop(1, `rgba(${Math.round(255 * (1 - vig * 0.88))},${Math.round(255 * (1 - vig * 0.88))},${Math.round(255 * (1 - vig * 0.88))},1)`);
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, H); ctx.restore();
    }
    const sharp = Math.max(0, Math.min(2.5, Number(p.sharpen) || 0));
    if (sharp > 0.02) {
      try {
        const img = ctx.getImageData(0, 0, W, H), d = img.data, src = new Uint8ClampedArray(d);
        const amt = sharp * 0.9;
        for (let y = 1; y < H - 1; y++) {
          for (let x = 1; x < W - 1; x++) {
            const i = (y * W + x) * 4;
            for (let c = 0; c < 3; c++) {
              const avg = (src[i - W * 4 + c] + src[i + W * 4 + c] + src[i - 4 + c] + src[i + 4 + c]) * 0.25;
              d[i + c] = Math.max(0, Math.min(255, src[i + c] + (src[i + c] - avg) * amt));
            }
          }
        }
        ctx.putImageData(img, 0, 0);
      } catch (e) { console.warn('sharpen failed', e); }
    }
    // restore renderer
    r.setPixelRatio(prevPR); r.setSize(prevSize.x, prevSize.y, false);
    this.camera.aspect = prevAspect; this.camera.updateProjectionMatrix();
    this._lastW = 0; this._lastH = 0; this.resize(); this._histValid = false;
    const fmt = p.format === 'jpeg' ? 'jpg' : (p.format === 'webp' ? 'webp' : 'png');
    const mime = fmt === 'jpg' ? 'image/jpeg' : (fmt === 'webp' ? 'image/webp' : 'image/png');
    out.toBlob((blob) => {
      if (!blob) { toast('照片生成失败', 'err'); return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url; a.download = `nfs-garage-${(typeof S !== 'undefined' && S.carId) || 'car'}-${Date.now()}.${fmt}`;
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
      toast('照片已生成并开始下载', 'ok');
    }, mime, Math.max(0.4, Math.min(1, Number(p.quality) || 0.92)));
    return true;
  }
}

/* ==========================================================================
   Wheel math (kept in sync with server.build_plan)
   ========================================================================== */
function deriveOuter(rim, width, aspect) {
  return Math.round((rim + 2 * width * aspect / 100 / 25.4) * 100) / 100;
}

function stockGroundRef(m) {
  const w = m && m.wheels;
  if (!w) return 0;
  if (typeof w.groundRef === 'number') return w.groundRef;
  if (!w.centers) return 0;
  const dw = m.defaultConfig.wheels;
  const bottoms = [];
  for (const corner of ['FL', 'FR', 'RL', 'RR']) {
    const c = w.centers[corner];
    if (!c) continue;
    const d = (corner[0] === 'R' && dw.staggered) ? dw.rear : dw.front;
    bottoms.push(c[1] - (d.outer || 29) * 0.0254 * 0.5);
  }
  return bottoms.length ? Math.min(...bottoms) : 0;
}

// Rigid resting pose for the four tyre-bottom contact points on the ground plane y = 0.
// Finds the lower supporting plane through 3+ contacts (the car stands on its tyres) and returns
// the rotation that makes that plane horizontal plus the vertical drop. Mirrors server.solve_ground_pose.
function solveGroundPose(points) {
  const n = points.length;
  if (n < 3) {
    const minY = n ? Math.min(...points.map((p) => p[1])) : 0;
    return { quat: [0, 0, 0, 1], translation: [0, -minY, 0] };
  }
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const norm = (a) => { const l = Math.hypot(a[0], a[1], a[2]); return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : null; };
  const centroid = [0, 1, 2].map((i) => points.reduce((s, p) => s + p[i], 0) / n);
  let best = null;
  for (let i = 0; i < n; i++) for (let j = i + 1; j < n; j++) for (let k = j + 1; k < n; k++) {
    let nn = norm(cross(sub(points[j], points[i]), sub(points[k], points[i])));
    if (!nn) continue;
    let sgn = 1;
    if (nn[1] < 0) { nn = [-nn[0], -nn[1], -nn[2]]; sgn = -1; }
    if (nn[1] < 1e-9) continue;
    const d = dot(nn, points[i]);
    let ok = true, touching = 0, maxAbove = -1e9;
    for (let m = 0; m < n; m++) {
      const r = dot(nn, points[m]) - d;
      if (r < -1e-7) { ok = false; break; }
      if (r > maxAbove) maxAbove = r;
      if (Math.abs(r) <= 2e-4) touching++;
    }
    if (!ok || touching < 3) continue;
    // stability: centroid projected onto the plane should lie inside the contact triangle
    const h = dot(nn, centroid) - d;
    const proj = [centroid[0] - nn[0] * h, centroid[1] - nn[1] * h, centroid[2] - nn[2] * h];
    let inside = true;
    for (const [a, b] of [[i, j], [j, k], [k, i]]) {
      const en = norm(cross(nn, sub(points[b], points[a])));
      // flipping nn to point up reverses the triangle winding -> restore sign with sgn
      if (en && sgn * dot(sub(proj, points[a]), en) < -1e-6) { inside = false; break; }
    }
    const tilt = Math.acos(Math.max(-1, Math.min(1, nn[1])));
    const key = [inside ? 0 : 1, Math.round(maxAbove * 1e5) / 1e5, tilt];
    if (!best || key[0] < best.key[0] || (key[0] === best.key[0] && (key[1] < best.key[1] || (key[1] === best.key[1] && key[2] < best.key[2])))) best = { key, nn };
  }
  const nn = best ? best.nn : [0, 1, 0];
  const axis = cross(nn, [0, 1, 0]);
  const s = Math.hypot(axis[0], axis[1], axis[2]);
  const c = dot(nn, [0, 1, 0]);
  let q;
  if (s < 1e-9) q = new THREE.Quaternion();
  else {
    const ax = [axis[0] / s, axis[1] / s, axis[2] / s];
    const ang = Math.atan2(s, c);
    q = new THREE.Quaternion(ax[0] * Math.sin(ang / 2), ax[1] * Math.sin(ang / 2), ax[2] * Math.sin(ang / 2), Math.cos(ang / 2));
  }
  let minY = Infinity;
  for (const p of points) { const y = new THREE.Vector3(p[0], p[1], p[2]).applyQuaternion(q).y; if (y < minY) minY = y; }
  return { quat: [q.x, q.y, q.z, q.w], translation: [0, -minY, 0] };
}

function computeWheelPlan(m, cfg) {
  const w = m.wheels;
  const manual = normWheelManual(cfg.wheels.manual, ((m.defaultConfig && m.defaultConfig.wheels) || {}).manual);
  const manualOn = !!manual.enabled;
  if (!w || (!((w.available && w.centers) || manualOn))) return null;
  const hub = w.hubs.find((o) => o.id === cfg.wheels.hub);
  const tyre = w.tyres.find((o) => o.id === cfg.wheels.tyre);
  const brake = w.brakes.find((o) => o.id === cfg.wheels.brake);
  const disk = w.disk;
  const discScaleMul = (Number.isFinite(Number(cfg.wheels.brakeDiscScale)) ? Number(cfg.wheels.brakeDiscScale) : (Number(cfg.wheels.brakeScale) || 1));
  const caliperScaleMul = (Number.isFinite(Number(cfg.wheels.brakeCaliperScale)) ? Number(cfg.wheels.brakeCaliperScale) : (Number(cfg.wheels.brakeScale) || 1));
  if (!hub || !tyre) return null;
  const centers = manualOn ? manualWheelCenters(manual) : w.centers;
  const corners = {};
  const rideF = (Number(cfg.wheels.rideHeightFront) || 0) / 1000;   // + raises the body relative to the wheels
  const rideR = (Number(cfg.wheels.rideHeightRear) || 0) / 1000;
  const groundPlace = cfg.wheels.groundPlace !== false;
  const kitTrack = manualOn ? { front: 0, rear: 0 } : kitTrackOffsets(cfg);
  const hubOff = { front: (Number(cfg.wheels.hubOffsetFront) || 0) / 1000, rear: (Number(cfg.wheels.hubOffsetRear) || 0) / 1000 };
  const brakeOff = { front: (Number(cfg.wheels.brakeOffsetFront) || 0) / 1000, rear: (Number(cfg.wheels.brakeOffsetRear) || 0) / 1000 };
  const dwDef = (m.defaultConfig && m.defaultConfig.wheels) || {};
  const stockR = (axle) => {
    const d = (axle === 'rear' && dwDef.staggered ? dwDef.rear : dwDef.front) || {};
    return Math.max(0.08, Number(d.outer) || 29) * 0.0254 * 0.5;
  };
  // Per-axle tyre contact line: both sides of an axle share one height (the lower of the two
  // rest hub heights so no tyre sinks) -> front/rear differences pitch the car, while left/right
  // skeleton rest jitter never introduces an artificial roll.  Mirrors server.build_plan().
  const axleInfo = { front: { minBottom: Infinity, sumX: 0, n: 0, zs: [] }, rear: { minBottom: Infinity, sumX: 0, n: 0, zs: [] } };
  for (const corner of ['FL', 'FR', 'RL', 'RR']) {
    const axle = corner[0] === 'F' ? 'front' : 'rear';
    const dims = cfg.wheels[axle];
    const c = centers[corner];
    const hm = (hub.metrics && (hub.metrics[axle] || hub.metrics.front)) || { diameter: 0.483, width: 0.33, outerRadius: 0.2415 };
    const tm = (tyre.metrics && (tyre.metrics[axle] || tyre.metrics.front)) || { diameter: 0.744, width: 0.338, innerRadius: 0.2415, outerRadius: 0.372 };
    const hOuter = Math.max(0.08, hm.outerRadius || (hm.diameter || 0.483) * 0.5);
    const tOuter = Math.max(0.08, tm.outerRadius || (tm.diameter || 0.744) * 0.5);
    let tInner = tm.innerRadius || 0.2415;
    if (tInner >= tOuter - 0.01) tInner = tOuter * 0.65;
    const tw = Math.max(0.08, tm.width || 0.338);
    const outerIn = dims.outer || deriveOuter(dims.rim, dims.width, dims.aspect);
    const rimR = dims.rim * 0.0254 * 0.5;
    const outerR = outerIn * 0.0254 * 0.5;
    const widthM = dims.width / 1000;
    const hubRad = rimR / hOuter;
    const wScale = widthM / tw;
    const bsDisc = hubRad * discScaleMul;
    const bsCaliper = hubRad * caliperScaleMul;
    const rideM = axle === 'front' ? rideF : rideR;
    // Stock hub bone position + suspension (vertical) + body-kit track + user hub offset.
    // Lateral + = outward; hub+tyre and brake+disk use independent lateral offsets.
    const sideSign = c[2] >= 0 ? 1 : -1;
    const koff = kitTrack[axle] || 0;
    const hubZ = c[2] + sideSign * (koff + hubOff[axle]);
    const brakeZ = c[2] + sideSign * (koff + brakeOff[axle]);
    const center = [c[0], c[1] - rideM, hubZ];
    const brakeCenter = [c[0], c[1] - rideM, brakeZ];
    // Tyre-bottom contact point for the resting pose: auto ground on -> actual tyre size;
    // off -> stock tyre size (scaled tyres then dip below / float above the ground).
    const rPose = groundPlace ? outerR : stockR(axle);
    const ai = axleInfo[axle];
    const bottom = c[1] - rideM - rPose;
    if (bottom < ai.minBottom) ai.minBottom = bottom;
    ai.sumX += c[0]; ai.n += 1; ai.zs.push(hubZ);
    corners[corner] = {
      center, brakeCenter, trackOffset: koff, hubOffset: hubOff[axle], brakeOffset: brakeOff[axle],
      hub: { path: hub.paths[corner], scale: [hubRad, hubRad, wScale] },
      tyre: {
        path: tyre.paths[corner],
        remap: { innerNatural: tInner, outerNatural: tOuter, innerTarget: rimR, outerTarget: outerR, widthScale: wScale },
      },
      disk: { path: disk ? (corner[1] === 'L' ? disk.L : disk.R) : null, scale: [bsDisc, bsDisc, 1.0] },
      brake: { path: brake ? brake.paths[corner] : null, scale: [bsCaliper, bsCaliper, bsCaliper] },
    };
  }
  const contacts = [];
  for (const axle of ['front', 'rear']) {
    const ai = axleInfo[axle];
    if (!ai.n) continue;
    const xa = ai.sumX / ai.n;
    for (const z of ai.zs) contacts.push([xa, ai.minBottom, z]);
  }
  const pose = solveGroundPose(contacts);
  return { corners, rideHeightFront: Number(cfg.wheels.rideHeightFront) || 0, rideHeightRear: Number(cfg.wheels.rideHeightRear) || 0,
    groundPlace, pose, kitTrack, manual: manualOn };
}

function dimsFromMetrics(hub, tyre, axle = 'front') {
  const hm = (hub && hub.metrics && (hub.metrics[axle] || hub.metrics.front)) || { diameter: 0.483, outerRadius: 0.2413 };
  const tm = (tyre && tyre.metrics && (tyre.metrics[axle] || tyre.metrics.front)) || { diameter: 0.744, width: 0.338, outerRadius: 0.372 };
  const hOuter = hm.outerRadius || (hm.diameter || 0.483) * 0.5;
  const tOuter = tm.outerRadius || (tm.diameter || 0.744) * 0.5;
  const tw = tm.width || 0.338;
  const rim = Math.round((2 * hOuter / 0.0254) * 100) / 100;
  const width = Math.round(tw * 1000);
  const aspect = Math.round(Math.max(15, Math.min(80, ((tOuter - hOuter) / tw) * 100)) * 100) / 100;
  return { rim, width, aspect, outer: deriveOuter(rim, width, aspect) };
}

function setDimsFromParts(cfg) {
  const w = S.manifest.wheels;
  const hub = w.hubs.find((o) => o.id === cfg.wheels.hub);
  const tyre = w.tyres.find((o) => o.id === cfg.wheels.tyre);
  const f = dimsFromMetrics(hub, tyre, 'front');
  const r = dimsFromMetrics(hub, tyre, 'rear');
  const diff = Math.abs(f.rim - r.rim) > 0.06 || Math.abs(f.width - r.width) > 0.6 || Math.abs(f.aspect - r.aspect) > 0.06;
  cfg.wheels.front = f;
  cfg.wheels.rear = diff ? r : clone(f);
  cfg.wheels.staggered = diff;
  cfg.wheels.brakeScale = 1.0;
  cfg.wheels.brakeDiscScale = 1.0;
  cfg.wheels.brakeCaliperScale = 1.0;
  cfg.wheels.rideHeightFront = 0;
  cfg.wheels.rideHeightRear = 0;
  for (const k of OFFSET_KEYS) cfg.wheels[k] = 0;
}

function ensureDims(d) {
  // migrate old presets {rim, outer, width} -> {rim, width, aspect, outer}
  if (!d) return { rim: 19, width: 245, aspect: 40 };
  let aspect = d.aspect;
  if (aspect == null) aspect = ((d.outer - d.rim) * 25.4 * 0.5) / Math.max(1, d.width) * 100;
  aspect = Math.round(Math.max(15, Math.min(75, aspect)) * 100) / 100;
  return { rim: Number(d.rim), width: Math.round(Number(d.width)), aspect, outer: deriveOuter(Number(d.rim), Math.round(Number(d.width)), aspect) };
}

function fmtAspect(a) {
  const r = Math.round(a * 100) / 100;
  return String(r);
}

function tireSpec(d) {
  return `${d.width}/${fmtAspect(d.aspect)} R${fmtNum(d.rim)}`;
}

function fmtNum(v) {
  const r = Math.round(v * 100) / 100;
  return Math.abs(r - Math.round(r)) < 0.005 ? String(Math.round(r)) : String(r);
}

/* ==========================================================================
   Build metadata / summary
   ========================================================================== */
function getHub(cfg = S.cfg) { return S.manifest.wheels.hubs.find((o) => o.id === cfg.wheels.hub); }
function getTyre(cfg = S.cfg) { return S.manifest.wheels.tyres.find((o) => o.id === cfg.wheels.tyre); }

function slotOptionOf(slotId, optId) {
  const m = S.manifest;
  if (!m || !optId) return null;
  const s = (m.slots || []).find((x) => x.id === slotId);
  return s ? (s.options.find((o) => o.id === optId) || null) : null;
}

/* ---------- redundant / manual mount helpers ---------- */
const ADJ_KEYS = ['dx', 'dy', 'dz', 'rx', 'ry', 'rz', 'scale'];
const WHEEL_MANUAL_KEYS = ['frontX', 'frontY', 'frontZ', 'rearX', 'rearY', 'rearZ'];
const WHEEL_MANUAL_BOUNDS = {
  frontX: [-3000, 3000], frontY: [-200, 1500], frontZ: [50, 1500],
  rearX: [-3000, 3000], rearY: [-200, 1500], rearZ: [50, 1500],
};

function normMountAdj(src, limitPos = 1500) {
  const s = (src && typeof src === 'object') ? src : {};
  const num = (v, fb) => (Number.isFinite(Number(v)) ? Number(v) : fb);
  const o = {};
  for (const k of ['dx', 'dy', 'dz']) o[k] = Math.max(-limitPos, Math.min(limitPos, num(s[k], 0)));
  for (const k of ['rx', 'ry', 'rz']) o[k] = Math.max(-180, Math.min(180, num(s[k], 0)));
  o.scale = Math.max(0.4, Math.min(3.0, num(s.scale, 1)));
  return o;
}

function normLightAdj(src, limitPos = 1500) {
  const s = (src && typeof src === 'object') ? src : {};
  const o = normMountAdj(s, limitPos);
  const sp = Number.isFinite(Number(s.spread)) ? Number(s.spread) : 0;
  o.spread = Math.max(-1000, Math.min(1000, sp));
  return o;
}

function spreadLightItems(items, spread) {
  const sp = Math.max(-1000, Math.min(1000, Number(spread) || 0));
  if (!items || items.length < 2 || Math.abs(sp) < 0.01) return items;
  let zmin = Infinity, zmax = -Infinity;
  for (const e of items) {
    if (!e || !e.matrix) continue;
    const z = Number(e.matrix[14]);
    if (z < zmin) zmin = z;
    if (z > zmax) zmax = z;
  }
  if (!(zmax > zmin)) return items;
  const cz = (zmin + zmax) * 0.5;
  const half = sp * 0.0005; // each lamp moves half of the total spacing change
  return items.map((e) => {
    if (!e || !e.matrix) return e;
    const d = Number(e.matrix[14]) - cz;
    if (Math.abs(d) < 1e-6) return e;
    const m = new THREE.Matrix4().fromArray(e.matrix);
    m.elements[14] += (d > 0 ? half : -half);
    return { name: e.name, matrix: m.toArray() };
  });
}

function normWheelManual(src, fb) {
  const s = (src && typeof src === 'object') ? src : {};
  const d = (fb && typeof fb === 'object') ? fb
    : (((S.manifest && S.manifest.defaultConfig && S.manifest.defaultConfig.wheels) || {}).manual || {});
  const out = { enabled: typeof s.enabled === 'boolean' ? s.enabled : !!d.enabled };
  for (const k of WHEEL_MANUAL_KEYS) {
    const [lo, hi] = WHEEL_MANUAL_BOUNDS[k];
    const v = Number(s[k]), dv = Number(d[k]);
    out[k] = Math.round(Math.max(lo, Math.min(hi, Number.isFinite(v) ? v : (Number.isFinite(dv) ? dv : 0))));
  }
  return out;
}

function ensurePlatesCfg() {
  const def = clone((S.manifest && S.manifest.defaultConfig && S.manifest.defaultConfig.plates)
    || { model: null, texture: null, front: false, rear: false, redundant: false });
  if (!S.cfg.plates || typeof S.cfg.plates !== 'object') S.cfg.plates = def;
  const p = S.cfg.plates;
  if (typeof p.redundant !== 'boolean') p.redundant = !!def.redundant;
  p.frontAdj = normMountAdj(p.frontAdj && typeof p.frontAdj === 'object' ? p.frontAdj : def.frontAdj, 500);
  p.rearAdj = normMountAdj(p.rearAdj && typeof p.rearAdj === 'object' ? p.rearAdj : def.rearAdj, 500);
  return p;
}

function ensureSpoilerAdj() {
  const def = (S.manifest && S.manifest.defaultConfig && S.manifest.defaultConfig.spoilerAdj) || {};
  const raw = (S.cfg.spoilerAdj && typeof S.cfg.spoilerAdj === 'object') ? S.cfg.spoilerAdj : {};
  const out = normMountAdj(raw.dx !== undefined ? raw : def, 1500);
  out.enabled = typeof raw.enabled === 'boolean' ? raw.enabled : !!def.enabled;
  S.cfg.spoilerAdj = out;
  return out;
}

function ensureWheelManual() {
  if (!S.cfg.wheels) return null;
  const def = (S.manifest.defaultConfig.wheels || {}).manual || {};
  S.cfg.wheels.manual = normWheelManual(S.cfg.wheels.manual, def);
  return S.cfg.wheels.manual;
}

function manualWheelCenters(manual) {
  const m = normWheelManual(manual);
  const fx = m.frontX / 1000, fy = m.frontY / 1000, fz = Math.abs(m.frontZ) / 1000;
  const rx = m.rearX / 1000, ry = m.rearY / 1000, rz = Math.abs(m.rearZ) / 1000;
  return { FL: [fx, fy, -fz], FR: [fx, fy, fz], RL: [rx, ry, -rz], RR: [rx, ry, rz] };
}

function mountEntry(opt, key) {
  const e = ((opt && opt.sockets) || {})[key];
  if (!e || !e.matrix) return { matrix: null, source: 'missing' };
  return { matrix: e.matrix, source: e.source || 'socket' };
}

function frontPlateEntry(front) {
  const e = front && front.frontPlate;
  if (!e || !e.matrix) return { matrix: null, source: 'missing' };
  return { matrix: e.matrix, source: e.source || 'geometry' };
}

// World-space TRS adjustment matching scanner.adjust_mount_matrix() exactly:
// offsets mm, Euler XYZ degrees, uniform scale around the mount origin.
function adjustMountMatrix(baseArr, adj, limitPos = 1500) {
  const a = normMountAdj(adj, limitPos);
  const m = new THREE.Matrix4().fromArray(baseArr);
  const p = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
  m.decompose(p, q, s);
  const dq = new THREE.Quaternion().setFromEuler(new THREE.Euler(
    THREE.MathUtils.degToRad(a.rx), THREE.MathUtils.degToRad(a.ry), THREE.MathUtils.degToRad(a.rz), 'XYZ'));
  q.premultiply(dq);
  p.x += a.dx / 1000; p.y += a.dy / 1000; p.z += a.dz / 1000;
  s.multiplyScalar(a.scale);
  return new THREE.Matrix4().compose(p, q, s).toArray();
}

function spoilerMountInfo(cfg = S.cfg) {
  const rear = slotOptionOf('rear_kit', cfg.parts.rear_kit);
  const ent = mountEntry(rear, 'Spoiler');
  const raw = (cfg.spoilerAdj && typeof cfg.spoilerAdj === 'object') ? cfg.spoilerAdj : {};
  const adj = normMountAdj(raw.dx !== undefined ? raw : {}, 1500);
  const enabled = !!raw.enabled;
  const missing = ent.source === 'missing' || !ent.matrix;
  const installable = !!ent.matrix && (!missing || enabled);
  const matrixArr = installable ? (enabled ? adjustMountMatrix(ent.matrix, adj, 1500) : ent.matrix.slice()) : null;
  return { base: ent.matrix, source: ent.source, missing, enabled, installable, matrix: matrixArr, adj };
}

function plateMountsInfo(cfg = S.cfg) {
  const pl = cfg.plates || {};
  const rear = slotOptionOf('rear_kit', cfg.parts.rear_kit);
  const front = slotOptionOf('front_kit', cfg.parts.front_kit);
  const re = mountEntry(rear, 'License');
  const fe = frontPlateEntry(front);
  const red = !!pl.redundant;
  const mk = (ent, adj) => {
    const missing = ent.source === 'missing' || !ent.matrix;
    const ready = !!ent.matrix && (!missing || red);
    return { base: ent.matrix, source: ent.source, missing, ready,
             matrix: ready ? (red ? adjustMountMatrix(ent.matrix, adj || {}, 500) : ent.matrix.slice()) : null };
  };
  return { redundant: red, front: mk(fe, pl.frontAdj || {}), rear: mk(re, pl.rearAdj || {}) };
}

function accessoryState(cfg = S.cfg) {
  const m = S.manifest;
  const rear = slotOptionOf('rear_kit', cfg.parts.rear_kit);
  const front = slotOptionOf('front_kit', cfg.parts.front_kit);
  const sp = slotOptionOf('spoiler', cfg.parts.spoiler);
  const spoiler = spoilerMountInfo(cfg);
  const plates = plateMountsInfo(cfg);
  return {
    spoilerMount: !!spoiler.base,
    spoilerMissing: spoiler.missing,
    spoilerSource: spoiler.source,
    spoilerFixed: spoiler.source === 'fixed',
    spoilerEnabled: spoiler.enabled,
    spoilerInstallable: spoiler.installable,
    spoilerMatrix: spoiler.matrix,
    spoilerNeedsMount: !!(sp && sp.mount && !sp.embedded),
    rearPlateMount: !!plates.rear.base,
    rearPlateSource: plates.rear.source,
    rearPlateReady: plates.rear.ready,
    rearPlateMissing: plates.rear.source === 'missing' || !plates.rear.base,
    frontPlateMount: !!plates.front.base,
    frontPlateSource: plates.front.source,
    frontPlateReady: plates.front.ready,
    frontPlateMissing: plates.front.source === 'missing' || !plates.front.base,
    plateRedundant: plates.redundant,
    mounts: plates,
    plates: m.plates || [],
  };
}

function plateTextures() { return (S.manifest && S.manifest.plateTextures) || []; }
function plateTextureById(id) { return id ? (plateTextures().find((t) => t.id === id) || null) : null; }

function platesSummary(cfg = S.cfg, acc = accessoryState(cfg)) {
  const pc = cfg.plates || {};
  const def = acc.plates.find((p) => p.id === pc.model) || null;
  const tex = plateTextureById(pc.texture);
  const defTex = def ? plateTextureById(def.defaultTexture) : null;
  const front = !!(pc.front && acc.frontPlateReady), rear = !!(pc.rear && acc.rearPlateReady);
  return { def, tex, defTex, front, rear, active: !!(def && (front || rear)) };
}

function summarize(cfg = S.cfg) {
  const m = S.manifest, d = m.defaultConfig;
  const parts = [], changes = [];
  const acc = accessoryState(cfg);
  let partsSame = true;
  for (const slot of m.slots) {
    const oid = cfg.parts[slot.id];
    let defId = d.parts[slot.id];
    const curOpt = slot.options.find((o) => o.id === oid);
    if (slot.id === 'common_spoiler' && !acc.spoilerInstallable) {
      // missing wing mount with redundancy disabled -> universal spoiler is not installed
      if (oid !== defId) partsSame = false;
      if (oid && oid !== '__none__') { parts.push(`${curOpt ? curOpt.label : '通用尾翼'}（未安装：缺安装位）`); changes.push(slot.id); }
      continue;
    }
    if (slot.id === 'spoiler' && curOpt && curOpt.mount && !acc.spoilerInstallable) {
      // origin-authored wing needs the rear kit's Spoiler socket / redundant spoiler mount
      if (oid !== defId) partsSame = false;
      if (oid && oid !== '__none__') { parts.push(`${curOpt.label}（未安装：缺安装位）`); changes.push(slot.id); }
      continue;
    }
    if (oid !== defId) partsSame = false;
    if (oid === '__none__') {
      if (defId !== '__none__') { parts.push(`${slot.label}:拆除`); changes.push(slot.id); }
      continue;
    }
    const opt = curOpt;
    if (!opt) continue;
    if (!opt.stock) { parts.push(opt.label); changes.push(slot.id); }
  }
  const wh = cfg.wheels, dw = d.wheels;
  const hub = getHub(cfg), tyre = getTyre(cfg);
  const rideF = Math.round(Number(wh.rideHeightFront) || 0);
  const rideR = Math.round(Number(wh.rideHeightRear) || 0);
  const rideChanged = rideF !== 0 || rideR !== 0;
  const groundChanged = (wh.groundPlace !== false) !== (dw.groundPlace !== false);
  const hof = Math.round(Number(wh.hubOffsetFront) || 0), hor = Math.round(Number(wh.hubOffsetRear) || 0);
  const bof = Math.round(Number(wh.brakeOffsetFront) || 0), bor = Math.round(Number(wh.brakeOffsetRear) || 0);
  const offsetsChanged = !!(hof || hor || bof || bor);
  if (hub && tyre) {
    if (wh.hub !== dw.hub) { parts.push(hub.label); changes.push('hub'); }
    if (wh.tyre !== dw.tyre) { parts.push(tyre.label); changes.push('tyre'); }
    if (wh.brake !== dw.brake) changes.push('brake');
    const key = (x) => `${x.rim}|${x.width}|${x.aspect}`;
    const dimChanged = key(wh.front) !== key(dw.front) || (wh.staggered && key(wh.rear) !== key(dw.rear)) || !!wh.staggered !== !!dw.staggered
      || Math.abs((wh.brakeDiscScale == null ? (wh.brakeScale || 1) : wh.brakeDiscScale) - 1) > 1e-6
      || Math.abs((wh.brakeCaliperScale == null ? (wh.brakeScale || 1) : wh.brakeCaliperScale) - 1) > 1e-6;
    if (dimChanged) {
      const f = wh.front, r = wh.rear;
      let txt = `前 ${tireSpec(f)} · 外径 ${f.outer.toFixed(2)}″`;
      if (wh.staggered) txt += ` / 后 ${tireSpec(r)} · 外径 ${r.outer.toFixed(2)}″`;
      parts.push(txt); changes.push('dims');
    }
  }
  if (rideChanged) { parts.push(`避震 前 ${rideF > 0 ? '+' : ''}${rideF} / 后 ${rideR > 0 ? '+' : ''}${rideR} mm`); changes.push('rideHeight'); }
  if (groundChanged) { parts.push(wh.groundPlace === false ? '不自动贴地' : '自动贴地'); changes.push('groundPlace'); }
  if (offsetsChanged) {
    parts.push(`横向偏移 轮毂 前${fmtSigned(hof)}/后${fmtSigned(hor)} · 刹车 前${fmtSigned(bof)}/后${fmtSigned(bor)} mm`);
    changes.push('offsets');
  }
  const wmNow = normWheelManual(wh.manual, dw.manual);
  const wmDef = normWheelManual(dw.manual, dw.manual);
  const wmChanged = JSON.stringify(wmNow) !== JSON.stringify(wmDef);
  if (wmChanged) {
    parts.push(wmNow.enabled
      ? `轮组冗余手动轮位 前 X${fmtSigned(wmNow.frontX)}/Y${wmNow.frontY}/±Z${wmNow.frontZ} · 后 X${fmtSigned(wmNow.rearX)}/Y${wmNow.rearY}/±Z${wmNow.rearZ} mm`
      : '轮组冗余模式关闭');
    changes.push('wheelManual');
  }
  const saRaw = (cfg.spoilerAdj && typeof cfg.spoilerAdj === 'object') ? cfg.spoilerAdj : {};
  const saDefRaw = (d.spoilerAdj && typeof d.spoilerAdj === 'object') ? d.spoilerAdj : {};
  const saNow = Object.assign({ enabled: typeof saRaw.enabled === 'boolean' ? saRaw.enabled : !!saDefRaw.enabled },
    normMountAdj(saRaw.dx !== undefined ? saRaw : saDefRaw, 1500));
  const saDef = Object.assign({ enabled: !!saDefRaw.enabled }, normMountAdj(saDefRaw, 1500));
  const saChanged = JSON.stringify(saNow) !== JSON.stringify(saDef);
  if (saChanged) {
    parts.push(saNow.enabled ? '尾翼冗余安装位（手动调整）' : '尾翼冗余安装位（关闭）');
    changes.push('spoilerAdj');
  }
  if ((cfg.paint || '').toLowerCase() !== (d.paint || '').toLowerCase()) { parts.push('自定义车漆'); changes.push('paint'); }
  const gcNow = normGlassColors(cfg), gcDef = normGlassColors(d);
  const glassChanged = GLASS_KEYS.filter((k) => { const a = gcNow[k]; return a && a !== gcDef[k]; });
  if (glassChanged.length) {
    parts.push(`玻璃颜色 ${glassChanged.map((k) => `${GLASS_LABELS[k]} ${gcNow[k].toUpperCase()}`).join(' / ')}`);
    changes.push('glass');
  }
  const ps = platesSummary(cfg, acc);
  if (ps.active) {
    const pos = [ps.front ? '前' : '', ps.rear ? '后' : ''].filter(Boolean).join('/');
    parts.push(`车牌 ${ps.def.label}${ps.tex ? ' · ' + ps.tex.label : ''}（${pos}）`); changes.push('plates');
  }
  const plRaw = cfg.plates || {}, plDef = d.plates || {};
  const pAdjNow = { redundant: !!plRaw.redundant, front: normMountAdj(plRaw.frontAdj || plDef.frontAdj, 500), rear: normMountAdj(plRaw.rearAdj || plDef.rearAdj, 500) };
  const pAdjDef = { redundant: !!plDef.redundant, front: normMountAdj(plDef.frontAdj, 500), rear: normMountAdj(plDef.rearAdj, 500) };
  const plateAdjChanged = ps.active && JSON.stringify(pAdjNow) !== JSON.stringify(pAdjDef);
  if (plateAdjChanged) { parts.push(`车牌冗余调整${pAdjNow.redundant ? '（手动）' : '（关闭）'}`); changes.push('plateAdj'); }
  const platesSame = !ps.active;   // default is "no plates installed"
  const paintsNow = cfg.paints || {}, paintsDef = d.paints || {};
  const paintsChanged = JSON.stringify(paintsNow) !== JSON.stringify(paintsDef);
  if (paintsChanged) {
    const zs = Object.keys(paintsNow).filter((zn) => JSON.stringify(paintsNow[zn]) !== JSON.stringify(paintsDef[zn]));
    const seg = zs.slice(0, 2).map((zn) => {
      const z = paintsNow[zn], z0 = paintsDef[zn] || {};
      if (z.color !== z0.color) return `${zn.replace(/^MAT_/, '').slice(0, 16)} ${String(z.color).toUpperCase()}`;
      if (z.type !== z0.type) return `${PAINT_TYPE_LABELS[z.type] || z.type}`;
      if (z.color2 !== z0.color2) return `副色 ${String(z.color2).toUpperCase()}`;
      return `${zn.replace(/^MAT_/, '').slice(0, 14)} 调整`;
    });
    parts.push('车漆 ' + seg.join(' / ')); changes.push('paints');
  }
  const lightsNow = cfg.lights || {}, lightsDef = d.lights || {};
  const lightsChanged = JSON.stringify(lightsNow) !== JSON.stringify(lightsDef);
  if (lightsChanged) {
    const seg = [];
    for (const k of ['head', 'tail']) {
      const a = lightsNow[k] || {}, b = lightsDef[k] || {};
      if (a.color !== b.color) seg.push(`${k === 'head' ? '头灯' : '尾灯'}色 ${String(a.color).toUpperCase()}`);
      if (!!a.redundant !== !!b.redundant) seg.push(`${k === 'head' ? '头灯' : '尾灯'}冗余${a.redundant ? '开' : '关'}`);
      else if (JSON.stringify(normMountAdj(a, 1500)) !== JSON.stringify(normMountAdj(b, 1500))) seg.push(`${k === 'head' ? '头灯' : '尾灯'}手动调整`);
    }
    if ((lightsNow.reverse || {}).color !== (lightsDef.reverse || {}).color) seg.push('倒车灯色');
    if ((lightsNow.interior || {}).color !== (lightsDef.interior || {}).color) seg.push('内饰灯色');
    if (!!(lightsNow.interior || {}).invert !== !!(lightsDef.interior || {}).invert) seg.push('内饰灯遮罩反色');
    parts.push('车灯 ' + seg.slice(0, 3).join(' / ')); changes.push('lights');
  }
  const ugNow = cfg.underglow || {}, ugDef = d.underglow || {};
  const ugChanged = JSON.stringify(ugNow) !== JSON.stringify(ugDef);
  if (ugChanged) {
    parts.push(ugNow.installed ? `底盘灯 ${String(ugNow.color || '').toUpperCase()}${ugNow.redundant ? '（冗余）' : ''}` : '底盘灯（未安装）');
    changes.push('underglow');
  }
  const exNow = cfg.exhaust || {}, exDef = d.exhaust || {};
  const exChanged = JSON.stringify(exNow) !== JSON.stringify(exDef);
  if (exChanged) {
    parts.push(exNow.installed ? `排气 ${String(exNow.color || '').toUpperCase()}${exNow.redundant ? '（冗余）' : ''}` : '排气（电动车模式）');
    changes.push('exhaust');
  }
  const steerAngle = Math.round((Number((cfg.steer || {}).angle) || 0) * 10) / 10;
  const steerChanged = Math.abs(steerAngle) > 0.05;
  if (steerChanged) { parts.push(`前轮转向 ${steerAngle > 0 ? '+' : ''}${steerAngle}°`); changes.push('steer'); }
  const alphaNow = cfg.alphaTile || {}, alphaDef = d.alphaTile || {};
  const alphaChanged = JSON.stringify(alphaNow) !== JSON.stringify(alphaDef);
  if (alphaChanged) { parts.push('Alpha 预平铺调整'); changes.push('alphaTile'); }
  const dimsSame = ['front', 'rear'].every((ax) => {
    const a = wh[ax], b = (wh.staggered ? dw[ax] : dw.front);
    return Math.abs(a.rim - b.rim) < 0.011 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.aspect - b.aspect) < 0.011;
  });
  const isStock = partsSame
    && (cfg.paint || '').toLowerCase() === (d.paint || '').toLowerCase()
    && wh.hub === dw.hub && wh.tyre === dw.tyre && wh.brake === dw.brake
    && !!wh.staggered === !!dw.staggered && dimsSame
    && Math.abs((wh.brakeDiscScale == null ? (wh.brakeScale || 1) : wh.brakeDiscScale) - 1) < 1e-6
    && Math.abs((wh.brakeCaliperScale == null ? (wh.brakeScale || 1) : wh.brakeCaliperScale) - 1) < 1e-6 && platesSame
    && !rideChanged && !groundChanged && !offsetsChanged && !glassChanged.length
    && !wmChanged && !saChanged && !plateAdjChanged
    && !paintsChanged && !lightsChanged && !ugChanged && !exChanged && !steerChanged && !alphaChanged;
  return { parts, changes, isStock, text: parts.join('；') || '原厂状态' };
}

function activeKit() {
  const m = S.manifest;
  for (const kit of m.kits) {
    const cand = clone(m.defaultConfig.parts);
    for (const [slot, oid] of Object.entries(kit.parts)) cand[slot] = oid;
    const partsOk = m.slots.every((s) => (S.cfg.parts[s.id] || null) === (cand[s.id] || null));
    let wheelsOk = true;
    if (kit.wheels && kit.wheels.hub) wheelsOk = wheelsOk && S.cfg.wheels.hub === kit.wheels.hub;
    if (kit.wheels && kit.wheels.tyre) wheelsOk = wheelsOk && S.cfg.wheels.tyre === kit.wheels.tyre;
    if (kit.wheels && kit.wheels.brake) wheelsOk = wheelsOk && S.cfg.wheels.brake === kit.wheels.brake;
    if (partsOk && wheelsOk) return kit.id;
  }
  return null;
}

/* ==========================================================================
   UI rendering
   ========================================================================== */
function renderCarList() {
  const el = $('#carList');
  $('#carCount').textContent = S.cars.length;
  el.innerHTML = S.cars.map((c) => {
    const st = c.stats || {};
    const tags = [];
    if (st.tuningOptions > 0) tags.push(`<span class="meta-tag hot">${st.tuningOptions} 项改装</span>`);
    if (st.kits > 0) tags.push(`<span class="meta-tag">套件包 ${st.kits}</span>`);
    if (c.flags && c.flags.wheels) tags.push(`<span class="meta-tag ok">轮组</span>`); else tags.push(`<span class="meta-tag warn">缺轮位</span>`);
    if (st.carAnimations > 0) tags.push(`<span class="meta-tag">${st.carAnimations} 动画</span>`);
    const cover = c.preview
      ? `<img src="${esc(c.preview)}" alt="" loading="lazy" onerror="this.style.display='none';this.parentElement.querySelector('.cover-letter').style.display='grid'" /><span class="cover-letter" style="display:none">${esc((c.name || '?').slice(0, 1).toUpperCase())}</span>`
      : `<span class="cover-letter">${esc((c.name || '?').slice(0, 1).toUpperCase())}</span>`;
    return `<button class="car-item ${c.id === S.carId ? 'active' : ''}" data-car="${esc(c.id)}" title="${esc(c.name)}">
      <span class="car-cover">${cover}</span>
      <span class="car-info"><span class="car-name">${esc(c.name)}</span><span class="car-meta">${tags.join('')}</span></span>
    </button>`;
  }).join('');
  $('#carList').querySelector(`[data-car="${CSS.escape(S.carId || '')}"]`)?.scrollIntoView({ block: 'nearest' });
}

function setLoading(on, text) {
  const el = $('#stageLoading');
  if (text) $('#stageLoadingText').textContent = text;
  el.classList.toggle('hidden', !on);
}

function updateTopbar() {
  const m = S.manifest, c = S.cars.find((x) => x.id === S.carId);
  if (!m) return;
  $('#topCarName').textContent = m.car.name;
  $('#topCarFolder').textContent = m.car.folder;
  document.title = `${m.car.name} · NFS GARAGE`;
}

function updateMeta(stats) {
  const m = S.manifest, c = S.cfg;
  if (!m) return;
  const sum = summarize();
  $('#stageBuildTag').textContent = sum.isStock ? '原厂状态' : `已改装 · ${sum.changes.length} 项变更`;
  $('#badgePaint').style.background = c.paint;
  $('#badgeText').textContent = `车漆 ${c.paint.toUpperCase()}`;
  const wh = c.wheels;
  let wheelText = '不可用';
  if (m.wheels.available || normWheelManual(wh.manual, m.defaultConfig.wheels.manual).enabled) {
    wheelText = `前 ${tireSpec(wh.front)}`;
    if (wh.staggered) wheelText += ` · 后 ${tireSpec(wh.rear)}`;
  }
  $('#statWheels').textContent = wheelText;
  $('#statAnims').textContent = `${m.stats.carAnimations} 个车辆动画`;
  if (stats) {
    $('#statTris').textContent = fmtInt(stats.tris);
    $('#statParts').textContent = `${stats.parts} 个文件 / ${stats.meshes} 网格`;
  }
  // build strip
  const chips = [`<span class="strip-label">当前配装 / BUILD</span>`];
  const acc = accessoryState();
  for (const slot of m.slots) {
    const oid = c.parts[slot.id];
    const defId = m.defaultConfig.parts[slot.id];
    if (slot.id === 'common_spoiler' && !acc.spoilerMount) continue;
    const opt = slot.options.find((o) => o.id === oid);
    if (slot.id === 'spoiler' && opt && opt.mount && !acc.spoilerMount) continue;
    if (oid === '__none__') {
      if (defId !== '__none__') chips.push(`<span class="strip-chip"><b>${esc(slot.label)}</b> 拆除</span>`);
      continue;
    }
    if (opt && !opt.stock) chips.push(`<span class="strip-chip"><b>${esc(slot.label)}</b> ${esc(opt.label.replace(slot.label, '').trim() || opt.code)}<span class="tag">改装</span></span>`);
  }
  const ps = platesSummary(c, acc);
  if (ps.active) {
    const pos = [ps.front ? '前' : '', ps.rear ? '后' : ''].filter(Boolean).join('/');
    chips.push(`<span class="strip-chip"><b>车牌</b> ${esc(ps.def.label)}${ps.tex ? ' · ' + esc(ps.tex.label) : ''}（${pos}）</span>`);
  }
  const hub = getHub(c), tyre = getTyre(c);
  const wmStrip = normWheelManual(wh.manual, m.defaultConfig.wheels.manual);
  if (wmStrip.enabled) chips.push(`<span class="strip-chip"><b>轮位</b> 手动兼容</span>`);
  if (m.wheels.available || wmStrip.enabled) {
    if (hub) chips.push(`<span class="strip-chip"><b>轮毂</b> ${esc(hub.label.replace('轮毂', '').trim() || hub.label)}</span>`);
    if (tyre) chips.push(`<span class="strip-chip"><b>轮胎</b> ${esc(tyre.label.replace('轮胎', '').trim() || tyre.label)}</span>`);
    const rfNow = Math.round(Number(wh.rideHeightFront) || 0), rrNow = Math.round(Number(wh.rideHeightRear) || 0);
    if (rfNow || rrNow) chips.push(`<span class="strip-chip"><b>避震</b> 前 ${rfNow > 0 ? '+' : ''}${rfNow} / 后 ${rrNow > 0 ? '+' : ''}${rrNow} mm</span>`);
    if (wh.groundPlace === false) chips.push(`<span class="strip-chip"><b>姿态</b> 不自动贴地</span>`);
    const ohf = Math.round(Number(wh.hubOffsetFront) || 0), ohr = Math.round(Number(wh.hubOffsetRear) || 0);
    const obf = Math.round(Number(wh.brakeOffsetFront) || 0), obr = Math.round(Number(wh.brakeOffsetRear) || 0);
    if (ohf || ohr || obf || obr) chips.push(`<span class="strip-chip"><b>偏移</b> 轮毂 前${fmtSigned(ohf)}/后${fmtSigned(ohr)} · 刹车 前${fmtSigned(obf)}/后${fmtSigned(obr)} mm</span>`);
  } else {
    chips.push(`<span class="strip-chip"><b>轮组</b> 不可用（缺根骨架）</span>`);
  }
  const gcStrip = normGlassColors(c);
  const gsegs = GLASS_KEYS.filter((k) => gcStrip[k]).map((k) => `${GLASS_LABELS[k].replace('玻璃', '')} ${gcStrip[k].toUpperCase()}`);
  if (gsegs.length) chips.push(`<span class="strip-chip"><b>玻璃</b> ${esc(gsegs.join(' / '))}</span>`);
  chips.push(`<span class="strip-chip paint"><span class="strip-dot" style="background:${esc(c.paint)}"></span>${esc(c.paint.toUpperCase())}</span>`);
  if (c.underglow && c.underglow.installed) chips.push(`<span class="strip-chip"><b>底盘灯</b> <span class="strip-dot" style="background:${esc(c.underglow.color)};display:inline-block;vertical-align:-2px"></span> ${esc(String(c.underglow.color).toUpperCase())}${c.underglow.redundant ? ' · 冗余' : ''}</span>`);
  if (c.exhaust && c.exhaust.installed) chips.push(`<span class="strip-chip"><b>排气</b> ${esc(String(c.exhaust.color).toUpperCase())}${c.exhaust.redundant ? ' · 冗余' : ''}</span>`);
  if (c.steer && Math.abs(Number(c.steer.angle) || 0) > 0.05) chips.push(`<span class="strip-chip"><b>转向</b> ${fmtSigned(Math.round(Number(c.steer.angle)))}°</span>`);
  if (m.kits.length) {
    const ak = activeKit();
    if (ak) chips.push(`<span class="strip-chip"><span class="tag">整包</span> 套件包 ${esc(ak)}</span>`);
  }
  $('#buildStrip').innerHTML = chips.join('');
}

function renderTabs() {
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === S.tab));
}

function renderPanel(opts = {}) {
  renderTabs();
  const body = $('#tabBody');
  if (!S.manifest) { body.innerHTML = ''; S._panelKey = null; return; }
  // Keep the right panel's scroll position when an interaction only re-renders the same tab/car
  // (selecting a part / adjusting a value); reset to top only when switching tab or car.
  const key = `${S.carId}|${S.tab}`;
  const keep = opts.reset !== true && S._panelKey === key;
  const scroll = body.scrollTop;
  if (S.tab === 'parts') body.innerHTML = partsHTML();
  else if (S.tab === 'wheels') body.innerHTML = wheelsHTML();
  else body.innerHTML = presetsHTML();
  S._panelKey = key;
  enhanceSections(body);
  body.scrollTop = keep ? scroll : 0;
}

/* ---------- parts tab ---------- */
const PAINT_SWATCHES = ['#e8560f', '#ff5a1f', '#ffcb3d', '#55e6a5', '#4f8fd6', '#7c5cff', '#e5e7eb', '#111318', '#8b1f2f'];
const GLASS_KEYS = ['front', 'rear', 'window'];
const GLASS_LABELS = { front: '车头玻璃', rear: '车尾玻璃', window: '车窗' };

function normGlassColor(v) {
  return (typeof v === 'string' && /^#[0-9a-fA-F]{6}$/.test(v.trim())) ? v.trim().toLowerCase() : null;
}

function normGlassColors(cfg) {
  const src = (cfg && cfg.glassColors && typeof cfg.glassColors === 'object') ? cfg.glassColors : {};
  return { front: normGlassColor(src.front), rear: normGlassColor(src.rear), window: normGlassColor(src.window) };
}

function defaultGlassHex() {
  const spec = (S.manifest && S.manifest.materials && S.manifest.materials['MAT_Glass']) || {};
  const gp = spec.glassParams || {};
  const c = gp.clearColor || spec.baseColor || [0.28, 0.33, 0.38];
  const toSrgb = (x) => {
    const v = Math.max(0, Math.min(1, Number(x) || 0));
    const s = v <= 0.0031308 ? 12.92 * v : 1.055 * Math.pow(v, 1 / 2.4) - 0.055;
    return Math.round(Math.max(0, Math.min(1, s)) * 255).toString(16).padStart(2, '0');
  };
  return '#' + [c[0], c[1], c[2]].map(toSrgb).join('');
}

function glassColorsHTML() {
  const gc = normGlassColors(S.cfg);
  const defHex = defaultGlassHex();
  const defs = [
    ['front', '车头玻璃', '只上色车头灯罩玻璃（遮罩 G 通道）'],
    ['rear', '车尾玻璃', '只上色车尾灯罩玻璃（遮罩 B 通道）'],
    ['window', '车窗 / 全车玻璃', '其余玻璃：前后挡风、侧窗与玻璃边框（遮罩 R 通道与未遮罩玻璃）'],
  ];
  const rows = defs.map(([key, label, desc]) => {
    const cur = gc[key];
    const shown = cur || defHex;
    return `<div class="glass-row">
        <label class="paint-picker" style="background:${esc(shown)}" title="选择${label}颜色"><input type="color" class="glass-picker" data-glass="${key}" value="${esc(shown)}" aria-label="${label}" /></label>
        <div class="glass-info"><div class="switch-label">${label}</div><div class="switch-desc">${desc} · <span data-glass-state="${key}">${cur ? '自定义 ' + cur.toUpperCase() : '默认配色'}</span></div></div>
      </div>`;
  }).join('');
  const any = !!(gc.front || gc.rear || gc.window);
  return `<div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">03</span>玻璃颜色</div></div><button class="link-btn" id="resetGlassColors" ${any ? '' : 'disabled'}>恢复默认</button></div>
      <div class="slot-card glass-card">
        ${rows}
        <p class="section-note" style="margin-top:9px">自定义颜色按 <code>TEX_Glass_Mask</code> 通道分区域着色：G 通道只作用于车头灯罩玻璃，B 通道只作用于车尾灯罩玻璃，其余车窗 / 挡风玻璃区域对应 R 通道与未遮罩玻璃，互不影响。透明度贴图保持原样，不会改动透光程度；点「恢复默认」还原原厂玻璃着色。</p>
      </div>
    </div>`;
}

/* ---------- new parts-tab sections: paint zones, alpha tiling, lights/exhaust ---------- */
function colorInputHTML(path, color, title) {
  return `<label class="cfg-color-btn" style="background:${esc(color)}" title="${esc(title || '选择颜色')}"><input type="color" data-cfg-color="${esc(path)}" value="${esc(color)}" aria-label="${esc(title || '颜色')}" /></label>`;
}

function paintSectionHTML() {
  const paints = ensurePaintsCfg();
  const zones = S.manifest.paintZones || [];
  const primary = Object.keys(paints)[0];
  const swatches = Array.from(new Set([S.manifest.defaultConfig.paint, ...PAINT_SWATCHES, paints[primary].color])).map((col) =>
    `<button class="swatch ${col.toLowerCase() === paints[primary].color.toLowerCase() ? 'active' : ''}" data-paint="${esc(col)}" style="background:${esc(col)}" title="${esc(col)}"></button>`).join('');
  const cards = Object.keys(paints).map((zn, i) => {
    const z = paints[zn];
    const meta = zones.find((x) => x.name === zn) || { label: i === 0 ? '主车漆' : '分区车漆', usedBy: [] };
    const typeOpts = Object.entries(PAINT_TYPE_LABELS).map(([k, v]) => `<option value="${k}" ${z.type === k ? 'selected' : ''}>${v}</option>`).join('');
    const two = z.type === 'pearl' || z.type === 'chameleon';
    const rng = (field, label, lo, hi, step) => `<div class="fp-slider"><div class="slider-lab">${label}</div><input class="slider" type="range" data-paint-range="${field}" data-zone="${esc(zn)}" min="${lo}" max="${hi}" step="${step}" value="${Number.isFinite(Number(z[field])) ? Number(z[field]) : 0}" style="--fill:${((Number(z[field]) - lo) / (hi - lo)) * 100}%" /><div class="fp-val" data-paint-val="${field}" data-zone="${esc(zn)}">${Number(z[field] || 0).toFixed(2)}</div></div>`;
    const showFlake = (z.type === 'metallic' || z.type === 'pearl' || z.type === 'chameleon');
    return `<div class="paint-zone" data-paint-zone="${esc(zn)}">
      <div class="paint-zone-head"><div class="paint-zone-name">${esc(meta.label)} <small>${esc(zn)}${meta.usedBy && meta.usedBy.length ? ' · ' + esc(meta.usedBy.join(' / ')) : ''}</small></div>${colorInputHTML('paints.' + zn + '.color', z.color, '主色')}</div>
      <div class="paint-zone-row"><span class="color-lab">漆型</span><select class="fp-select" data-paint-field="type" data-zone="${esc(zn)}">${typeOpts}</select>${two ? `<span class="color-lab">${z.type === 'pearl' ? '珠光色' : '变色副色'}</span>${colorInputHTML('paints.' + zn + '.color2', z.color2, '副色')}` : ''}</div>
      ${rng('clearcoat', '清漆强度', 0, 1, 0.01)}
      ${rng('metallic', '金属度', 0, 1, 0.01)}
      ${rng('roughness', '粗糙度', 0.02, 1, 0.01)}
      ${showFlake ? rng('flake', '金属亮片', 0, 1, 0.01) : ''}
      ${i === 0 ? `<div class="paint-zone-row"><span class="color-lab">快捷色</span></div><div class="swatches" style="margin-top:2px">${swatches}</div>` : ''}
    </div>`;
  }).join('');
  return `<div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">02</span>车漆颜色与类型</div></div><span class="fp-kv"><button class="link-btn" data-reset-paints="1">恢复默认</button><span class="paint-hex">${esc(String(S.cfg.paint).toUpperCase())}</span></span></div>
      ${cards}
      <p class="section-note" style="margin-top:4px">支持纯色漆 / 金属漆 / 珠光漆 / 哑光漆 / 变色龙漆；默认色、类型、金属度、粗糙度与清漆强度会优先读取车辆 <code>Materials</code> 中对应车漆材质的设置，切换漆型时自动套用该漆型的默认清漆 / 金属度 / 粗糙度，随后可自由微调。金属漆带程序化金属亮片颗粒（强度可调），珠光与变色龙可设第二种颜色（掠射角显现）。一台车有多个 <code>carpaint</code> 材质时，每个材质对应独立漆区。</p>
    </div>`;
}

function carbonSectionHTML() {
  const mats = S.manifest.carbonTileMats || [];
  if (!mats.length) return '';
  const ct = ensureCarbonCfg();
  const cards = mats.map((t) => {
    const v = ct[t.mat] || { enabled: true, tiles: t.tiles || 11, texSize: t.texSize || 1024, uv: t.uv != null ? t.uv : 2, color1: t.color1 || '#575757', color2: t.color2 || '#424242', finish: t.finish || 'gloss', weave: t.weave || 'twill' };
    const szOpts = [512, 1024, 2048, 4096].map((n) => `<option value="${n}" ${Number(v.texSize || 1024) === n ? 'selected' : ''}>${n} × ${n}</option>`).join('');
    const uvOpts = [0, 1, 2, 3].map((u) => `<option value="${u}" ${Number(v.uv != null ? v.uv : 2) === u ? 'selected' : ''}>UV${u}${u === 2 ? '（默认）' : ''}</option>`).join('');
    const finOpts = Object.keys(CARBON_FINISH_DEFAULTS).map((k) => `<option value="${k}" ${v.finish === k ? 'selected' : ''}>${CARBON_FINISH_DEFAULTS[k].label}</option>`).join('');
    const wvOpts = Object.keys(CARBON_WEAVE_LABELS).map((k) => `<option value="${k}" ${v.weave === k ? 'selected' : ''}>${CARBON_WEAVE_LABELS[k]}</option>`).join('');
    const finDef = CARBON_FINISH_DEFAULTS[t.finish] || CARBON_FINISH_DEFAULTS.gloss;
    return `<div class="alpha-card" data-carbon-mat="${esc(t.mat)}">
      <div class="alpha-card-head"><div><div class="alpha-mat-name">${esc(t.mat)}</div><div class="alpha-file">${esc(CARBON_WEAVE_LABELS[t.weave] || '随附 · 碳纤斜纹 1（经典）')} · 材质默认${esc(CARBON_FINISH_DEFAULTS[t.finish] ? CARBON_FINISH_DEFAULTS[t.finish].label : '亮光碳纤')} · 默认 ${esc(String(t.tiles || 11))}×${esc(String(t.tiles || 11))}</div></div>
        <div class="fp-kv"><button class="link-btn" data-reset-carbon="${esc(t.mat)}">恢复默认</button><label class="switch"><input type="checkbox" data-carbon-toggle="${esc(t.mat)}" ${v.enabled ? 'checked' : ''}/><span class="track"></span></label></div></div>
      ${v.enabled ? `<div class="fp-grid2" style="margin-top:5px">
        <div class="fp-row"><span class="fp-lab">质感</span><select class="fp-select" data-carbon-finish="${esc(t.mat)}" style="flex:1;min-width:0">${finOpts}</select></div>
        <div class="fp-row"><span class="fp-lab">编织</span><select class="fp-select" data-carbon-weave="${esc(t.mat)}" style="flex:1;min-width:0">${wvOpts}</select></div>
      </div>
      <div class="fp-slider"><div class="slider-lab">预平铺次数</div><input class="slider" type="range" data-carbon-range="tiles" data-carbon-mat="${esc(t.mat)}" min="1" max="128" step="1" value="${v.tiles}" style="--fill:${((v.tiles - 1) / 127) * 100}%"/><div class="fp-val" data-carbon-val="tiles" data-carbon-mat="${esc(t.mat)}">${v.tiles} × ${v.tiles}</div></div>
      <div class="fp-grid2" style="margin-top:3px">
        <div class="fp-row"><span class="fp-lab">导出分辨率</span><select class="fp-select" data-carbon-size="${esc(t.mat)}" style="flex:1;min-width:0">${szOpts}</select></div>
        <div class="fp-row"><span class="fp-lab">UV 通道</span><select class="fp-select" data-carbon-uv="${esc(t.mat)}" style="flex:1;min-width:0">${uvOpts}</select></div>
      </div>
      ${CARBON_PROCEDURAL.includes(v.weave) ? `<div class="paint-zone-row"><span class="color-lab">碳纤主色</span>${colorInputHTML('carbonTile.' + t.mat + '.color1', v.color1, '碳纤亮部颜色')}<span class="color-lab">碳纤暗色</span>${colorInputHTML('carbonTile.' + t.mat + '.color2', v.color2, '碳纤暗部颜色')}</div>` : `<p class="section-note" style="margin:5px 0 0">使用随附原贴图配色与织纹；可调预平铺次数或切换到程序纹理后自定义主色。</p>`}` : ''}
    </div>`;
  }).join('');
  return `<div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">06</span>碳纤维纹理</div></div><span class="paint-hex">${mats.length} 个材质</span></div>
      <div class="slot-card">
        ${cards}
        <p class="section-note" style="margin-top:6px">工具箱已<b>附赠现成碳纤 / 凯夫拉贴图</b>（取自 CSR2 全局材质包的 <code>Carbons _ Kevlar</code> 全套 24 张贴图，原样收录在 <code>assets/carbon/csr2_source</code>）：<b>纹理</b>可选随附的碳纤斜纹 1 / 2、凯夫拉、哑光、亮光，或切回程序生成的 2×2 斜纹 / 1×1 平纹。随附贴图里的 <code>Material / MaterialOpacity</code> 并非传统法线，而是织纹浮雕遮罩——程序会读取它的 G 通道转成一条无缝法线贴图供预览与导出使用。按「预平铺次数」设置平铺/重复次数（1–128；随附纹理默认取车辆材质值的 2 倍；程序生成的 2×2 / 1×1 贴图本身含 16×16 密度织纹并已减弱法线强度）。每张卡片可设「导出分辨率」（512 / 1024 / 2048 / 4096，预览固定上限 1024 以保证流畅）与贴图采样 <b>UV 通道</b>（UV0–UV3，默认 UV2，和 Alpha 小贴图预平铺一样可自由选）；预览与 Blender 导出使用同一 UV 通道。<b>质感</b>可选亮光碳纤（清漆）/ 缎面 / 哑光，对应不同清漆强度、清漆粗糙度与底色粗糙度，默认按车辆材质 <code>ClearCoat / ClearCoatRoughness</code> 自动判断；预览与 Blender 导出共用同一套贴图与质感参数。</p>
      </div>
    </div>`;
}

function alphaTileHTML() {
  const mats = S.manifest.alphaTileMats || [];
  if (!mats.length) return '';
  const at = ensureAlphaCfg();
  const cards = mats.map((t) => {
    const v = at[t.mat] || { enabled: true, tiles: 16, size: 1024, uv: 0 };
    const sizes = [256, 512, 1024, 2048];
    if (!sizes.includes(v.size)) sizes.push(v.size); sizes.sort((a, b) => a - b);
    const opts = sizes.map((sz) => `<option value="${sz}" ${v.size === sz ? 'selected' : ''}>${sz}px</option>`).join('');
    const uvOpts = [0, 1, 2, 3].map((u) => `<option value="${u}" ${Number(v.uv) === u ? 'selected' : ''}>UV${u}${t.uv === u ? '（原始）' : ''}</option>`).join('');
    return `<div class="alpha-card" data-alpha-mat="${esc(t.mat)}">
      <div class="alpha-card-head"><div><div class="alpha-mat-name">${esc(t.mat)}</div><div class="alpha-file">${esc((t.diffuse || '').split('/').pop())}${t.normal ? ' + ' + esc(t.normal.split('/').pop()) : ''}</div></div>
        <div class="fp-kv"><button class="link-btn" data-reset-alpha="${esc(t.mat)}">恢复默认</button><label class="switch"><input type="checkbox" data-alpha-toggle="${esc(t.mat)}" ${v.enabled ? 'checked' : ''}/><span class="track"></span></label></div></div>
      ${v.enabled ? `<div class="fp-slider"><div class="slider-lab">平铺次数</div><input class="slider" type="range" data-alpha-range="tiles" data-alpha-mat="${esc(t.mat)}" min="1" max="64" step="1" value="${v.tiles}" style="--fill:${((v.tiles - 1) / 63) * 100}%"/><div class="fp-val" data-alpha-val="tiles" data-alpha-mat="${esc(t.mat)}">${v.tiles} × ${v.tiles}</div></div>` : ''}
      <div class="fp-row"><span class="fp-lab">贴图 UV 通道</span><select class="fp-select" data-alpha-uv="${esc(t.mat)}">${uvOpts}</select></div>
      ${v.enabled ? `<div class="fp-row"><span class="fp-lab">最终贴图分辨率</span><select class="fp-select" data-alpha-size="${esc(t.mat)}">${opts}</select></div>` : `<p class="section-note" style="margin-top:4px">预平铺已关闭：直接使用原始贴图，不重复、不改分辨率；上方「贴图 UV 通道」仍对该贴图（漫反射 / 法线）生效。</p>`}
    </div>`;
  }).join('');
  return `<div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">07</span>Alpha 小贴图预平铺</div></div><span class="paint-hex">${mats.length} 个材质</span></div>
      <div class="slot-card">
        ${cards}
        <p class="section-note" style="margin-top:6px">检测到 <code>TEX_*Alpha_01</code> 这类重复图案小贴图（如进气格栅网格）。默认开启预平铺：漫反射（含透明通道）与法线贴图会一起平铺成一张 <code>平铺次数 × 平铺次数</code> 的大图（最多 64×64，默认 16×16），再按所选分辨率输出；可单独指定该贴图渲染到哪个 UV 通道（UV0–UV3）。若模型上不需要平铺（例如某些贴图本身不重复、但使用了不同的 UV 通道）可关闭预平铺，关闭后<strong>仍可自由选择贴图 UV 通道</strong>。预览与 Blender 导出使用同一张贴图和 UV 设置。</p>
      </div>
    </div>`;
}

function lightFixtureCardHTML(kind) {
  const info = lightFixtureInfo(S.cfg);
  const lc = ensureLightsCfg();
  const o = lc[kind];
  const infoK = kind === 'head' ? info.head : info.tail;
  const src = infoK.source;
  const title = kind === 'head' ? '车头灯' : '车尾灯';
  const scope = kind === 'head' ? 'lightHead' : 'lightTail';
  const note = src === 'missing'
    ? `未检测到${title}的预设安装位（Socket），已自动开启冗余兼容模式：按车身几何估算位置安装，可在下方手动设置位置、照射方向与缩放。`
    : `已读取${title}预设安装位（Socket）；开启冗余兼容后可手动微调位置 / 照射方向 / 缩放。`;
  const rows = o.redundant ? `<div class="dims-card" style="margin-top:8px">
      <div class="dims-head"><div class="dims-title">${title}位置 / 旋转 / 缩放<span>${kind === 'head' ? 'HEADLIGHT' : 'TAILLIGHT'}</span></div><button class="link-btn" id="resetLightAdj_${kind}">复位调整</button></div>
      ${adjRowHTML(scope, o, 'dx', '前后偏移 X')}${adjRowHTML(scope, o, 'dy', '上下偏移 Y')}${adjRowHTML(scope, o, 'dz', '左右偏移 Z')}
      ${adjRowHTML(scope, o, 'rx', '旋转 X（俯仰）')}${adjRowHTML(scope, o, 'ry', '旋转 Y（偏航）')}${adjRowHTML(scope, o, 'rz', '旋转 Z（横滚）')}
      ${adjRowHTML(scope, o, 'scale', '整体缩放')}
      ${adjRowHTML(scope, o, 'spread', '左右车灯间距')}
      <p class="section-note" style="margin-top:6px">偏移相对安装位（mm）；旋转按世界轴调整照射方向（度）；缩放影响灯具与光斑大小；「左右车灯间距」为左右两灯的间距变化量（mm）：正值向外拉开、负值向内收拢（每个灯移动设定值的一半，总间距变化即设定值）。头灯为投射光束，尾灯为发光体+光晕。</p></div>` : '';
  return `<div class="light-card">
      <div class="light-card-head"><div class="light-card-title">${title} <small>${kind === 'head' ? '遮罩 R 通道 · 投射光束' : '遮罩 G 通道 · 自发光'}</small></div>
        <div class="fp-kv"><button class="link-btn" data-reset-light="${kind}">恢复默认</button><span class="fp-tag ${src === 'missing' ? 'warn' : 'ok'}">${src === 'missing' ? '冗余估算' : 'Socket'}</span>${colorInputHTML('lights.' + kind + '.color', o.color, title + '颜色')}</div></div>
      <div class="switch-row" style="margin:8px 0 0" data-toggle>
        <div><div class="switch-label">${title}冗余兼容（手动调整）</div><div class="switch-desc">${note}</div></div>
        <label class="switch"><input type="checkbox" id="light${kind === 'head' ? 'Head' : 'Tail'}RedundantToggle" ${o.redundant ? 'checked' : ''}/><span class="track"></span></label>
      </div>${rows}
    </div>`;
}

function lightsSectionHTML() {
  const lc = ensureLightsCfg();
  const ug = ensureUnderglowCfg();
  const ex = ensureExhaustCfg();
  const info = lightFixtureInfo(S.cfg);
  const ugSrc = info.underglow.source, exSrc = info.sources.exhaust;
  const zones = [['front', '前'], ['rear', '后'], ['left', '左'], ['right', '右']];
  const zoneChips = zones.map(([k, lbl]) => `<button class="chip ${ug.zones[k] ? 'active' : ''}" data-ug-zone="${k}" title="在车身${lbl}侧底部安装灯带">${lbl}</button>`).join('');
  const zoneLabel = { front: '前部', rear: '后部', left: '左侧', right: '右侧' };
  const ugZoneCards = UG_ZONES.map((zk) => {
    const za = (ug.zoneAdj && ug.zoneAdj[zk]) || {};
    const scope = 'ug' + zk[0].toUpperCase() + zk.slice(1);
    return `<div class="ug-zone-card ${ug.zones[zk] ? '' : 'off'}">
      <div class="dims-head"><div class="dims-title">${zoneLabel[zk]}底盘灯${ug.zones[zk] ? '' : '（未启用）'}<span>${zk.toUpperCase()}</span></div><button class="link-btn" data-reset-ug-zone="${zk}">复位</button></div>
      ${adjRowHTML(scope, za, 'dx', '前后偏移 X')}${adjRowHTML(scope, za, 'dy', '上下偏移 Y')}${adjRowHTML(scope, za, 'dz', '左右偏移 Z')}
      ${adjRowHTML(scope, za, 'sx', '长度缩放 X')}${adjRowHTML(scope, za, 'sz', '宽度缩放 Z')}
    </div>`;
  }).join('');
  const ugAdj = `<div class="dims-card" style="margin-top:8px">
      <div class="dims-head"><div class="dims-title">底盘灯整体位置 / 旋转 / 三轴缩放<span>UNDERGLOW · GLOBAL</span></div><button class="link-btn" id="resetUnderglowAdj">复位整体</button></div>
      ${adjRowHTML('underglow', ug, 'dx', '前后偏移 X')}${adjRowHTML('underglow', ug, 'dy', '上下偏移 Y')}${adjRowHTML('underglow', ug, 'dz', '左右偏移 Z')}
      ${adjRowHTML('underglow', ug, 'rx', '旋转 X')}${adjRowHTML('underglow', ug, 'ry', '旋转 Y')}${adjRowHTML('underglow', ug, 'rz', '旋转 Z')}
      ${adjRowHTML('underglow', ug, 'sx', '长度缩放 X')}${adjRowHTML('underglow', ug, 'sy', '厚度缩放 Y')}${adjRowHTML('underglow', ug, 'sz', '宽度缩放 Z')}
      <div class="fp-subhead" style="margin-top:10px"><span>分区独立调整（前 / 后 / 左 / 右）</span></div>
      <div class="ug-zones">${ugZoneCards}</div>
      <p class="section-note" style="margin-top:6px">底盘灯只显示地面柔光光晕与车身照射，不显示灯带本体。先勾选安装并选择发光位置；每个位置（前 / 后 / 左 / 右）都可独立调整偏移与长宽缩放，整体变换作为上层作用于所有分区。</p></div>`;
  const exPorts = Array.isArray(ex.ports) ? ex.ports : [];
  const exPortCards = exPorts.map((pt, i) => `<div class="ug-zone-card" data-exhaust-port="${esc(pt.id)}">
      <div class="dims-head"><div class="dims-title">排气口 ${i + 1}<span>PORT ${i + 1}</span></div><div class="fp-kv"><button class="link-btn" data-exhaust-reset-port="${esc(pt.id)}">复位</button><button class="link-btn danger" data-exhaust-del="${esc(pt.id)}" title="移除此排气口">✕ 移除</button></div></div>
      ${adjRowHTML('exPort:' + pt.id, pt, 'dx', '前后偏移 X')}${adjRowHTML('exPort:' + pt.id, pt, 'dy', '上下偏移 Y')}${adjRowHTML('exPort:' + pt.id, pt, 'dz', '左右偏移 Z')}
      ${adjRowHTML('exPort:' + pt.id, pt, 'rx', '旋转 X')}${adjRowHTML('exPort:' + pt.id, pt, 'ry', '旋转 Y')}${adjRowHTML('exPort:' + pt.id, pt, 'rz', '旋转 Z')}
    </div>`).join('');
  const exAdj = ex.redundant ? `<div class="dims-card" style="margin-top:8px">
      <div class="dims-head"><div class="dims-title">排气位置 / 旋转 / 缩放（整体）<span>EXHAUST · GLOBAL</span></div><button class="link-btn" id="resetExhaustAdj">复位整体</button></div>
      ${adjRowHTML('exhaust', ex, 'dx', '前后偏移 X')}${adjRowHTML('exhaust', ex, 'dy', '上下偏移 Y')}${adjRowHTML('exhaust', ex, 'dz', '左右偏移 Z')}
      ${adjRowHTML('exhaust', ex, 'rx', '旋转 X')}${adjRowHTML('exhaust', ex, 'ry', '旋转 Y')}${adjRowHTML('exhaust', ex, 'rz', '旋转 Z')}
      ${adjRowHTML('exhaust', ex, 'sx', '缩放 X')}${adjRowHTML('exhaust', ex, 'sy', '缩放 Y')}${adjRowHTML('exhaust', ex, 'sz', '缩放 Z')}
      <div class="fp-subhead" style="margin-top:10px"><span>自定义排气口槽位（支持任意多个）</span><span class="fp-kv"><button class="fp-mini" data-exhaust-add="1">＋ 添加排气口</button>${exPorts.length ? '<button class="link-btn" data-exhaust-clear-ports="1">清空槽位</button>' : ''}</span></div>
      ${exPorts.length ? `<div class="ug-zones">${exPortCards}</div>
        <p class="fp-note" style="margin-top:5px">当前使用这 ${exPorts.length} 个自定义排气口（替代原车 / 估算位置），每个槽位可独立设置位置与气流方向角度；烟雾、回火与导出空物体都会使用这些位置。</p>` : `<p class="fp-note" style="margin-top:2px">还没有自定义槽位：当前使用${exSrc === 'socket' ? '原车排气管安装位' : '按车尾估算的默认排气位置'}。点击「＋ 添加排气口」可添加任意数量（最多 64 个）的排气口槽位，逐个设置位置与方向。</p>`}
      <p class="section-note" style="margin-top:6px">未检测到排气安装位时默认按电动车处理（不安装排气、不冒烟、不回火）；开启冗余兼容并打开「安装排气」后可在估算位置手动安装、调整与调色。每个槽位坐标相对车尾底部估算中心：X 前后 / Y 上下 / Z 左右（毫米），旋转即尾气喷出方向（默认沿 -X 向后）。</p></div>` : '';
  return `<div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">08</span>灯光 / 底盘灯 / 排气</div></div><span class="paint-hex">场景开关在右上角</span></div>
      ${lightFixtureCardHTML('head')}
      ${lightFixtureCardHTML('tail')}
      ${(() => {
        const bm = lc.beam || LIGHT_BEAM_DEFAULTS;
        const row = (key, label, lo, hi, step, val, disp) => `<div class="fp-slider"><div class="slider-lab">${label}</div><input class="slider" type="range" data-cfg-range="lights.beam.${key}" min="${lo}" max="${hi}" step="${step}" value="${val}" style="--fill:${((val - lo) / (hi - lo)) * 100}%"/><div class="fp-val" data-cfg-val="lights.beam.${key}">${disp}</div></div>`;
        return `<div class="light-card">
        <div class="light-card-head"><div class="light-card-title">头灯光束形态 <small>源头半径 · 截面比例 · 扩散角度</small></div><button class="link-btn" data-reset-beam="1">恢复默认</button></div>
        ${row('source', '源头半径', 30, 400, 5, bm.source, `${Math.round(bm.source)} mm`)}
        ${row('ratio', '纵向 / 横向比例', 0.35, 1.3, 0.01, bm.ratio, `${Math.round(bm.ratio * 100)}%`)}
        ${row('angle', '扩散角度', 8, 55, 1, bm.angle, `${Math.round(bm.angle)}°`)}
        <p class="section-note" style="margin-top:6px">独立于冗余兼容设置：控制头灯体积光束在灯口处的源头半径（横向，mm）、截面纵向/横向比例（100% 为正圆截面）以及向前扩散的全角（度）。预览光束与 Blender 导出聚光灯角度共用该设置。</p>
      </div>`;
      })()}
      <div class="light-card">
        <div class="light-card-head"><div class="light-card-title">倒车灯 <small>TEX_Light_Mask B 通道</small></div><div class="fp-kv"><button class="link-btn" data-reset-lights-simple="1">恢复默认</button>${colorInputHTML('lights.reverse.color', lc.reverse.color, '倒车灯颜色')}</div></div>
        <div class="light-card-head" style="margin-top:9px"><div class="light-card-title">内饰氛围灯 <small>TEX_Details_INT_D 自身颜色 · TEX_Details_INT_ARM.R 发光强度</small></div></div>
        <label class="check-row" style="padding:7px 0"><input type="checkbox" id="interiorInvertToggle" ${lc.interior && lc.interior.invert ? 'checked' : ''}/><span>反色强度遮罩（ARM.R 反相）<small>绝大多数车辆的 ARM 打包贴图是反色的（黑 = 发光、白 = 不发光），默认开启：按 255 − R 作为发光强度，避免座椅等不该亮的地方发亮；个别车辆若明暗相反可在此关闭。</small></span></label>
        <p class="section-note" style="margin-top:6px">内饰灯不调色：直接把 <code>TEX_Details_INT_D</code> 的自身颜色作为自发光贴图，并用 <code>TEX_Details_INT_ARM</code> 的 <b>R 通道</b>作为发光强度遮罩（白 = 全亮、黑 = 不亮、灰度 = 亮度细节），无额外灯具；若该贴图反色可勾选上方「反色强度遮罩」。开 / 关由「场景设置 → 车灯控制」或面板上方开关控制，默认关闭。预览与 Blender 导出共用该设置。</p>
      </div>
      <div class="light-card">
        <div class="light-card-head"><div class="light-card-title">底盘灯 <small>地面柔光 · 不显示灯源</small></div>
          <div class="fp-kv"><button class="link-btn" data-reset-underglow="1">恢复默认</button><span class="fp-tag ${ugSrc === 'missing' ? 'warn' : 'ok'}">${ugSrc === 'missing' ? '冗余估算' : 'Socket'}</span>${colorInputHTML('underglow.color', ug.color, '底盘灯颜色')}</div></div>
        <div class="chips" style="margin-top:8px">${zoneChips}</div>
        <div class="fp-slider"><div class="slider-lab">亮度</div><input class="slider" type="range" data-cfg-range="underglow.brightness" min="0.1" max="3" step="0.05" value="${ug.brightness}" style="--fill:${((ug.brightness - 0.1) / 2.9) * 100}%"/><div class="fp-val" data-cfg-val="underglow.brightness">${Number(ug.brightness).toFixed(2)}×</div></div>
        <label class="check-row" style="padding:7px 0"><input type="checkbox" id="underglowInstalledToggle" ${ug.installed ? 'checked' : ''}/><span>安装底盘灯<small>默认关闭；点击「安装」、切换发光位置或修改颜色时会自动在场景里打开底盘灯。</small></span></label>
        <div class="switch-row" style="margin:6px 0 0" data-toggle>
          <div><div class="switch-label">底盘灯冗余兼容（启用整体变换）</div><div class="switch-desc">${ugSrc === 'missing' ? '未检测到专用底盘灯安装位，已自动开启冗余模式：按车身底部轮廓布置前后左右柔光光晕，并按安装位（若有）或车身底部中心作为整体变换轴心。' : '已读取 PS_NitrogenLight 安装位作为轴心；开启冗余兼容后整体变换生效，分区调整始终可用。'}</div></div>
          <label class="switch"><input type="checkbox" id="underglowRedundantToggle" ${ug.redundant ? 'checked' : ''}/><span class="track"></span></label>
        </div>${ugAdj}
      </div>
      <div class="light-card">
        <div class="light-card-head"><div class="light-card-title">排气 / 回火 <small>${exSrc === 'socket' ? '检测到排气管：燃油车' : '未检测到排气安装位：默认电动车'}</small></div>
          <div class="fp-kv"><button class="link-btn" data-reset-exhaust="1">恢复默认</button><span class="fp-tag ${exSrc === 'socket' ? 'ok' : 'warn'}">${exSrc === 'socket' ? 'TailPipe' : 'EV 模式'}</span>${colorInputHTML('exhaust.color', ex.color, '回火 / 烟雾颜色')}</div></div>
        <label class="check-row" style="padding:7px 0"><input type="checkbox" id="exhaustInstalledToggle" ${ex.installed ? 'checked' : ''}/><span>安装排气（引擎烟雾 / 回火）<small>${exSrc === 'socket' ? '已检测到排气管安装位，默认安装；关闭后不播放排气烟雾与回火。' : '未检测到排气管安装位：默认按电动车处理，不安装、不冒烟、不回火；如需排气可勾选并在下方冗余设置里手动定位。'}</small></span></label>
        <div class="switch-row" style="margin:6px 0 0" data-toggle>
          <div><div class="switch-label">排气冗余兼容（手动安装 / 调整）</div><div class="switch-desc">${exSrc === 'socket' ? '预设排气管安装位可正常读取；开启后可手动偏移、旋转、缩放排气/回火位置。' : '未检测到排气安装位，已自动开启冗余模式；勾选「安装排气」后按车尾底部估算位置安装并释放烟雾/回火。'}</div></div>
          <label class="switch"><input type="checkbox" id="exhaustRedundantToggle" ${ex.redundant ? 'checked' : ''}/><span class="track"></span></label>
        </div>${exAdj}
      </div>
      <p class="section-note">开灯 / 关灯、引擎启动与回火按钮、前轮转向都在预览区右上角「场景设置」面板。</p>
    </div>`;
}

function partsHTML() {
  const m = S.manifest, c = S.cfg, d = m.defaultConfig;
  const ak = activeKit();
  const acc = accessoryState(c);
  const isStockParts = summarize(c).isStock;
  const kitBtns = [];
  if (m.kits.length) {
    kitBtns.push(`<button class="kit-btn ${isStockParts ? 'active' : ''}" data-kit="__stock"><small>FACTORY</small>原厂整车</button>`);
    for (const kit of m.kits) {
      kitBtns.push(`<button class="kit-btn ${ak === kit.id ? 'active' : ''}" data-kit="${esc(kit.id)}"><small>BODY KIT PACK</small>${esc(kit.label)}</button>`);
    }
  }
  const slots = m.slots.filter((s) => s.options.length > 1);
  const slotHTML = slots.length ? slots.map((slot) => {
    const cur = c.parts[slot.id];
    const curOpt = slot.options.find((o) => o.id === cur);
    const curLabel = cur === '__none__' ? '不安装' : (curOpt ? curOpt.code : '—');
    const kitWingLocked = slot.id === 'spoiler' && !acc.spoilerInstallable;
    const chips = slot.options.filter((o) => o.id !== '__none__').map((o) => {
      const acts = cur === o.id;
      const locked = slot.id === 'spoiler' && kitWingLocked && !!o.mount;
      const short = o.stock ? '原厂' : o.label.replace(/^套件\s*/, '套件 ');
      const tip = locked ? '当前无法确定尾翼安装位：请先开启尾翼冗余兼容模式' : `${o.label}${o.tris ? ' · ' + fmtInt(o.tris) + ' 面' : ''}`;
      return `<button class="chip ${acts ? 'active' : ''}" data-slot="${esc(slot.id)}" data-opt="${esc(o.id)}"${locked ? ' disabled' : ''} title="${esc(tip)}">${esc(short)}${o.stock ? '<span class="stock-star">★</span>' : ''}</button>`;
    }).join('');
    const noneChip = slot.required ? '' : `<button class="chip none ${cur === '__none__' ? 'active' : ''}" data-slot="${esc(slot.id)}" data-opt="__none__">不安装</button>`;
    let note = '';
    if (slot.id === 'common_spoiler') {
      note = `<p class="section-note" style="margin-top:6px">按当前后包围的 <code>Spoiler</code> 安装位（位置 / 旋转 / 缩放）挂载，来自 <code>Common/Spoiler</code>；没有安装位或预设值不准时可开启下方冗余兼容模式手动安装/调整。</p>${spoilerAdjHTML(acc)}`;
    } else if (slot.id === 'spoiler') {
      if (slot.options.some((o) => o.embedded || o.id === '__embedded__')) {
        note = `<p class="section-note" style="margin-top:6px">该车原厂尾翼建模在后包围网格里：「原厂」保留自带尾翼；「不安装」会把自带尾翼一并隐藏；换装尾翼按当前后包围的 <code>Spoiler</code> 安装位挂载。</p>`;
      }
      if (kitWingLocked) {
        note += `<p class="section-note" style="margin-top:4px">当前无法确定尾翼安装位，加装尾翼不会安装；可开启「通用尾翼」卡片里的冗余兼容模式后再选择。</p>`;
      }
    }
    return `<div class="slot-card">
      <div class="slot-head"><div class="slot-name">${esc(slot.label)}</div><div class="slot-current">${esc(curLabel)}${curOpt && curOpt.tris ? ' · ' + fmtInt(curOpt.tris) + ' 面' : ''}</div></div>
      <div class="chips">${chips}${noneChip}</div>${note}
    </div>`;
  }).join('') : `<div class="empty-state"><b>这台车没有额外的外观套件文件</b>在它的文件夹里只找到 FullStock 原厂件。<br>你仍然可以更换车漆、轮毂、轮胎并调整轮毂尺寸。</div>`;

  // license plate card (5 plate models from Common/License; front / rear toggles are independent;
  // each model can also pair with any face texture variant found in Common/License/Textures)
  const pl = ensurePlatesCfg();
  const plateDef = acc.plates.find((p) => p.id === pl.model);
  const frontOn = !!(pl.front && acc.frontPlateReady), rearOn = !!(pl.rear && acc.rearPlateReady);
  const plateBtns = acc.plates.map((p) =>
    `<button class="chip ${pl.model === p.id ? 'active' : ''}" data-plate-model="${esc(p.id)}" title="${esc(p.label)} · ${fmtInt(p.tris || 0)} 面">${esc(p.label)}</button>`).join('');
  const pTextures = plateTextures();
  const curPTex = plateTextureById(pl.texture);
  const defPTex = plateDef ? plateTextureById(plateDef.defaultTexture) : null;
  const pTexBtns = [
    `<button class="chip ${!curPTex ? 'active' : ''}" data-plate-texture="" title="使用当前车牌样式自带的原厂贴图">默认${defPTex ? '（' + esc(defPTex.label) + '）' : ''}</button>`,
    ...pTextures.map((t) =>
      `<button class="chip ${curPTex && curPTex.id === t.id ? 'active' : ''}" data-plate-texture="${esc(t.id)}" title="${esc(t.label)} · ${esc(t.file || '')}">${esc(t.label)}</button>`),
  ].join('');
  const plateTexHTML = pTextures.length ? `
        <div class="slot-head" style="margin-top:12px"><div class="slot-name">车牌贴图</div><div class="slot-current">${esc(curPTex ? curPTex.label : (defPTex ? '默认 · ' + defPTex.label : '默认'))}</div></div>
        <div class="chips">${pTexBtns}</div>` : '';
  const plateHints = [];
  if (acc.rearPlateMissing) plateHints.push('未检测到后包围 <code>License</code> 安装位：已自动开启车牌冗余兼容模式，可按车尾表面估算位置安装并手动微调。');
  else if (acc.rearPlateSource === 'fixed') plateHints.push('后车牌预设安装位异常（位于车体内部），已按车尾表面自动校正，后车牌现在可正常显示。');
  if (acc.frontPlateMissing) plateHints.push('未检测到前车牌安装位：已自动开启车牌冗余兼容模式，可手动定位安装。');
  else if (acc.frontPlateSource === 'fixed') plateHints.push('前车牌预设安装位异常，已按前包围表面自动校正。');
  const plateHintHTML = plateHints.length ? `<div class="alert info" style="margin:8px 0 0"><div>${plateHints.join('<br>')}</div></div>` : '';
  const plateStatus = (acc.rearPlateMissing || acc.frontPlateMissing) ? '含手动兼容'
    : ((acc.rearPlateSource === 'fixed' || acc.frontPlateSource === 'fixed') ? '已自动校正' : '可安装');
  const plateSwitchHTML = `<div class="switch-row" style="margin-top:10px;margin-bottom:0" data-toggle>
          <div><div class="switch-label">车牌冗余兼容模式（手动调整）</div><div class="switch-desc">开启后可手动调整前 / 后车牌的位置、旋转与缩放；没有安装位时也能自行安装。车牌资源本身没有额外缩放参数，车牌偏小时可在这里用「整体缩放」调大。默认关闭，仅在缺失安装位时自动开启。</div></div>
          <label class="switch"><input type="checkbox" id="plateRedundantToggle" ${pl.redundant ? 'checked' : ''}/><span class="track"></span></label>
        </div>
        ${pl.redundant ? `<div class="dims-head" style="margin-top:8px"><div class="dims-title">车牌位置 / 旋转 / 缩放<span>PLATE ADJUST</span></div><button class="link-btn" id="resetPlateAdj">复位调整</button></div>${plateAdjHTML('front')}${plateAdjHTML('rear')}` : ''}`;
  const frontLabel = frontOn ? '已安装' : (pl.front ? '未安装（需冗余）' : '不安装');
  const rearLabel = rearOn ? '已安装' : (pl.rear ? '未安装（需冗余）' : '不安装');
  const plateHTML = acc.plates.length ? `<div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">05</span>车牌</div></div><span class="paint-hex">${plateStatus}</span></div>
      <div class="slot-card">
        <div class="slot-head"><div class="slot-name">车牌样式</div><div class="slot-current">${esc(plateDef ? plateDef.label : '—')}</div></div>
        <div class="chips">${plateBtns}</div>${plateTexHTML}
        ${plateHintHTML}
        <div class="chips" style="margin-top:8px">
          <button class="chip ${frontOn ? 'active' : ''}" data-plate-toggle="front">前车牌：${frontLabel}</button>
          <button class="chip ${rearOn ? 'active' : ''}" data-plate-toggle="rear">后车牌：${rearLabel}</button>
        </div>
        ${plateSwitchHTML}
        <p class="section-note" style="margin-top:8px">前 / 后车牌可独立开关。后车牌优先使用当前后包围的 <code>License</code> 安装位（位置 / 旋转 / 缩放）；预设缺失或位于车体内部时会按车尾表面自动估算/校正。前车牌按当前前包围中轴线的前表面自动定位。每个车牌模型都可切换 <code>Common/License/Textures</code> 下的贴图变体；没有安装位时对应车牌开关不再禁用，点开后会提示并自动开启冗余兼容模式。</p>
      </div>
    </div>` : '';

  return `
    <div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">01</span>快速套件</div><p class="section-sub">一键套用原厂整车，或应用该车自带的整套套件包（含车身、包围与配套轮组）。</p></div></div>
      ${m.kits.length ? `<div class="quick-kits">${kitBtns.join('')}</div>` : `<div class="alert info">该车文件夹中没有整套套件包，可直接在下方逐项选择改装件。</div>`}
    </div>
    ${paintSectionHTML()}
    ${glassColorsHTML()}
    <div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">04</span>外观部件</div></div></div>
      ${slotHTML}
    </div>
    ${plateHTML}
    ${carbonSectionHTML()}
    ${alphaTileHTML()}
    ${lightsSectionHTML()}`;
}

/* ---------- wheels tab ---------- */
function miniDims(opt, axle = 'front') {
  if (!opt || !opt.metrics) return '';
  const mt = opt.metrics[axle] || opt.metrics.front;
  if (!mt) return '';
  if (opt.kind === 'hub' || (opt.paths && Object.values(opt.paths).every((p) => (p || '').toLowerCase().includes('hub')))) {
    const r = mt.outerRadius || (mt.diameter || 0.487) * 0.5;
    return `${fmtNum(2 * r / 0.0254)}″ 原始口径`;
  }
  const r = mt.outerRadius || (mt.diameter || 0.744) * 0.5;
  return `${Math.round((mt.width || 0.338) * 1000)}mm 宽 · 外径 ${fmtNum(2 * r / 0.0254)}″`;
}

const STD_RIMS = Array.from({ length: 12 }, (_, i) => 15 + i);
const STD_WIDTHS = Array.from({ length: 20 }, (_, i) => 205 + i * 10);
const STD_ASPECTS = [15, 20, 25, 30, 35, 40, 45, 50, 55, 60, 65];
const OFFSET_KEYS = ['hubOffsetFront', 'hubOffsetRear', 'brakeOffsetFront', 'brakeOffsetRear'];
const OFFSET_MIN = -150, OFFSET_MAX = 150;

function offsetVal(v) {
  return Math.max(OFFSET_MIN, Math.min(OFFSET_MAX, Math.round(Number(v) || 0)));
}

function fmtSigned(v) {
  const n = Math.round(Number(v) || 0);
  return n > 0 ? `+${n}` : String(n);
}

function kitTrackOffsets(cfg = S.cfg) {
  const m = S.manifest;
  const out = { front: 0, rear: 0 };
  if (!m || !cfg) return out;
  for (const sid of ['base', 'front_kit', 'rear_kit']) {
    const slot = (m.slots || []).find((x) => x.id === sid);
    if (!slot) continue;
    const opt = slot.options.find((o) => o.id === cfg.parts[sid]);
    const to = (opt && opt.trackOffset) || {};
    for (const ax of ['front', 'rear']) {
      if (sid === 'front_kit' && ax !== 'front') continue;
      if (sid === 'rear_kit' && ax !== 'rear') continue;
      out[ax] += Number(to[ax]) || 0;
    }
  }
  return out;
}

function naturalDims(scope) {
  return dimsFromMetrics(getHub(), getTyre(), scope);
}

function sliderValues(scope, key) {
  const nat = naturalDims(scope)[key];
  const cur = S.cfg.wheels[scope][key];
  const arr = key === 'rim' ? STD_RIMS.slice() : key === 'width' ? STD_WIDTHS.slice() : STD_ASPECTS.slice();
  const add = (v) => { if (v != null && !arr.some((x) => Math.abs(x - v) < 0.011)) arr.push(Number(v)); };
  add(nat); add(cur);
  arr.sort((a, b) => a - b);
  return arr;
}

function sliderRow(scope, key, label) {
  const vals = sliderValues(scope, key);
  const cur = S.cfg.wheels[scope][key];
  let idx = 0, best = Infinity;
  vals.forEach((v, i) => { const d = Math.abs(v - cur); if (d < best) { best = d; idx = i; } });
  const pct = vals.length > 1 ? (idx / (vals.length - 1)) * 100 : 0;
  const out = key === 'rim' ? `${fmtNum(vals[idx])}″` : key === 'width' ? `${vals[idx]} mm` : `${fmtAspect(vals[idx])}%`;
  const numVal = key === 'rim' ? fmtNum(cur) : key === 'width' ? Math.round(cur) : fmtAspect(cur);
  const numMin = key === 'rim' ? 15 : key === 'width' ? 205 : 15;
  const numMax = key === 'rim' ? 26 : key === 'width' ? 395 : 65;
  const numStep = key === 'rim' ? 0.5 : key === 'width' ? 1 : 0.5;
  const unit = key === 'rim' ? '″' : key === 'width' ? 'mm' : '%';
  return `<div class="slider-row">
    <div class="slider-lab">${label}</div>
    <input class="slider" type="range" data-scope="${scope}" data-key="${key}" min="0" max="${vals.length - 1}" step="1" value="${idx}" data-values="${vals.join(',')}" style="--fill:${pct}%" />
    <div class="slider-val"><input class="slider-num" type="number" inputmode="decimal" data-num-scope="${scope}" data-num-key="${key}" min="${numMin}" max="${numMax}" step="${numStep}" value="${numVal}" aria-label="${label}" /><em>${unit}</em></div>
  </div>`;
}

function dimsCardHTML(scope) {
  const d = S.cfg.wheels[scope];
  const outer = deriveOuter(d.rim, d.width, d.aspect);
  const nat = naturalDims(scope);
  const wall = d.width * d.aspect / 100;
  return `<div class="dims-card" data-card="${scope}">
    <div class="dims-head"><div class="dims-title">${scope === 'front' ? '前轮' : '后轮'}<span>${scope === 'front' ? 'FRONT AXLE' : 'REAR AXLE'}</span></div><div class="dims-mini" data-dimsmini="${scope}">${tireSpec(d)} · 外径 ${outer.toFixed(2)}″</div></div>
    ${sliderRow(scope, 'rim', '轮毂直径')}
    ${sliderRow(scope, 'width', '胎宽（断面宽）')}
    ${sliderRow(scope, 'aspect', '扁平比')}
    <div class="dims-derived">
      <div><span>轮胎规格</span><b data-spec="${scope}">${tireSpec(d)}</b></div>
      <div><span>轮胎外径（计算）</span><b data-outer="${scope}">${outer.toFixed(2)}″</b></div>
      <div><span>胎壁高度</span><b data-wall="${scope}">${Math.round(wall)} mm</b></div>
    </div>
    <div class="dims-note" data-nat="${scope}">原始未改状态：${tireSpec(nat)} · 外径 ${nat.outer.toFixed(2)}″（轮毂 ${fmtNum(nat.rim)}″ / 扁平比 ${fmtAspect(nat.aspect)}%）。滑块会经过这个原厂刻度，其余按现实规格逐段变化。</div>
  </div>`;
}

function wheelManualRowHTML(label, key, val) {
  const [lo, hi] = WHEEL_MANUAL_BOUNDS[key];
  const v = Math.round(Math.max(lo, Math.min(hi, Number.isFinite(Number(val)) ? Number(val) : 0)));
  const fill = ((v - lo) / (hi - lo)) * 100;
  return `<div class="slider-row" style="margin-top:6px">
          <div class="slider-lab">${label}</div>
          <input class="slider" type="range" data-wm-key="${key}" min="${lo}" max="${hi}" step="5" value="${v}" style="--fill:${fill}%" />
          <div class="slider-val"><input class="slider-num" type="number" inputmode="numeric" data-wm-num="${key}" min="${lo}" max="${hi}" step="5" value="${v}" aria-label="${label}" /><em>mm</em></div>
        </div>`;
}

function wheelManualSummary(wm) {
  return `前 ${fmtSigned(wm.frontX)}/${wm.frontY}/±${wm.frontZ} · 后 ${fmtSigned(wm.rearX)}/${wm.rearY}/±${wm.rearZ} mm`;
}

function wheelManualHTML() {
  const wm = ensureWheelManual();
  const w = S.manifest.wheels;
  const missing = !w.available;
  const en = !!wm.enabled;
  const hint = missing
    ? (en ? '未检测到该车轮位 / 根骨架，已自动开启冗余兼容模式：用下面的前 / 后轴轮位手动安装轮组（左右两侧对称布置）。'
          : '未检测到该车轮位 / 根骨架，轮组未安装：请开启本开关后手动指定前 / 后轴轮位。')
    : '开启后忽略原厂轮位，改用下方手动指定的前 / 后轴轮心位置（左右两侧对称）；轮位会参与自动贴地姿态计算，从而影响车身高度与俯仰 / 侧倾。默认关闭，仅在车辆缺失轮位数据时自动开启。';
  return `<div class="section" data-section="wheelManual">
      <div class="section-head"><div><div class="section-title"><span class="idx">04</span>轮组冗余兼容</div></div><span class="paint-hex">${en ? '已开启' : '关闭'}</span></div>
      <div class="slot-card">
        <div class="switch-row" style="margin-bottom:${en ? '8px' : '0'}" data-toggle>
          <div><div class="switch-label">冗余兼容模式（手动轮位）</div><div class="switch-desc">${hint}</div></div>
          <label class="switch"><input type="checkbox" id="wheelManualToggle" ${en ? 'checked' : ''}/><span class="track"></span></label>
        </div>
        ${en ? `<div class="dims-card" style="margin-top:2px" data-card="wheelManual">
          <div class="dims-head"><div class="dims-title">前轴轮位<span>FRONT AXLE</span></div><button class="link-btn" id="resetWheelManual">恢复默认轮位</button></div>
          ${wheelManualRowHTML('前后位置 X', 'frontX', wm.frontX)}
          ${wheelManualRowHTML('轮心高度 Y', 'frontY', wm.frontY)}
          ${wheelManualRowHTML('半轮距 ±Z', 'frontZ', wm.frontZ)}
          <div class="dims-head" style="margin-top:12px"><div class="dims-title">后轴轮位<span>REAR AXLE</span></div><div class="dims-mini" data-out="wmSummary">${esc(wheelManualSummary(wm))}</div></div>
          ${wheelManualRowHTML('前后位置 X', 'rearX', wm.rearX)}
          ${wheelManualRowHTML('轮心高度 Y', 'rearY', wm.rearY)}
          ${wheelManualRowHTML('半轮距 ±Z', 'rearZ', wm.rearZ)}
          <p class="section-note" style="margin-top:8px">X 正值为车头方向，Y 为轮心高度，±Z 为左右对称的半轮距（左 -Z / 右 +Z，两侧轮组同时放置并共用同一组参数）。修改轮位后会重新计算自动贴地姿态，因此会带动车身高度、俯仰与侧倾变化；轮毂/轮胎规格、避震高度与横向偏移仍然生效。</p>
        </div>` : ''}
      </div>
    </div>`;
}

function wheelsHTML() {
  const m = S.manifest, c = S.cfg, w = m.wheels;
  const wm = ensureWheelManual();
  const wheelMissing = !w.available;
  const wheelHint = wheelMissing
    ? (wm.enabled ? '未检测到该车轮位 / 根骨架，已自动开启轮组冗余兼容模式：请在下方手动设置前后轴轮位来安装轮组（左右两侧对称布置）。'
                  : '未检测到该车轮位 / 根骨架，轮组尚未安装；请开启下方「轮组冗余兼容模式」手动设置轮位。')
    : (wm.enabled ? '已开启轮组冗余兼容模式：当前使用手动指定的轮位，轮位变化会参与自动贴地计算。' : '');
  const wheelBanner = wheelHint ? `<div class="alert info"><div><b>${wheelMissing ? '缺少原厂轮位数据' : '轮组冗余兼容已开启'}</b><br>${esc(wheelHint)}</div></div>` : '';
  const hub = getHub(c), tyre = getTyre(c);
  const hubCards = w.hubs.map((o) => `<button class="wheel-opt ${o.id === c.wheels.hub ? 'active' : ''}" data-hub="${esc(o.id)}" title="${esc(o.label)}"><span class="wo-name">${esc(o.label)}</span><span class="wo-meta">${esc(miniDims(o))}</span><span class="wo-dot"></span></button>`).join('');
  const tyreOpts = w.tyres.map((o) => `<option value="${esc(o.id)}" ${o.id === c.wheels.tyre ? 'selected' : ''}>${esc(o.label)}</option>`).join('');
  const brakeSel = w.brakes.length > 1 ? `<div class="field-row" style="margin-top:10px"><div class="field-label">刹车套件</div><select class="select" id="brakeSel">${w.brakes.map((o) => `<option value="${esc(o.id)}" ${o.id === c.wheels.brake ? 'selected' : ''}>${esc(o.label)}</option>`).join('')}</select></div>` : '';
  const wh = c.wheels;
  return `${wheelBanner}
    <div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">01</span>轮毂</div></div><span class="paint-hex">${w.hubs.length} 款</span></div>
      <div class="wheel-option-grid">${hubCards}</div>
      <p class="section-note" style="margin-top:8px">原厂轮毂来自当前车辆；其余来自 <code>Common/Hub</code>。更换轮毂只改变轮辐造型，轮毂外缘始终按下面的「轮毂直径」缩放。</p>
    </div>
    <div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">02</span>轮胎与刹车</div></div></div>
      <div class="field-row"><div class="field-label">轮胎</div><select class="select" id="tyreSel">${tyreOpts}</select></div>
      ${brakeSel}
      <p class="section-note" style="margin-top:8px">${w.stockTyreIsFallback ? '这台车的 FullStock 没有单独导出轮胎，原厂位默认使用 <code>Common/Tyre</code> 的通用轮胎 0000。' : '原厂轮胎来自当前车辆的 FullStock；通用轮胎来自 <code>Common/Tyre</code>。'}</p>
    </div>
    <div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">03</span>轮毂轮胎规格</div></div><button class="link-btn" id="resetDims">恢复零件原始尺寸</button></div>
      <div class="switch-row" data-toggle>
        <div><div class="switch-label">后轮独立规格（前后配）</div><div class="switch-desc">关闭时后轮跟随前轮；开启后可单独设置后轮的轮毂直径、胎宽与扁平比。</div></div>
        <label class="switch"><input type="checkbox" id="staggerToggle" ${wh.staggered ? 'checked' : ''}/><span class="track"></span></label>
      </div>
      ${dimsCardHTML('front')}
      ${wh.staggered ? dimsCardHTML('rear') : ''}
      <div class="dims-card" style="margin-top:2px">
        <div class="dims-head"><div class="dims-title">刹车盘 / 卡钳<span>BRAKE SCALE</span></div></div>
        <div class="slider-row" style="margin-top:6px"><div class="slider-lab">刹车盘</div><input class="slider" type="range" data-scope="global" data-key="brakeDiscScale" min="0.6" max="1.6" step="0.01" value="${wh.brakeDiscScale == null ? (wh.brakeScale || 1) : wh.brakeDiscScale}" style="--fill:${Math.max(0, Math.min(100, ((((wh.brakeDiscScale == null ? (wh.brakeScale || 1) : wh.brakeDiscScale)) - 0.6) / 1.0) * 100))}%" /><div class="slider-val" data-out="global-brakeDiscScale">${Math.round((wh.brakeDiscScale == null ? (wh.brakeScale || 1) : wh.brakeDiscScale) * 100)}%</div></div>
        <div class="slider-row" style="margin-top:4px"><div class="slider-lab">卡钳</div><input class="slider" type="range" data-scope="global" data-key="brakeCaliperScale" min="0.6" max="1.6" step="0.01" value="${wh.brakeCaliperScale == null ? (wh.brakeScale || 1) : wh.brakeCaliperScale}" style="--fill:${Math.max(0, Math.min(100, ((((wh.brakeCaliperScale == null ? (wh.brakeScale || 1) : wh.brakeCaliperScale)) - 0.6) / 1.0) * 100))}%" /><div class="slider-val" data-out="global-brakeCaliperScale">${Math.round((wh.brakeCaliperScale == null ? (wh.brakeScale || 1) : wh.brakeCaliperScale) * 100)}%</div></div>
        <p class="section-note" style="margin-top:8px">刹车盘与卡钳分别跟随轮毂直径等比缩放，可各自独立微调（100% 为匹配状态）：例如个别车型卡钳偏小或刹车盘偏大时，可单独修正而不影响另一方。</p>
      </div>
      ${offsetCardHTML()}
      ${rideCardHTML()}
      <div class="alert info" style="margin-top:12px"><div><b>胎圈如何保持贴合：</b>每条轮胎都会按所选轮毂重新贴合——胎圈内缘映射到「轮毂直径的一半」，胎面映射到「由 轮毂 + 2 × 胎宽 × 扁平比 算出的外径」，中间胎壁线性重映射。因此调整轮毂直径、胎宽或扁平比时，轮胎始终套在轮毂上，不会脱圈；前后轮各自独立计算，预览与 Blender 使用同一组参数。</div></div>
    </div>
    ${wheelManualHTML()}`;
}

function offsetSummary(hf, hr, bf, br) {
  if (!hf && !hr && !bf && !br) return '轮毂 0 / 0 · 刹车 0 / 0 mm';
  return `轮毂 ${hf > 0 ? '+' : ''}${hf}/${hr > 0 ? '+' : ''}${hr} · 刹车 ${bf > 0 ? '+' : ''}${bf}/${br > 0 ? '+' : ''}${br} mm`;
}

function offsetRowHTML(label, key, val) {
  const v = offsetVal(val);
  const fill = ((v - OFFSET_MIN) / (OFFSET_MAX - OFFSET_MIN)) * 100;
  return `<div class="slider-row" style="margin-top:6px">
          <div class="slider-lab">${label}</div>
          <input class="slider" type="range" data-scope="global" data-key="${key}" min="${OFFSET_MIN}" max="${OFFSET_MAX}" step="5" value="${v}" style="--fill:${fill}%" />
          <div class="slider-val"><input class="slider-num" type="number" inputmode="numeric" data-num-scope="global" data-num-key="${key}" min="${OFFSET_MIN}" max="${OFFSET_MAX}" step="5" value="${v}" aria-label="${label}" /><em>mm</em></div>
        </div>`;
}

function offsetCardHTML() {
  const wh = S.cfg.wheels;
  const hf = offsetVal(wh.hubOffsetFront), hr = offsetVal(wh.hubOffsetRear);
  const bf = offsetVal(wh.brakeOffsetFront), br = offsetVal(wh.brakeOffsetRear);
  const kt = kitTrackOffsets(S.cfg);
  const kf = Math.round(kt.front * 1000), kr = Math.round(kt.rear * 1000);
  const ktTxt = (kf || kr)
    ? `当前前后包围自动跟随轮距：前 ${fmtSigned(kf)} mm · 后 ${fmtSigned(kr)} mm（已叠加在上面的偏移之外）。`
    : '当前前后包围没有检测到轮距变化。';
  return `<div class="dims-card" style="margin-top:2px" data-card="offsets">
        <div class="dims-head"><div class="dims-title">轮距与横向偏移<span>TRACK &amp; OFFSET</span></div><div class="dims-mini" data-out="global-offsetHeader">${offsetSummary(hf, hr, bf, br)}</div></div>
        ${offsetRowHTML('前轮毂偏移', 'hubOffsetFront', hf)}
        ${offsetRowHTML('后轮毂偏移', 'hubOffsetRear', hr)}
        ${offsetRowHTML('前刹车偏移', 'brakeOffsetFront', bf)}
        ${offsetRowHTML('后刹车偏移', 'brakeOffsetRear', br)}
        <p class="section-note" style="margin-top:8px">正值向外加宽轮距、负值向内；轮毂和轮胎一起移动，刹车盘和卡钳一起移动（两组互不影响），用于解决换装深唇/大 ET 轮毂后与卡钳穿模或轮距不齐。${ktTxt}</p>
      </div>`;
}

function rideSummary(rf, rr) {
  if (!rf && !rr) return '原厂 0 / 0 mm';
  return `前 ${rf > 0 ? '+' : ''}${rf} · 后 ${rr > 0 ? '+' : ''}${rr} mm`;
}

function rideRowHTML(label, key, val) {
  const v = Math.max(-80, Math.min(80, Math.round(Number(val) || 0)));
  const fill = ((v + 80) / 160) * 100;
  return `<div class="slider-row" style="margin-top:6px">
          <div class="slider-lab">${label}</div>
          <input class="slider" type="range" data-scope="global" data-key="${key}" min="-80" max="80" step="5" value="${v}" style="--fill:${fill}%" />
          <div class="slider-val"><input class="slider-num" type="number" inputmode="numeric" data-num-scope="global" data-num-key="${key}" min="-80" max="80" step="5" value="${v}" aria-label="${label}" /><em>mm</em></div>
        </div>`;
}

function rideCardHTML() {
  const wh = S.cfg.wheels;
  const rf = Math.max(-80, Math.min(80, Math.round(Number(wh.rideHeightFront) || 0)));
  const rr = Math.max(-80, Math.min(80, Math.round(Number(wh.rideHeightRear) || 0)));
  const gp = wh.groundPlace !== false;
  return `<div class="dims-card" style="margin-top:2px" data-card="stance">
        <div class="dims-head"><div class="dims-title">车身姿态<span>RIDE HEIGHT</span></div><div class="dims-mini" data-out="global-rideHeader">${rideSummary(rf, rr)}</div></div>
        ${rideRowHTML('前避震高度', 'rideHeightFront', rf)}
        ${rideRowHTML('后避震高度', 'rideHeightRear', rr)}
        <div class="switch-row" style="margin-top:8px" data-toggle>
          <div><div class="switch-label">自动贴地</div><div class="switch-desc">开启：按四个轮胎的实际外径把整车自然摆到地面——轮胎都贴地，换大后轮会抬起车尾、前后避震不同会自然俯仰/侧倾。关闭：按原厂轮胎尺寸摆放（不随轮胎缩放改变车身姿态），缩放后的轮胎会相对地面下陷或悬空。两种模式下避震高度都生效。</div></div>
          <label class="switch"><input type="checkbox" id="groundToggle" ${gp ? 'checked' : ''}/><span class="track"></span></label>
        </div>
        <p class="section-note" style="margin-top:8px">避震高度以原厂为 0 mm，前后可独立调：负值降低该轴车身、正值升高该轴车身（改变的是轮毂安装位相对车身的竖直位置）。自动贴地开启时车轮始终落地，车身随避震升降/俯仰。</p>
      </div>`;
}

/* ---------- redundant / manual mount UI ---------- */
function adjBounds(scope, key) {
  if (key === 'scale' || key === 'sx' || key === 'sy' || key === 'sz') return [20, 300];
  if (key === 'rx' || key === 'ry' || key === 'rz') return [-180, 180];
  const isUgScope = scope === 'underglow' || /^ug[A-Z]/.test(scope || '');
  const isPort = /^exPort:/.test(scope || '');
  const lim = scope === 'spoiler' ? 1200 : (scope === 'lightHead' || scope === 'lightTail') ? 1000 : (isUgScope || scope === 'exhaust' || isPort) ? 1500 : 400;
  return [-lim, lim];
}

function adjRowHTML(scope, adj, key, label) {
  const isPct = key === 'scale' || key === 'sx' || key === 'sy' || key === 'sz';
  const [lo, hi] = adjBounds(scope, key);
  const raw = isPct
    ? (Number.isFinite(Number(adj[key])) ? Number(adj[key]) * 100 : 100)
    : (Number.isFinite(Number(adj[key])) ? Number(adj[key]) : 0);
  const v = Math.round(Math.max(lo, Math.min(hi, raw)));
  const fill = ((v - lo) / (hi - lo)) * 100;
  const unit = isPct ? '%' : (key[0] === 'r' ? '°' : 'mm');
  const step = isPct ? 1 : (key[0] === 'r' ? 1 : (scope === 'spoiler' || scope === 'underglow' || scope === 'exhaust' || /^exPort:/.test(scope || '') ? 10 : 5));
  return `<div class="slider-row" style="margin-top:6px">
          <div class="slider-lab">${label}</div>
          <input class="slider" type="range" data-adj-scope="${scope}" data-adj-key="${key}" min="${lo}" max="${hi}" step="${step}" value="${v}" style="--fill:${fill}%" />
          <div class="slider-val"><input class="slider-num" type="number" inputmode="numeric" data-adj-scope="${scope}" data-adj-num="${key}" min="${lo}" max="${hi}" step="${step}" value="${v}" aria-label="${label}" /><em>${unit}</em></div>
        </div>`;
}

function plateAdjHTML(side) {
  const pl = ensurePlatesCfg();
  const adj = side === 'front' ? pl.frontAdj : pl.rearAdj;
  const scope = side === 'front' ? 'plateFront' : 'plateRear';
  return `<div class="dims-card" style="margin-top:8px">
        <div class="dims-head"><div class="dims-title">${side === 'front' ? '前车牌手动调整' : '后车牌手动调整'}<span>${side === 'front' ? 'FRONT PLATE' : 'REAR PLATE'}</span></div></div>
        ${adjRowHTML(scope, adj, 'dx', '前后偏移 X')}
        ${adjRowHTML(scope, adj, 'dy', '上下偏移 Y')}
        ${adjRowHTML(scope, adj, 'dz', '左右偏移 Z')}
        ${adjRowHTML(scope, adj, 'rx', '旋转 X（俯仰）')}
        ${adjRowHTML(scope, adj, 'ry', '旋转 Y（偏航）')}
        ${adjRowHTML(scope, adj, 'rz', '旋转 Z（横滚）')}
        ${adjRowHTML(scope, adj, 'scale', '整体缩放')}
      </div>`;
}

function spoilerAdjHTML(acc) {
  const sa = ensureSpoilerAdj();
  const note = acc.spoilerMissing
    ? '未检测到当前后包围的 <code>Spoiler</code> 安装位，已自动开启冗余兼容模式：选择通用尾翼后会按车尾甲板估算位置安装，可在下方手动微调。'
    : (acc.spoilerFixed
      ? '检测到预设 <code>Spoiler</code> 安装位异常（过于靠前/埋入车身），已按车尾甲板自动校正；仍可开启冗余兼容手动微调。'
      : '预设安装位可正常读取。需要修正尾翼姿态或手动安装时，可开启冗余兼容模式。');
  return `<div class="dims-card" style="margin-top:8px" data-card="spoilerAdj">
        <div class="switch-row" style="margin-bottom:${sa.enabled ? '8px' : '0'}" data-toggle>
          <div><div class="switch-label">尾翼冗余兼容模式（手动调整安装位）</div><div class="switch-desc">${note}</div></div>
          <label class="switch"><input type="checkbox" id="spoilerRedundantToggle" ${sa.enabled ? 'checked' : ''}/><span class="track"></span></label>
        </div>
        ${sa.enabled ? `
        <div class="dims-head"><div class="dims-title">尾翼位置 / 旋转 / 缩放<span>SPOILER MOUNT</span></div><button class="link-btn" id="resetSpoilerAdj">复位调整</button></div>
        ${adjRowHTML('spoiler', sa, 'dx', '前后偏移 X')}
        ${adjRowHTML('spoiler', sa, 'dy', '上下偏移 Y')}
        ${adjRowHTML('spoiler', sa, 'dz', '左右偏移 Z')}
        ${adjRowHTML('spoiler', sa, 'rx', '旋转 X（俯仰）')}
        ${adjRowHTML('spoiler', sa, 'ry', '旋转 Y（偏航）')}
        ${adjRowHTML('spoiler', sa, 'rz', '旋转 Z（横滚）')}
        ${adjRowHTML('spoiler', sa, 'scale', '整体缩放')}
        <p class="section-note" style="margin-top:8px">偏移相对当前安装位（预设 Socket 或估算甲板锚点，单位 mm），旋转按世界轴俯仰/偏航/横滚（度），缩放围绕安装原点；调整同时作用于通用尾翼与按后包围安装位挂载的尾翼。</p>` : ''}
      </div>`;
}

function presetsHTML() {
  const list = S.presets;
  const items = list.length ? list.map((p) => `<div class="preset-item ${p.id === S.presetId ? 'active' : ''}">
      <div class="preset-top"><div class="preset-name">${esc(p.name)}${p.id === S.defaultPresetId ? ' <span class="preset-default-badge">默认</span>' : ''}</div><div class="preset-time">${esc((p.savedAt || '').replace('T', ' ').slice(5, 16))}</div></div>
      <div class="preset-summary">${esc(p.summary || '原厂状态')}</div>
      <div class="preset-actions"><button class="btn small primary" data-load="${esc(p.id)}">载入配装</button><button class="btn small dark" data-default="${esc(p.id)}" title="设为默认后，下次加载这台车时会自动读取该配装">${p.id === S.defaultPresetId ? '取消默认' : '设为默认'}</button><button class="btn small danger" data-del="${esc(p.id)}">删除</button></div>
    </div>`).join('') : `<div class="empty-state"><b>还没有保存的配装</b>调整好套件、轮毂和尺寸后，在上面起个名字保存吧。<br>配装会按车辆分别存放，随时可以切换回来。</div>`;
  return `
    <div class="save-box">
      <span class="field-label">保存当前配装</span>
      <input class="text-input" id="presetName" maxlength="40" placeholder="例如：街道战斗风 / 赛化宽体" value="${esc(S.presetName || '')}" />
      <div class="save-actions">
        <button class="btn primary small" id="btnSavePreset" style="flex:1">保存配装</button>
        <button class="btn dark small" id="btnDownloadPreset" title="把当前配装下载为 JSON 文件">导出 JSON</button>
        <button class="btn dark small" id="btnImportPreset" title="从 JSON 文件导入配装">导入</button>
      </div>
      <p class="section-note" style="margin-top:8px">配装保存在本工具 <code>configs/</code> 目录。同名保存会覆盖旧存档；导出的 JSON 可发给别人或在其他电脑导入。</p>
    </div>
    <div class="section no-collapse">
      <div class="section-head"><div><div class="section-title"><span class="idx">SAVED BUILDS</span>${esc(S.manifest.car.name)} 的配装</div><span class="paint-hex">${list.length} 个</span></div></div>
      ${items}
      <p class="section-note" style="margin-top:8px">每套配装右侧的「设为默认」会把该存档标记为这台车的默认配装：下次切换到这台车或刷新页面时会自动读取它（同时只能有一套默认配装，可随时取消）。</p>
    </div>`;
}

/* ==========================================================================
   Interactions
   ========================================================================== */
function showManifestState() {
  updateTopbar();
  renderCarList();
  renderPanel();
  updateMeta();
}

async function rebuildAndUpdate(frame = false) {
  if (!S.manifest) return;
  const seq = ++S.rebuildSeq;
  const m = S.manifest, cfg = clone(S.cfg);
  const res = await S.viewer.rebuild(m, cfg, { frame });
  if (seq !== S.rebuildSeq || !res) return;
  updateMeta({ tris: res.tris, parts: res.parts, meshes: res.meshes });
}

function scheduleRebuild() {
  clearTimeout(S.rebuildTimer);
  S.rebuildTimer = setTimeout(() => { rebuildAndUpdate(false); }, 30);
}

function setPaintLive(hex) {
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) return;
  const paints = ensurePaintsCfg();
  const primary = Object.keys(paints)[0];
  paints[primary].color = hex.toLowerCase();
  S.cfg.paint = hex.toLowerCase();
  S.presetId = null;
  S.viewer.setPaints(paints, S.cfg.paint);
  S.viewer.setPaint(S.cfg.paint);
  updateMeta();
  const hexEl = $('.paint-hex'); if (hexEl && S.tab === 'parts') hexEl.textContent = S.cfg.paint.toUpperCase();
  $$('.swatch[data-paint]').forEach((s) => s.classList.toggle('active', s.dataset.paint.toLowerCase() === S.cfg.paint));
  const zoneEl = document.querySelector(`[data-paint-zone="${CSS.escape(primary)}"] .cfg-color-btn`);
  if (zoneEl) { zoneEl.style.background = hex; const inp = zoneEl.querySelector('input[type="color"]'); if (inp) inp.value = hex; }
  const sum = summarize();
  $('#stageBuildTag').textContent = sum.isStock ? '原厂状态' : `已改装 · ${sum.changes.length} 项变更`;
  if (S.tab === 'parts') $$('.kit-btn').forEach((b) => { if (b.dataset.kit === '__stock') b.classList.toggle('active', sum.isStock); });
}

/* ---------- new configurator live handlers ---------- */
function getPath(obj, path) { return path.split('.').reduce((o, k) => (o == null ? o : o[k]), obj); }
function setPath(obj, path, val) { const ks = path.split('.'); let o = obj; for (let i = 0; i < ks.length - 1; i++) o = o[ks[i]]; o[ks[ks.length - 1]] = val; }

function onCfgColorInput(inp) {
  const path = inp.dataset.cfgColor;
  const hex = hexOr(inp.value, '#ffffff');
  ensureAllCfg();
  setPath(S.cfg, path, hex);
  const wrap = inp.closest('.cfg-color-btn'); if (wrap) wrap.style.background = hex;
  if (path.startsWith('paints.')) {
    ensurePaintsCfg();
    if (path === 'paints.' + Object.keys(S.cfg.paints)[0] + '.color') S.cfg.paint = hex;
    S.viewer.setPaints(S.cfg.paints, S.cfg.paint);
    S.viewer.setPaint(S.cfg.paint);
  } else if (path.startsWith('carbonTile.')) {
    ensureCarbonCfg();
    if (S.viewer) { S.viewer.carbonTileCfg = S.cfg.carbonTile; }
    clearTimeout(S._carbonTimer);
    S._carbonTimer = setTimeout(() => { if (S.viewer) S.viewer.refreshCarbonMaterials(); }, 120);
  } else if (path.startsWith('lights.') || path === 'underglow.color' || path === 'exhaust.color') {
    ensureLightsCfg(); ensureUnderglowCfg(); ensureExhaustCfg();
    if (path === 'underglow.color' && S.cfg.underglow.installed) S.scene.lights.underglow = true;
    if (path === 'underglow.color' || S.scene.lights.underglow) ensureUnderglowCfg();
    S.viewer.syncLighting(S.cfg, S.scene.lights);
  }
  updateMeta();
  S.presetId = null;
}

function onPaintRangeInput(inp) {
  const zn = inp.dataset.zone, field = inp.dataset.paintRange;
  const v = Math.round(parseFloat(inp.value) * 100) / 100;
  ensurePaintsCfg(); S.cfg.paints[zn][field] = v;
  inp.style.setProperty('--fill', ((v - Number(inp.min)) / (Number(inp.max) - Number(inp.min)) * 100) + '%');
  const out = document.querySelector(`[data-paint-val="${field}"][data-zone="${CSS.escape(zn)}"]`);
  if (out) out.textContent = v.toFixed(2);
  S.viewer.setPaints(S.cfg.paints, S.cfg.paint);
  S.presetId = null;
  updateMeta();
}

function onCfgRangeInput(inp) {
  const path = inp.dataset.cfgRange;
  const v = parseFloat(inp.value);
  ensureAllCfg();
  setPath(S.cfg, path, v);
  inp.style.setProperty('--fill', ((v - Number(inp.min)) / (Number(inp.max) - Number(inp.min)) * 100) + '%');
  const out = document.querySelector(`[data-cfg-val="${path}"]`);
  if (out) {
    if (path === 'underglow.brightness') out.textContent = `${v.toFixed(2)}×`;
    else if (path === 'lights.beam.source') out.textContent = `${Math.round(v)} mm`;
    else if (path === 'lights.beam.ratio') out.textContent = `${Math.round(v * 100)}%`;
    else if (path === 'lights.beam.angle') out.textContent = `${Math.round(v)}°`;
    else out.textContent = String(v);
  }
  S.viewer.syncLighting(S.cfg, S.scene.lights);
  S.presetId = null;
  updateMeta();
}

function onCarbonInput(inp) {
  const mn = inp.dataset.carbonMat;
  const field = inp.dataset.carbonRange || 'tiles';
  ensureCarbonCfg();
  if (!S.cfg.carbonTile[mn]) return;
  if (field === 'tiles') {
    const v = Math.max(1, Math.min(128, Math.round(Number(inp.value) || 1)));
    S.cfg.carbonTile[mn].tiles = v;
    inp.style.setProperty('--fill', ((v - 1) / 127 * 100) + '%');
    const out = document.querySelector(`[data-carbon-val="tiles"][data-carbon-mat="${CSS.escape(mn)}"]`);
    if (out) out.textContent = `${v} × ${v}`;
  }
  S.presetId = null; updateMeta();
  if (S.viewer) { S.viewer.carbonTileCfg = S.cfg.carbonTile; }
  clearTimeout(S._carbonTimer);
  S._carbonTimer = setTimeout(() => { if (S.viewer) S.viewer.refreshCarbonMaterials(); }, 120);
}

function onAlphaRangeInput(inp) {
  const mn = inp.dataset.alphaMat, field = inp.dataset.alphaRange;
  const v = Math.max(1, Math.min(64, Math.round(Number(inp.value) || 1)));
  ensureAlphaCfg(); S.cfg.alphaTile[mn][field] = v;
  inp.style.setProperty('--fill', ((v - 1) / 63 * 100) + '%');
  const out = document.querySelector(`[data-alpha-val="${field}"][data-alpha-mat="${CSS.escape(mn)}"]`);
  if (out) out.textContent = `${v} × ${v}`;
  S.presetId = null; updateMeta();
  S.viewer.alphaTileCfg = S.cfg.alphaTile;
  clearTimeout(S._alphaTimer);
  S._alphaTimer = setTimeout(() => { S.viewer.refreshAlphaMaterials(); }, 120);
}

function setGlassColorLive(key, hex) {
  const h = normGlassColor(hex);
  if (!h || !GLASS_KEYS.includes(key)) return;
  if (!S.cfg.glassColors) S.cfg.glassColors = { front: null, rear: null, window: null };
  S.cfg.glassColors[key] = h;
  S.presetId = null;
  const state = $(`[data-glass-state="${key}"]`); if (state) state.textContent = `自定义 ${h.toUpperCase()}`;
  const pick = $(`input.glass-picker[data-glass="${key}"]`);
  if (pick) { pick.value = h; const wrap = pick.closest('.paint-picker'); if (wrap) wrap.style.background = h; }
  const rb = $('#resetGlassColors'); if (rb) rb.disabled = false;
  updateMeta();
  // Native colour pickers fire ``input`` continuously while dragging.  Debounce so only the
  // settled colour requests a freshly masked tint, instead of queueing dozens of bakes.
  clearTimeout(S._glassTimer);
  S._glassTimer = setTimeout(() => {
    if (S.viewer) S.viewer.refreshGlassColors(S.cfg.glassColors);
  }, 45);
}

function resetGlassColors() {
  if (!S.cfg.glassColors) S.cfg.glassColors = { front: null, rear: null, window: null };
  for (const k of GLASS_KEYS) S.cfg.glassColors[k] = null;
  S.presetId = null;
  clearTimeout(S._glassTimer);
  S.viewer.refreshGlassColors(S.cfg.glassColors);
  renderPanel(); updateMeta();
  toast('已恢复默认玻璃颜色');
}

function applyKit(kitId) {
  const m = S.manifest;
  if (kitId === '__stock') {
    S.cfg = clone(m.defaultConfig);
  } else {
    const kit = m.kits.find((k) => k.id === kitId);
    if (!kit) return;
    const next = clone(S.cfg);
    next.parts = clone(m.defaultConfig.parts);
    for (const [slot, oid] of Object.entries(kit.parts)) next.parts[slot] = oid;
    const dw = m.defaultConfig.wheels;
    next.wheels.hub = (kit.wheels && kit.wheels.hub) || dw.hub;
    next.wheels.tyre = (kit.wheels && kit.wheels.tyre) || dw.tyre;
    next.wheels.brake = (kit.wheels && kit.wheels.brake) || dw.brake;
    setDimsFromParts(next);
    S.cfg = next;
  }
  S.presetId = null;
  ensureAllCfg();
  S.viewer.setPaints(S.cfg.paints, S.cfg.paint);
  S.viewer.setPaint(S.cfg.paint);
  showManifestState();
  rebuildAndUpdate(false);
}

function sliderValueText(key, v) {
  if (key === 'rim') return `${fmtNum(v)}″`;
  if (key === 'width') return `${Math.round(v)} mm`;
  return `${fmtAspect(v)}%`;
}

function refreshDimsCard(scope) {
  const d = S.cfg.wheels[scope];
  const outer = deriveOuter(d.rim, d.width, d.aspect);
  const set = (sel, txt) => { const el = $(sel); if (el) el.textContent = txt; };
  set(`[data-dimsmini="${scope}"]`, `${tireSpec(d)} · 外径 ${outer.toFixed(2)}″`);
  set(`[data-spec="${scope}"]`, tireSpec(d));
  set(`[data-outer="${scope}"]`, `${outer.toFixed(2)}″`);
  set(`[data-wall="${scope}"]`, `${Math.round(d.width * d.aspect / 100)} mm`);
}

function adjTarget(scope) {
  if (scope === 'spoiler') return ensureSpoilerAdj();
  if (scope === 'lightHead') return ensureLightsCfg().head;
  if (scope === 'lightTail') return ensureLightsCfg().tail;
  if (scope === 'underglow') return ensureUnderglowCfg();
  if (/^ug(Front|Rear|Left|Right)$/.test(scope || '')) {
    const zn = scope[2].toLowerCase() + scope.slice(3);
    const ug = ensureUnderglowCfg();
    ug.zoneAdj = ug.zoneAdj || normZoneAdj({});
    return ug.zoneAdj[zn];
  }
  if (scope === 'exhaust') return ensureExhaustCfg();
  if (/^exPort:/.test(scope || '')) {
    const ex = ensureExhaustCfg();
    return (ex.ports || []).find((x) => x.id === scope.slice(7)) || null;
  }
  const p = ensurePlatesCfg();
  if (scope === 'plateFront') return p.frontAdj;
  if (scope === 'plateRear') return p.rearAdj;
  return null;
}

function applyAdjValue(scope, key, uiVal) {
  const [lo, hi] = adjBounds(scope, key);
  const v = Math.round(Math.max(lo, Math.min(hi, Number(uiVal) || 0)));
  const target = adjTarget(scope);
  if (!target) return null;
  target[key] = (key === 'scale' || key === 'sx' || key === 'sy' || key === 'sz')
    ? Math.round((v / 100) * 1000) / 1000 : v;
  S.presetId = null;
  return v;
}

function syncAdjRow(inp, v) {
  const row = inp.closest('.slider-row'); if (!row) return;
  row.querySelectorAll('[data-adj-key],[data-adj-num]').forEach((el) => {
    if (el !== inp) el.value = v;
    if (el.classList.contains('slider')) {
      const lo = Number(el.min), hi = Number(el.max);
      el.style.setProperty('--fill', (((v - lo) / Math.max(1e-6, hi - lo)) * 100) + '%');
    }
  });
}

function onAdjSlider(inp) {
  const v = applyAdjValue(inp.dataset.adjScope, inp.dataset.adjKey, inp.value);
  if (v === null) return;
  syncAdjRow(inp, v);
  updateMeta();
  scheduleRebuild();
}

function onAdjNumber(inp) {
  const v = applyAdjValue(inp.dataset.adjScope, inp.dataset.adjNum, inp.value);
  if (v === null) return;
  syncAdjRow(inp, v);
  renderPanel(); updateMeta(); rebuildAndUpdate(false);
}

function applyWmValue(key, uiVal) {
  const [lo, hi] = WHEEL_MANUAL_BOUNDS[key];
  const v = Math.round(Math.max(lo, Math.min(hi, Number(uiVal) || 0)));
  const wm = ensureWheelManual(); if (!wm) return null;
  wm[key] = v; wm.enabled = true; S.presetId = null;
  return v;
}

function syncWmRow(inp, v) {
  const row = inp.closest('.slider-row'); if (!row) return;
  row.querySelectorAll('[data-wm-key],[data-wm-num]').forEach((el) => {
    if (el !== inp) el.value = v;
    if (el.classList.contains('slider')) {
      const lo = Number(el.min), hi = Number(el.max);
      el.style.setProperty('--fill', (((v - lo) / Math.max(1e-6, hi - lo)) * 100) + '%');
    }
  });
  const sum = $('[data-out="wmSummary"]');
  if (sum) sum.textContent = wheelManualSummary(ensureWheelManual());
}

function onWmSlider(inp) {
  const v = applyWmValue(inp.dataset.wmKey, inp.value);
  if (v === null) return;
  syncWmRow(inp, v);
  updateMeta();
  scheduleRebuild();
}

function onWmNumber(inp) {
  const v = applyWmValue(inp.dataset.wmNum, inp.value);
  if (v === null) return;
  syncWmRow(inp, v);
  renderPanel(); updateMeta(); rebuildAndUpdate(false);
}

function onSliderInput(e) {
  const inp = e.target;
  if (!inp.matches || !inp.matches('input.slider')) return;
  const scope = inp.dataset.scope, key = inp.dataset.key;
  const w = S.cfg.wheels;
  if (scope === 'global') {
    if (key === 'rideHeightFront' || key === 'rideHeightRear') {
      const nv = Math.max(-80, Math.min(80, Math.round(parseFloat(inp.value) || 0)));
      w[key] = nv;
      inp.style.setProperty('--fill', (((nv + 80) / 160) * 100) + '%');
      const hdr = $('[data-out="global-rideHeader"]');
      if (hdr) hdr.textContent = rideSummary(Math.round(Number(w.rideHeightFront) || 0), Math.round(Number(w.rideHeightRear) || 0));
      const rn = $(`input.slider-num[data-num-key="${key}"]`); if (rn && document.activeElement !== rn) rn.value = nv;
      S.presetId = null;
      updateMeta();
      scheduleRebuild();
      return;
    }
    if (OFFSET_KEYS.includes(key)) {
      const nv = offsetVal(parseFloat(inp.value) || 0);
      w[key] = nv;
      inp.style.setProperty('--fill', (((nv - OFFSET_MIN) / (OFFSET_MAX - OFFSET_MIN)) * 100) + '%');
      const hdr = $('[data-out="global-offsetHeader"]');
      if (hdr) hdr.textContent = offsetSummary(offsetVal(w.hubOffsetFront), offsetVal(w.hubOffsetRear), offsetVal(w.brakeOffsetFront), offsetVal(w.brakeOffsetRear));
      const rn = $(`input.slider-num[data-num-key="${key}"]`); if (rn && document.activeElement !== rn) rn.value = nv;
      S.presetId = null;
      updateMeta();
      scheduleRebuild();
      return;
    }
    if (key === 'brakeDiscScale' || key === 'brakeCaliperScale') {
      const bv = Math.round(Math.max(0.6, Math.min(1.6, parseFloat(inp.value) || 1)) * 100) / 100;
      w[key] = bv;
      inp.style.setProperty('--fill', Math.max(0, Math.min(100, ((bv - 0.6) / 1.0) * 100)) + '%');
      const bo = $(`[data-out="global-${key}"]`); if (bo) bo.textContent = Math.round(bv * 100) + '%';
      const rowVal = inp.closest('.slider-row') ? inp.closest('.slider-row').querySelector('.slider-val') : null;
      if (rowVal) rowVal.textContent = Math.round(bv * 100) + '%';
      S.presetId = null;
      updateMeta();
      scheduleRebuild();
      return;
    }
    w.brakeScale = Math.round(parseFloat(inp.value) * 100) / 100;
    inp.style.setProperty('--fill', Math.max(0, Math.min(100, ((w.brakeScale - 0.8) / 0.55) * 100)) + '%');
    const bo = $('[data-out="global-brakeScale"]'); if (bo) bo.textContent = Math.round(w.brakeScale * 100) + '%';
    S.presetId = null;
    updateMeta();
    scheduleRebuild();
    return;
  }
  const vals = (inp.dataset.values || '').split(',').map(Number);
  const idx = Math.max(0, Math.min(vals.length - 1, parseInt(inp.value, 10) || 0));
  const v = vals[idx];
  const d = w[scope];
  d[key] = key === 'width' ? Math.round(v) : v;
  d.outer = deriveOuter(d.rim, d.width, d.aspect);
  if (!w.staggered) w.rear = clone(w.front);
  inp.style.setProperty('--fill', (vals.length > 1 ? (idx / (vals.length - 1)) * 100 : 0) + '%');
  const out = $(`[data-out="${scope}-${key}"]`);
  if (out) out.textContent = sliderValueText(key, d[key]);
  refreshDimsCard(scope);
  S.presetId = null;
  updateMeta();
  scheduleRebuild();
}

function resetDims() {
  setDimsFromParts(S.cfg);
  renderPanel();
  updateMeta();
  rebuildAndUpdate(false);
  toast('已恢复为当前轮毂/轮胎的原始尺寸');
}

async function onPanelClick(e) {
  const t = e.target;
  const secBtn = t.closest && t.closest('[data-sec-toggle]');
  if (secBtn) {
    const key = secBtn.dataset.secToggle;
    S.secOpen = S.secOpen || {};
    S.secOpen[key] = !S.secOpen[key];
    const sec = secBtn.closest('.section');
    const open = !!S.secOpen[key];
    if (sec) sec.classList.toggle('sec-collapsed', !open);
    secBtn.title = open ? '收起该分组' : '展开该分组';
    secBtn.innerHTML = `<span class="sec-toggle-ico">${open ? '▾' : '▸'}</span>${open ? '收起' : '展开'}`;
    return;
  }
  if (t.closest('#resetGlassColors')) { resetGlassColors(); return; }
  if (t.closest('[data-reset-paints]')) {
    const dc = S.manifest.defaultConfig;
    S.cfg.paints = clone(dc.paints || {}); S.cfg.paint = dc.paint;
    S.presetId = null;
    S.viewer.setPaints(S.cfg.paints, S.cfg.paint); S.viewer.setPaint(S.cfg.paint);
    renderPanel(); updateMeta(); toast('车漆已恢复默认'); return;
  }
  if (t.closest('[data-reset-beam]')) {
    const lc = ensureLightsCfg();
    lc.beam = Object.assign({}, LIGHT_BEAM_DEFAULTS);
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.closest('[data-reset-light]')) {
    const k = t.closest('[data-reset-light]').dataset.resetLight;
    const lc = ensureLightsCfg();
    const dfl = ((S.manifest.defaultConfig || {}).lights || {})[k] || {};
    lc[k] = { color: hexOr(dfl.color, k === 'tail' ? '#ff2a1a' : '#f4f7ff'), redundant: typeof dfl.redundant === 'boolean' ? dfl.redundant : false, ...normLightAdj(dfl, 1500) };
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.closest('[data-reset-lights-simple]')) {
    const lc = ensureLightsCfg();
    lc.reverse = { color: '#ffffff' }; lc.interior = { color: '#ffd8a8', invert: true };
    S.presetId = null; S.viewer.syncLighting(S.cfg, S.scene.lights); renderPanel(); updateMeta(); return;
  }
  if (t.closest('[data-reset-underglow]')) {
    const du = ((S.manifest.defaultConfig || {}).underglow) || {};
    const base = { installed: !!du.installed, zones: Object.assign({ front: true, rear: true, left: true, right: true }, du.zones || {}), color: hexOr(du.color, '#19e3ff'), brightness: Number(du.brightness) || 1, redundant: du.redundant !== false, ...normT3(du, 2000), zoneAdj: normZoneAdj(du.zoneAdj || {}) };
    if (!base.installed) { S.scene.lights.underglow = false; saveJson('nfs_garage_scene', S.scene); }
    S.cfg.underglow = base; S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.closest('[data-reset-ug-zone]')) {
    const zk = t.closest('[data-reset-ug-zone]').dataset.resetUgZone;
    const ug = ensureUnderglowCfg();
    ug.zoneAdj[zk] = normT3({}, 2000);
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    return;
  }
  if (t.closest('[data-exhaust-add]')) {
    const info = lightFixtureInfo(S.cfg);
    const ex = ensureExhaustCfg();  // ensure after lightFixtureInfo (which re-initialises cfg objects)
    if ((ex.ports || []).length >= 64) { toast('排气口槽位已达上限（64 个）', 'err'); return; }
    ex.ports = ex.ports || [];
    ex.ports.push(newExhaustPort());
    ex.installed = true;
    if (info.sources.exhaust === 'missing') ex.redundant = true;
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    toast(`已添加排气口 ${ex.ports.length}（在车尾基准点，可调位置 / 方向）`, 'ok');
    return;
  }
  const exDel = t.closest('[data-exhaust-del]');
  if (exDel) {
    const ex = ensureExhaustCfg();
    ex.ports = (ex.ports || []).filter((p) => p.id !== exDel.dataset.exhaustDel);
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  const exRstP = t.closest('[data-exhaust-reset-port]');
  if (exRstP) {
    const ex = ensureExhaustCfg();
    const pt = (ex.ports || []).find((p) => p.id === exRstP.dataset.exhaustResetPort);
    if (pt) Object.assign(pt, normT3({}, 2000));
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta(); return;
  }
  if (t.closest('[data-exhaust-clear-ports]')) {
    const ex = ensureExhaustCfg();
    ex.ports = [];
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    toast('已清空自定义排气口，恢复默认排气位置');
    return;
  }
  if (t.closest('[data-reset-exhaust]')) {
    const de = ((S.manifest.defaultConfig || {}).exhaust) || {};
    S.cfg.exhaust = { installed: !!de.installed, color: hexOr(de.color, '#ff7a1a'), redundant: de.redundant !== false, ...normT3(de, 2000), ports: [] };
    S.presetId = null;
    if (!S.cfg.exhaust.installed) { S.engineOn = false; S.viewer.setEngine(false); }
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.closest('[data-reset-carbon]')) {
    const mn = t.closest('[data-reset-carbon]').dataset.resetCarbon;
    const meta = (S.manifest.carbonTileMats || []).find((x) => x.mat === mn) || {};
    const dm = ((S.manifest.defaultConfig || {}).carbonTile || {})[mn] || {};
    ensureCarbonCfg();
    S.cfg.carbonTile[mn] = {
      enabled: true,
      tiles: Number(dm.tiles || meta.tiles || 11),
      texSize: Number(dm.texSize || meta.texSize || 1024),
      uv: Number(dm.uv != null ? dm.uv : (meta.uv != null ? meta.uv : 2)),
      color1: hexOr(dm.color1, hexOr(meta.color1, '#575757')),
      color2: hexOr(dm.color2, hexOr(meta.color2, '#424242')),
      finish: CARBON_FINISH_DEFAULTS[dm.finish] ? dm.finish : (CARBON_FINISH_DEFAULTS[meta.finish] ? meta.finish : 'gloss'),
      weave: CARBON_WEAVE_LABELS[dm.weave] ? dm.weave : (CARBON_WEAVE_LABELS[meta.weave] ? meta.weave : (CARBON_FINISH_DEFAULTS[(dm.finish || meta.finish)] ? (dm.finish || meta.finish) : 'gloss') === 'matte' ? 'matte' : ((dm.finish || meta.finish) === 'satin' ? 'carbon2' : 'carbon1')),
    };
    S.presetId = null;
    if (S.viewer) { S.viewer.carbonTileCfg = S.cfg.carbonTile; S.viewer.refreshCarbonMaterials(); }
    renderPanel(); updateMeta(); return;
  }
  if (t.closest('[data-reset-alpha]')) {
    const mn = t.closest('[data-reset-alpha]').dataset.resetAlpha;
    const mats = (S.manifest.alphaTileMats || []);
    const meta = mats.find((x) => x.mat === mn) || {};
    ensureAlphaCfg();
    S.cfg.alphaTile[mn] = { enabled: true, tiles: 16, size: 1024, uv: Number(meta.uv) || 0 };
    S.presetId = null;
    S.viewer.alphaTileCfg = S.cfg.alphaTile;
    S.viewer.refreshAlphaMaterials();
    renderPanel(); updateMeta(); return;
  }
  if (t.closest('#resetLightAdj_head') || t.closest('#resetLightAdj_tail')) {
    const lc = ensureLightsCfg();
    const k = t.closest('#resetLightAdj_head') ? 'head' : 'tail';
    Object.assign(lc[k], normLightAdj({}, 1500));
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  if (t.closest('#resetUnderglowAdj')) {
    const ug = ensureUnderglowCfg();
    Object.assign(ug, normT3({}, 2000));
    ug.zoneAdj = normZoneAdj({});
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  if (t.closest('#resetExhaustAdj')) {
    const ex = ensureExhaustCfg();
    Object.assign(ex, normT3({}, 2000));
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  const ugZone = t.closest('[data-ug-zone]');
  if (ugZone) {
    const ug = ensureUnderglowCfg();
    const z = ugZone.dataset.ugZone;
    ug.zones[z] = !ug.zones[z];
    ug.installed = true;
    const anyZone = Object.values(ug.zones).some(Boolean);
    if (anyZone) {
      if (lightFixtureInfo(S.cfg).underglow.source === 'missing') ug.redundant = true;
      S.scene.lights.underglow = true;
      saveJson('nfs_garage_scene', S.scene);
    } else S.scene.lights.underglow = false;
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.closest('#resetSpoilerAdj')) {
    const sa = ensureSpoilerAdj();
    Object.assign(sa, normMountAdj({}, 1500));
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  if (t.closest('#resetPlateAdj')) {
    const p = ensurePlatesCfg();
    p.frontAdj = normMountAdj({}, 500);
    p.rearAdj = normMountAdj({}, 500);
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  if (t.closest('#resetWheelManual')) {
    const def = normWheelManual(S.manifest.defaultConfig.wheels.manual, S.manifest.defaultConfig.wheels.manual);
    S.cfg.wheels.manual = Object.assign({}, def, { enabled: S.cfg.wheels.manual.enabled !== false });
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    toast('已恢复默认轮位');
    return;
  }
  // clicking the text/row of a switch toggles its checkbox (the tiny track is not the only target)
  const tglRow = t.closest('.switch-row[data-toggle]');
  if (tglRow && !t.closest('label.switch')) {
    const inp = tglRow.querySelector('input[type="checkbox"]');
    if (inp) { inp.checked = !inp.checked; inp.dispatchEvent(new Event('change', { bubbles: true })); }
    return;
  }
  const kitBtn = t.closest('[data-kit]');
  if (kitBtn) { applyKit(kitBtn.dataset.kit); return; }
  const pModel = t.closest('[data-plate-model]');
  if (pModel) {
    const pl = ensurePlatesCfg();
    pl.model = pModel.dataset.plateModel;
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  const pTex = t.closest('[data-plate-texture]');
  if (pTex) {
    const pl = ensurePlatesCfg();
    pl.texture = pTex.dataset.plateTexture || null;
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  const pTog = t.closest('[data-plate-toggle]');
  if (pTog) {
    const pl = ensurePlatesCfg();
    if (!pl.model) pl.model = (S.manifest.defaultConfig.plates || {}).model || null;
    const k = pTog.dataset.plateToggle;
    pl[k] = !pl[k];
    if (pl[k]) {
      const acc = accessoryState(S.cfg);
      const missing = k === 'front' ? acc.frontPlateMissing : acc.rearPlateMissing;
      if (missing && !pl.redundant) {
        pl.redundant = true;
        toast(`未检测到${k === 'front' ? '前' : '后'}车牌安装位，已自动开启车牌冗余兼容模式，可手动微调位置`);
      }
    }
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  const sw = t.closest('[data-paint]');
  if (sw) { setPaintLive(sw.dataset.paint); return; }
  const chip = t.closest('.chip[data-slot]');
  if (chip) {
    S.cfg.parts[chip.dataset.slot] = chip.dataset.opt;
    if (chip.dataset.slot === 'common_spoiler' && chip.dataset.opt !== '__none__') {
      const acc = accessoryState(S.cfg);
      const sa = ensureSpoilerAdj();
      if (acc.spoilerMissing && !sa.enabled) {
        sa.enabled = true;
        toast('当前后包围没有 Spoiler 安装位，已自动开启尾翼冗余兼容模式，可手动调整安装位置');
      }
    }
    S.presetId = null;
    renderPanel();
    updateMeta();
    rebuildAndUpdate(false);
    return;
  }
  const hubEl = t.closest('[data-hub]');
  if (hubEl) {
    S.cfg.wheels.hub = hubEl.dataset.hub;
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  if (t.closest('#resetDims')) { resetDims(); return; }
  if (t.closest('#btnSavePreset')) { await savePreset(); return; }
  if (t.closest('#btnDownloadPreset')) { downloadPreset(); return; }
  if (t.closest('#btnImportPreset')) { importPresetFile(); return; }
  const defBtn = t.closest('[data-default]');
  if (defBtn) { await setPresetDefault(defBtn.dataset.default); return; }
  const loadBtn = t.closest('[data-load]');
  if (loadBtn) { await loadPreset(loadBtn.dataset.load); return; }
  const delBtn = t.closest('[data-del]');
  if (delBtn) { await deletePreset(delBtn.dataset.del); return; }
}

function applyTypedNumber(inp) {
  const scope = inp.dataset.numScope, key = inp.dataset.numKey;
  if (!scope || !key || !S.cfg) return;
  let v = parseFloat(String(inp.value).replace(',', '.'));
  if (!Number.isFinite(v)) { renderPanel(); return; }
  if ((key === 'rideHeightFront' || key === 'rideHeightRear') && scope === 'global') {
    S.cfg.wheels[key] = Math.max(-80, Math.min(80, Math.round(v)));
    S.presetId = null;
    renderPanel();
    updateMeta();
    rebuildAndUpdate(false);
    return;
  }
  if (OFFSET_KEYS.includes(key) && scope === 'global') {
    S.cfg.wheels[key] = offsetVal(v);
    S.presetId = null;
    renderPanel();
    updateMeta();
    rebuildAndUpdate(false);
    return;
  }
  if (key === 'rim') v = Math.max(15, Math.min(26, Math.round(v * 2) / 2));
  else if (key === 'width') v = Math.max(205, Math.min(395, Math.round(v)));
  else if (key === 'aspect') v = Math.max(15, Math.min(65, Math.round(v * 2) / 2));
  const w = S.cfg.wheels, d = w[scope];
  d[key] = v;
  d.outer = deriveOuter(d.rim, d.width, d.aspect);
  if (!w.staggered) w.rear = clone(w.front);
  S.presetId = null;
  renderPanel();
  updateMeta();
  rebuildAndUpdate(false);
}

function onPanelChange(e) {
  const t = e.target;
  if (t.dataset && t.dataset.adjNum) { onAdjNumber(t); return; }
  if (t.dataset && t.dataset.wmNum) { onWmNumber(t); return; }
  if (t.dataset && t.dataset.cfgColor) {
    onCfgColorInput(t);
    const path = t.dataset.cfgColor;
    if (path === 'underglow.color') {
      const ug = ensureUnderglowCfg();
      if (ug.installed) { S.scene.lights.underglow = true; saveJson('nfs_garage_scene', S.scene); S.viewer.setLightState(S.scene.lights); }
    }
    if (S.settingsOpen) renderScenePanel();
    updateMeta();
    return;
  }
  if (t.dataset && t.dataset.paintField) {
    ensurePaintsCfg();
    const zn = t.dataset.zone;
    if (t.dataset.paintField === 'type' && PAINT_TYPE_LABELS[t.value]) {
      const td = PAINT_TYPE_DEFAULTS[t.value] || PAINT_TYPE_DEFAULTS.metallic;
      const pz = S.cfg.paints[zn];
      pz.type = t.value;
      pz.metallic = td.metallic; pz.roughness = td.roughness;
      pz.clearcoat = td.clearcoat; pz.clearcoatRoughness = td.clearcoatRoughness;
      pz.flake = td.flake != null ? td.flake : 0;
      S.presetId = null;
      S.viewer.setPaints(S.cfg.paints, S.cfg.paint);
      renderPanel(); updateMeta();
    }
    return;
  }
  if (t.dataset && t.dataset.alphaUv) {
    ensureAlphaCfg();
    const mn = t.dataset.alphaUv;
    S.cfg.alphaTile[mn].uv = Math.max(0, Math.min(3, parseInt(t.value, 10) || 0));
    S.presetId = null; updateMeta();
    S.viewer.alphaTileCfg = S.cfg.alphaTile;
    S.viewer.refreshAlphaMaterials();
    return;
  }
  if (t.dataset && t.dataset.alphaSize) {
    ensureAlphaCfg();
    const mn = t.dataset.alphaSize;
    S.cfg.alphaTile[mn].size = Math.max(128, Math.min(4096, parseInt(t.value, 10) || 1024));
    S.presetId = null; updateMeta();
    S.viewer.alphaTileCfg = S.cfg.alphaTile;
    S.viewer.refreshAlphaMaterials();
    return;
  }
  if (t.dataset && t.dataset.carbonFinish) {
    ensureCarbonCfg();
    const mn = t.dataset.carbonFinish;
    S.cfg.carbonTile[mn].finish = CARBON_FINISH_DEFAULTS[t.value] ? t.value : 'gloss';
    S.presetId = null;
    if (S.viewer) { S.viewer.carbonTileCfg = S.cfg.carbonTile; S.viewer.refreshCarbonMaterials(); }
    renderPanel(); updateMeta(); return;
  }
  if (t.dataset && t.dataset.carbonUv) {
    ensureCarbonCfg();
    const mn = t.dataset.carbonUv;
    S.cfg.carbonTile[mn].uv = Math.max(0, Math.min(3, parseInt(t.value, 10) || 0));
    S.presetId = null;
    if (S.viewer) { S.viewer.carbonTileCfg = S.cfg.carbonTile; S.viewer.refreshCarbonMaterials(); }
    updateMeta();
    toast(`碳纤贴图 UV 通道已设为 UV${S.cfg.carbonTile[mn].uv}`, 'ok');
    return;
  }
  if (t.dataset && t.dataset.carbonSize) {
    ensureCarbonCfg();
    const mn = t.dataset.carbonSize;
    const szv = Math.max(256, Math.min(4096, Math.round(Number(t.value) || 1024)));
    S.cfg.carbonTile[mn].texSize = szv;
    S.presetId = null;
    if (S.viewer) { S.viewer.carbonTileCfg = S.cfg.carbonTile; }
    clearTimeout(S._carbonTimer);
    S._carbonTimer = setTimeout(() => { if (S.viewer) S.viewer.refreshCarbonMaterials(); }, 120);
    updateMeta();
    toast(`碳纤导出分辨率已设为 ${szv}×${szv}（预览保持 ≤1024）`, 'ok');
    return;
  }
  if (t.dataset && t.dataset.carbonWeave) {
    ensureCarbonCfg();
    const mn = t.dataset.carbonWeave;
    S.cfg.carbonTile[mn].weave = CARBON_WEAVE_LABELS[t.value] ? t.value : 'carbon1';
    S.presetId = null;
    if (S.viewer) { S.viewer.carbonTileCfg = S.cfg.carbonTile; S.viewer.refreshCarbonMaterials(); }
    renderPanel(); updateMeta(); return;
  }
  if (t.dataset && t.dataset.carbonToggle) {
    ensureCarbonCfg();
    const mn = t.dataset.carbonToggle;
    S.cfg.carbonTile[mn].enabled = !!t.checked;
    S.presetId = null;
    if (S.viewer) { S.viewer.carbonTileCfg = S.cfg.carbonTile; S.viewer.refreshCarbonMaterials(); }
    renderPanel(); updateMeta(); return;
  }
  if (t.dataset && t.dataset.alphaToggle) {
    ensureAlphaCfg();
    const mn = t.dataset.alphaToggle;
    S.cfg.alphaTile[mn].enabled = !!t.checked;
    S.presetId = null;
    renderPanel(); updateMeta();
    S.viewer.alphaTileCfg = S.cfg.alphaTile;
    S.viewer.refreshAlphaMaterials();
    return;
  }
  if (t.id === 'lightHeadRedundantToggle' || t.id === 'lightTailRedundantToggle') {
    const lc = ensureLightsCfg();
    const k = t.id === 'lightHeadRedundantToggle' ? 'head' : 'tail';
    lc[k].redundant = !!t.checked;
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.id === 'interiorInvertToggle') {
    const lc = ensureLightsCfg();
    lc.interior.invert = !!t.checked;
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    return;
  }
  if (t.id === 'underglowInstalledToggle') {
    const ug = ensureUnderglowCfg();
    ug.installed = !!t.checked;
    if (ug.installed) {
      const info = lightFixtureInfo(S.cfg);
      if (info.underglow.source === 'missing' && !ug.redundant) ug.redundant = true;
      S.scene.lights.underglow = true; saveJson('nfs_garage_scene', S.scene);
      toast('已安装底盘灯，并在场景中自动打开');
    } else {
      S.scene.lights.underglow = false; saveJson('nfs_garage_scene', S.scene);
    }
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.id === 'underglowRedundantToggle') {
    const ug = ensureUnderglowCfg();
    ug.redundant = !!t.checked;
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.id === 'exhaustInstalledToggle') {
    const ex = ensureExhaustCfg();
    ex.installed = !!t.checked;
    if (ex.installed) {
      const info = lightFixtureInfo(S.cfg);
      if (info.sources.exhaust === 'missing' && !ex.redundant) {
        ex.redundant = true;
        toast('未检测到排气安装位：已开启冗余兼容并按估算位置手动安装排气');
      }
    } else if (S.viewer) {
      S.viewer.setEngine(false); S.engineOn = false;
    }
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.id === 'exhaustRedundantToggle') {
    const ex = ensureExhaustCfg();
    ex.redundant = !!t.checked;
    S.presetId = null;
    S.viewer.syncLighting(S.cfg, S.scene.lights);
    renderPanel(); updateMeta();
    if (S.settingsOpen) renderScenePanel();
    return;
  }
  if (t.id === 'spoilerRedundantToggle') {
    const sa = ensureSpoilerAdj();
    sa.enabled = !!t.checked;
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  if (t.id === 'plateRedundantToggle') {
    const p = ensurePlatesCfg();
    p.redundant = !!t.checked;
    if (!p.redundant) {
      const acc = accessoryState(S.cfg);
      if ((p.front && !acc.frontPlateReady) || (p.rear && !acc.rearPlateReady)) {
        toast('已关闭车牌冗余兼容：缺少安装位的车牌不会显示或导出');
      }
    }
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  if (t.id === 'wheelManualToggle') {
    const wm = ensureWheelManual();
    wm.enabled = !!t.checked;
    if (wm.enabled && !S.manifest.wheels.available) {
      toast('已开启轮组冗余兼容模式：可在下方手动设置前后轴轮位');
    }
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false);
    return;
  }
  if (t.matches && t.matches('input.slider-num[data-num-key]')) { applyTypedNumber(t); return; }
  if (t.id === 'tyreSel') {
    S.cfg.wheels.tyre = t.value; S.presetId = null; renderPanel(); updateMeta(); rebuildAndUpdate(false); return;
  }
  if (t.id === 'brakeSel') {
    S.cfg.wheels.brake = t.value; S.presetId = null; updateMeta(); rebuildAndUpdate(false); return;
  }
  if (t.id === 'groundToggle') {
    S.cfg.wheels.groundPlace = !!t.checked;
    S.presetId = null;
    updateMeta();
    rebuildAndUpdate(false);
    return;
  }  if (t.id === 'staggerToggle') {
    S.cfg.wheels.staggered = t.checked;
    if (t.checked && JSON.stringify(S.cfg.wheels.rear) === JSON.stringify(S.cfg.wheels.front)) {
      // keep as is; user can now diverge rear values
    }
    if (!t.checked) S.cfg.wheels.rear = clone(S.cfg.wheels.front);
    S.presetId = null;
    renderPanel(); updateMeta(); rebuildAndUpdate(false); return;
  }
  if (t.id === 'paintPicker') { setPaintLive(t.value); }
}

function onPanelInput(e) {
  const t = e.target;
  if (t.dataset && t.dataset.cfgColor) { onCfgColorInput(t); return; }
  if (t.dataset && t.dataset.paintRange) { onPaintRangeInput(t); return; }
  if (t.dataset && t.dataset.cfgRange) { onCfgRangeInput(t); return; }
  if (t.dataset && t.dataset.alphaRange) { onAlphaRangeInput(t); return; }
  if (t.dataset && t.dataset.carbonRange) { onCarbonInput(t); return; }
  if (t.dataset && t.dataset.adjKey) { onAdjSlider(t); return; }
  if (t.dataset && t.dataset.wmKey) { onWmSlider(t); return; }
  if (t.classList && t.classList.contains('glass-picker')) { setGlassColorLive(t.dataset.glass, t.value); return; }
  if (t.id === 'paintPicker') { setPaintLive(t.value); return; }
  if (t.id === 'presetName') { S.presetName = t.value; return; }
  onSliderInput(e);
}

/* ---------- presets ---------- */
async function refreshPresets() {
  try {
    const r = await api(`/api/presets?car=${encodeURIComponent(S.carId)}`);
    S.presets = r.presets || [];
    S.defaultPresetId = r.defaultId || null;
  } catch (e) { S.presets = []; }
}

async function savePreset() {
  const input = $('#presetName');
  const name = (input ? input.value : S.presetName || '').trim() || `配装 ${new Date().toLocaleDateString('zh-CN')}`;
  try {
    const r = await api('/api/presets', { method: 'POST', body: JSON.stringify({ carId: S.carId, name, config: S.cfg, id: S.presetId || undefined }) });
    S.presetId = r.preset.id; S.presetName = r.preset.name;
    await refreshPresets();
    renderPanel(); updateMeta();
    toast(`配装「${r.preset.name}」已保存`, 'ok');
  } catch (e) { toast('保存失败：' + e.message, 'err'); }
}

async function setPresetDefault(id) {
  const makeDefault = S.defaultPresetId !== id;
  try {
    await api('/api/presets/default', { method: 'POST', body: JSON.stringify({ carId: S.carId, id: makeDefault ? id : null }) });
    await refreshPresets();
    renderPanel();
    const p = S.presets.find((x) => x.id === id);
    toast(makeDefault ? `已将「${p ? p.name : ''}」设为默认配装：下次加载这台车时自动读取` : '已取消默认配装', 'ok');
  } catch (e) { toast('设置默认配装失败：' + e.message, 'err'); }
}

async function loadPreset(id, opts = {}) {
  const p = S.presets.find((x) => x.id === id);
  if (!p) return;
  S.cfg = clone(S.manifest.defaultConfig);
  const pc = p.config || {};
  if (pc.parts) {
    for (const slot of S.manifest.slots) {
      const v = pc.parts[slot.id];
      if (v === '__none__' && !slot.required) S.cfg.parts[slot.id] = v;
      else if (slot.options.some((o) => o.id === v)) S.cfg.parts[slot.id] = v;
      else S.cfg.parts[slot.id] = slot.stock;
    }
  }
  if (pc.paint && /^#[0-9a-fA-F]{6}$/.test(pc.paint)) S.cfg.paint = pc.paint.toLowerCase();
  S.cfg.glassColors = normGlassColors(pc.glassColors ? { glassColors: pc.glassColors } : {});
  const _plDef = clone(S.manifest.defaultConfig.plates || { model: null, texture: null, front: false, rear: false, redundant: false });
  S.cfg.plates = _plDef;
  if (pc.plates && typeof pc.plates === 'object') {
    const lids = (S.manifest.plates || []).map((p) => p.id);
    if (lids.includes(pc.plates.model)) S.cfg.plates.model = pc.plates.model;
    const tids = (S.manifest.plateTextures || []).map((t) => t.id);
    S.cfg.plates.texture = tids.includes(pc.plates.texture) ? pc.plates.texture : null;
    S.cfg.plates.front = !!pc.plates.front;
    S.cfg.plates.rear = !!pc.plates.rear;
    S.cfg.plates.redundant = typeof pc.plates.redundant === 'boolean' ? pc.plates.redundant : !!_plDef.redundant;
    S.cfg.plates.frontAdj = normMountAdj(pc.plates.frontAdj || _plDef.frontAdj, 500);
    S.cfg.plates.rearAdj = normMountAdj(pc.plates.rearAdj || _plDef.rearAdj, 500);
  }
  const _saDef = normMountAdj(S.manifest.defaultConfig.spoilerAdj || {}, 1500);
  const _saSaved = pc.spoilerAdj && typeof pc.spoilerAdj === 'object' ? pc.spoilerAdj : {};
  S.cfg.spoilerAdj = Object.assign({ enabled: typeof _saSaved.enabled === 'boolean' ? _saSaved.enabled : !!S.manifest.defaultConfig.spoilerAdj.enabled },
    normMountAdj(_saSaved.dx !== undefined ? _saSaved : _saDef, 1500));
  const pw = pc.wheels || {};
  const w = S.manifest.wheels;
  if (w.hubs.some((o) => o.id === pw.hub)) S.cfg.wheels.hub = pw.hub;
  if (w.tyres.some((o) => o.id === pw.tyre)) S.cfg.wheels.tyre = pw.tyre;
  if (w.brakes.some((o) => o.id === pw.brake)) S.cfg.wheels.brake = pw.brake;
  if (pw.front) S.cfg.wheels.front = ensureDims(pw.front);
  S.cfg.wheels.staggered = !!pw.staggered;
  S.cfg.wheels.rear = ensureDims(pw.rear || pw.front || S.cfg.wheels.front);
  if (typeof pw.brakeScale === 'number') S.cfg.wheels.brakeScale = pw.brakeScale;
  if (typeof pw.brakeDiscScale === 'number') S.cfg.wheels.brakeDiscScale = pw.brakeDiscScale;
  else if (typeof pw.brakeScale === 'number') S.cfg.wheels.brakeDiscScale = pw.brakeScale;
  if (typeof pw.brakeCaliperScale === 'number') S.cfg.wheels.brakeCaliperScale = pw.brakeCaliperScale;
  else if (typeof pw.brakeScale === 'number') S.cfg.wheels.brakeCaliperScale = pw.brakeScale;
  const numRide = (v, fb) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) ? fb : Math.max(-80, Math.min(80, Math.round(Number(v))));
  const legacyRide = numRide(pw.rideHeight, null);   // old single-value presets -> both axles
  S.cfg.wheels.rideHeightFront = numRide(pw.rideHeightFront, legacyRide === null ? 0 : legacyRide);
  S.cfg.wheels.rideHeightRear = numRide(pw.rideHeightRear, legacyRide === null ? 0 : legacyRide);
  S.cfg.wheels.groundPlace = pw.groundPlace !== false;
  for (const k of OFFSET_KEYS) S.cfg.wheels[k] = offsetVal(pw[k]);
  S.cfg.wheels.manual = normWheelManual(pw.manual, (S.manifest.defaultConfig.wheels || {}).manual || {});
  // new appearance / lighting fields
  if (pc.paints && typeof pc.paints === 'object') S.cfg.paints = clone(pc.paints);
  if (pc.lights && typeof pc.lights === 'object') S.cfg.lights = clone(pc.lights);
  if (pc.underglow && typeof pc.underglow === 'object') S.cfg.underglow = clone(pc.underglow);
  if (pc.exhaust && typeof pc.exhaust === 'object') S.cfg.exhaust = clone(pc.exhaust);
  if (pc.steer && typeof pc.steer === 'object') S.cfg.steer = clone(pc.steer);
  if (pc.alphaTile && typeof pc.alphaTile === 'object') S.cfg.alphaTile = clone(pc.alphaTile);
  if (pc.carbonTile && typeof pc.carbonTile === 'object') S.cfg.carbonTile = clone(pc.carbonTile);
  ensureAllCfg();
  S.presetId = p.id; S.presetName = p.name;
  S.viewer.setPaints(S.cfg.paints, S.cfg.paint);
  S.viewer.setPaint(S.cfg.paint);
  showManifestState();
  await rebuildAndUpdate(false);
  if (!opts.silent) toast(`已载入「${p.name}」`, 'ok');
}

async function deletePreset(id) {
  const p = S.presets.find((x) => x.id === id);
  if (!p) return;
  if (!window.confirm(`确定删除配装「${p.name}」吗？此操作不可撤销。`)) return;
  try {
    await api(`/api/presets/${encodeURIComponent(S.carId)}/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (S.presetId === id) { S.presetId = null; }
    await refreshPresets();
    renderPanel();
    toast('已删除配装');
  } catch (e) { toast('删除失败：' + e.message, 'err'); }
}

function downloadPreset() {
  const data = { schema: 1, name: S.presetName || 'tuned-build', carId: S.carId, carName: S.manifest.car.name, savedAt: new Date().toISOString(), config: S.cfg };
  const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `${S.manifest.car.folder.replace(/[\\/:*?"<>|]/g, '_')}_${(S.presetName || 'build').replace(/[\\/:*?"<>|]/g, '_')}.json`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}

function importPresetFile() {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.json,application/json';
  inp.onchange = async () => {
    const f = inp.files && inp.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const cfg = data.config || data;
      if (!cfg || !cfg.parts || !cfg.wheels) throw new Error('JSON 格式不正确');
      const tmpPreset = { id: null, name: data.name || f.name.replace(/\.json$/i, ''), config: cfg };
      S.presets.push(tmpPreset);
      // reuse loader via temporary preset id
      const id = '__tmp__';
      tmpPreset.id = id;
      await loadPreset(id);
      S.presets = S.presets.filter((x) => x.id !== id);
      S.presetId = null;
      S.presetName = tmpPreset.name;
      renderPanel();
      toast('已导入配装 JSON（尚未保存）', 'ok');
    } catch (e) { toast('导入失败：' + e.message, 'err'); }
  };
  inp.click();
}

/* ==========================================================================
   Export modal
   ========================================================================== */
function openExportModal() {
  const back = $('#modalBackdrop');
  back.hidden = false;
  if (S.exportJob) {
    if (S.exportJob.status === 'done' || S.exportJob.status === 'error') renderExportResult(S.exportJob);
    else renderExportProgress(S.exportJob);
    if (S.exportJob.status === 'queued' || S.exportJob.status === 'running') startPolling();
    return;
  }
  renderExportForm();
}

function closeExportModal() {
  $('#modalBackdrop').hidden = true;
  // keep polling in background only if still running; do not stop the timer so result is ready when reopened
}

function renderExportForm() {
  const m = S.manifest, c = S.cfg, sum = summarize();
  const carAnims = m.animations.filter((a) => a.group === 'car' && a.compatible);
  const commonCount = m.animations.filter((a) => a.group === 'common' && a.compatible).length;
  const defaultName = (S.presetName || (activeKit() ? `kit-${activeKit()}` : 'stock')).replace(/[\\/:*?"<>|\s]+/g, '-').slice(0, 30);
  const pills = carAnims.length ? carAnims.map((a) => `<span class="anim-pill">${esc(a.label)} · ${a.frames}f</span>`).join('') : '<span class="anim-pill" style="opacity:.5">该车没有可用的车辆动画</span>';
  $('#modalBody').innerHTML = `
    <div class="export-summary">
      <div class="export-car">${esc(m.car.name)}</div>
      <div class="export-line">${esc(sum.text)}</div>
    </div>
    <div class="form-grid">
      <div class="form-field"><label>导出名称（用于生成的 .blend 文件名）</label><input class="text-input" id="expName" maxlength="32" value="${esc(defaultName)}" /></div>
      <div class="form-field"><label>LOD 层级</label><select class="select" id="expLods">
        <option value="1">仅 LOD0</option><option value="2">LOD0–1</option><option value="3">LOD0–2</option><option value="4" selected>LOD0–3（推荐）</option><option value="5">LOD0–4</option>
      </select></div>
    </div>
    <div class="section-title" style="margin:2px 0 4px">车辆自带动画 <span class="paint-hex" style="margin-left:6px">${carAnims.length} 个</span></div>
    <div class="anim-pills">${pills}</div>
    <label class="check-row"><input type="checkbox" id="expAnims" checked ${carAnims.length ? '' : 'disabled'} /><span>烘焙并附带车辆动画<small>车门、尾翼、DRS、灯光等 PSA 动画会转成 Blender Action，保留 30fps 关键帧。</small></span></label>
    <label class="check-row"><input type="checkbox" id="expCommon" ${commonCount ? '' : 'disabled'} /><span>附带通用展示动画（可选，${commonCount} 个）<small>来自 <code>Common/Animation</code>，例如车身怠速、舞蹈、直线加速等。会增加导出时间和文件体积。</small></span></label>
    <label class="check-row"><input type="checkbox" id="expScene" checked /><span>附带预览场景设置<small>把当前场景外壳（暗棚 / 清晨 / 白昼 / 傍晚 / 午夜 / 自定义 EXR 环境）、雾气浓度、棚灯（最多 3 盏）、阴影柔和度、车灯开关、底盘灯（分区）与排气位置一并写入 .blend。</small></span></label>
    <label class="check-row"><input type="checkbox" id="expSteer" checked /><span>附带前轮转向角度<small>把「场景设置 → 前轮转向」的当前角度同步到导出工程的前轮与方向盘骨骼。</small></span></label>
    <label class="check-row"><input type="checkbox" id="expOpen" checked /><span>生成完成后自动打开 Blender 窗口<small>取消勾选则只保存 .blend，不启动 Blender。</small></span></label>
    <div class="alert info" style="margin:10px 0 0"><div><b>关于 LOD：</b>当前资源只导出了 LOD0 网格，<code>props.txt</code> 里的 <code>LODInfo</code> 只是引擎参数。因此 LOD1+ 将由 Blender 对 LOD0 外观件自动减面生成（55% / 28% / 12% / 5.5%），放在独立的隐藏集合里，可随时开关对比。</div></div>
    <div class="modal-foot">
      <button class="btn dark" id="expCancel">取消</button>
      <button class="btn primary" id="expStart">开始生成 .blend</button>
    </div>`;
  $('#expCancel').onclick = closeExportModal;
  $('#expStart').onclick = startExport;
}

async function startExport() {
  const sum = summarize();
  const label = ($('#expName').value || 'tuned').trim();
  const lods = parseInt($('#expLods').value, 10);
  const includeAnims = $('#expAnims').checked;
  const includeCommon = $('#expCommon').checked;
  const openBlender = $('#expOpen').checked;
  const includeScene = $('#expScene') ? $('#expScene').checked : true;
  const includeSteer = $('#expSteer') ? $('#expSteer').checked : true;
  S.exportLabel = label;
  try {
    const r = await api('/api/export', {
      method: 'POST',
      body: JSON.stringify({
        carId: S.carId, config: S.cfg, label,
        options: { lods, animations: includeAnims ? 'all' : 'none', includeCommonAnims: includeCommon, openBlender,
                   includeScene, includeSteer, scene: clone(S.scene) },
      }),
    });
    S.exportJob = r.job;
    renderExportProgress(S.exportJob);
    startPolling();
  } catch (e) {
    toast('导出启动失败：' + e.message, 'err');
    renderExportError({ error: e.message, logTail: '' });
  }
}

function stepIndex(progress) {
  if (progress >= 98) return 3;
  if (progress >= 62) return 3;
  if (progress >= 50) return 2;
  if (progress >= 10) return 1;
  return 0;
}

function renderExportProgress(job) {
  const steps = ['准备配装与材质', '导入部件与轮组', '生成 LOD 层级', '烘焙动画与保存'];
  const cur = stepIndex(job.progress || 0);
  $('#modalBody').innerHTML = `
    <div class="export-summary">
      <div class="export-car">${esc(S.manifest.car.name)}</div>
      <div class="export-line">${esc(job.summary || '')}</div>
    </div>
    <div class="progress-wrap">
      <div class="progress-head"><div class="progress-stage" id="progStage">${esc(job.stage || '准备导出…')}</div><div class="progress-pct" id="progPct">${Math.round(job.progress || 0)}%</div></div>
      <div class="progress-bar"><div class="progress-fill" id="progFill" style="width:${job.progress || 0}%"></div></div>
      <div class="progress-steps">${steps.map((s, i) => `<div class="pstep ${i < cur ? 'done' : i === cur ? 'now' : ''}"><i></i>${s}</div>`).join('')}</div>
    </div>
    <div class="log-box" id="progLog">${esc(job.logTail || '等待 Blender 输出…')}</div>
    <div class="modal-foot"><span class="section-note" style="margin-right:auto">导出在后台运行，可以关闭窗口继续浏览；完成后再次点击「导入 Blender」即可查看结果。</span><button class="btn dark" id="expHide">收起</button></div>`;
  const hide = $('#expHide'); if (hide) hide.onclick = closeExportModal;
  const logEl = $('#progLog'); if (logEl) logEl.scrollTop = logEl.scrollHeight;
}

function updateExportProgress(job) {
  if ($('#progStage')) {
    $('#progStage').textContent = job.stage || '…';
    $('#progPct').textContent = Math.round(job.progress || 0) + '%';
    $('#progFill').style.width = (job.progress || 0) + '%';
    const cur = stepIndex(job.progress || 0);
    $$('.pstep').forEach((el, i) => { el.classList.toggle('done', i < cur); el.classList.toggle('now', i === cur); });
    const logEl = $('#progLog');
    if (logEl && job.logTail && logEl.textContent !== job.logTail) { logEl.textContent = job.logTail; logEl.scrollTop = logEl.scrollHeight; }
  }
}

function renderExportResult(job) {
  if (job.status === 'error') { renderExportError(job); return; }
  const st = job.stats || {};
  const anims = st.animations || [];
  const lods = st.lods || ['LOD0'];
  $('#modalBody').innerHTML = `
    <div class="result-box">
      <div class="result-icon">✓</div>
      <div class="result-title">${job.opened ? '已生成工程并启动 Blender' : 'Blender 工程已生成'}</div>
      <div class="result-desc">${esc(S.manifest.car.name)} 的配装已经组装完成，材质贴图已打包，LOD 与动画都已就位。</div>
      <div class="result-path">${esc(job.blend)}</div>
      <div class="result-stats">
        <div class="result-stat"><b>${lods.length}</b><span>LOD 层级</span></div>
        <div class="result-stat"><b>${anims.length}</b><span>动画 Action</span></div>
        <div class="result-stat"><b>${fmtInt(st.lod0Tris || 0)}</b><span>LOD0 三角面</span></div>
        <div class="result-stat"><b>${st.objects || 0}</b><span>LOD0 网格对象</span></div>
      </div>
      <div class="export-line" style="text-align:left;margin-bottom:12px">LOD 层级：${esc(lods.join(' / '))}${st.lodTris ? '（' + Object.entries(st.lodTris).map(([k, v]) => k + ' ' + fmtInt(v) + ' 面').join('，') + '）' : ''}<br>动画：${anims.length ? esc(anims.join('、')) : '未包含'}</div>
      <div class="result-actions">
        <button class="btn primary small" id="resOpen">用 Blender 打开</button>
        <button class="btn dark small" id="resReveal">在文件夹中显示</button>
        <button class="btn dark small" id="resNew">再导出一份</button>
      </div>
    </div>
    ${job.logTail ? `<details style="margin-top:12px"><summary class="section-note" style="cursor:pointer">查看 Blender 输出日志</summary><div class="log-box">${esc(job.logTail)}</div></details>` : ''}`;
  $('#resOpen').onclick = async () => { try { await api('/api/open_blend', { method: 'POST', body: JSON.stringify({ blend: job.blend }) }); toast('已请求 Blender 打开工程', 'ok'); } catch (e) { toast('打开失败：' + e.message, 'err'); } };
  $('#resReveal').onclick = async () => { try { await api('/api/reveal', { method: 'POST', body: JSON.stringify({ path: job.blend }) }); } catch (e) { toast(e.message, 'err'); } };
  $('#resNew').onclick = () => { S.exportJob = null; stopPolling(); renderExportForm(); };
}

function renderExportError(job) {
  $('#modalBody').innerHTML = `
    <div class="result-box">
      <div class="result-icon err">!</div>
      <div class="result-title">导出失败</div>
      <div class="result-desc">${esc(job.error || 'Blender 进程异常退出')}</div>
      <div class="modal-foot" style="justify-content:center"><button class="btn primary small" id="errRetry">返回重试</button><button class="btn dark small" id="errClose">关闭</button></div>
    </div>
    ${job.logTail ? `<div class="log-box" style="max-height:220px">${esc(job.logTail)}</div>` : ''}`;
  const r = $('#errRetry'); if (r) r.onclick = () => { S.exportJob = null; renderExportForm(); };
  const c = $('#errClose'); if (c) c.onclick = () => { S.exportJob = null; closeExportModal(); };
}

function startPolling() {
  stopPolling();
  S.pollTimer = setInterval(pollExport, 700);
  pollExport();
}
function stopPolling() { if (S.pollTimer) { clearInterval(S.pollTimer); S.pollTimer = null; } }

async function pollExport() {
  const job = S.exportJob;
  if (!job) { stopPolling(); return; }
  try {
    const j = await api(`/api/export/status?job=${encodeURIComponent(job.id)}`);
    S.exportJob = j;
    if (j.status === 'queued' || j.status === 'running') {
      if (!$('#modalBackdrop').hidden) updateExportProgress(j);
    } else {
      stopPolling();
      if (!$('#modalBackdrop').hidden) {
        if (j.status === 'done') { renderExportResult(j); toast('Blender 工程已生成', 'ok'); }
        else { renderExportError(j); }
      }
      // refresh existing presets? export doesn't create preset. nothing.
    }
  } catch (e) {
    // transient; keep polling a few times
  }
}

/* ==========================================================================
   Car switching / initialisation
   ========================================================================== */
async function loadCars(force = false) {
  const r = await api('/api/cars' + (force ? '?refresh=1' : ''));
  S.cars = r.cars || [];
  renderCarList();
}

async function selectCar(id) {
  if (!id || id === S.carId && S.manifest) return;
  const car = S.cars.find((c) => c.id === id);
  if (!car) return;
  stopPolling(); S.exportJob = null;
  S.carId = id;
  S.manifest = null; S.cfg = null; S.presets = []; S.presetId = null; S.presetName = '';
  renderCarList();
  setLoading(true, `正在解析 ${car.name} 的套件、轮毂与材质…`);
  try {
    const m = await api('/api/manifest/' + encodeURIComponent(id));
    S.manifest = m;
    S.cfg = clone(m.defaultConfig);
    ensureAllCfg();
    S.tab = 'parts';
    S.doors = { L: false, R: false }; S.toggles = { roof: false, wing: false }; S.engineOn = false; S.currentAnimId = '';
    S.defaultPresetId = null;
    loadAnimSlots();
    if (S.carId !== id) return;
    S.viewer.onAnimFrame = updateAnimUI;
    S.viewer.setManifest(m);
    S.viewer.setEngine(false);
    S.viewer.alphaTileCfg = S.cfg.alphaTile;
    S.viewer.setPaints(S.cfg.paints, S.cfg.paint);
    S.viewer.setPaint(S.cfg.paint);
    await S.viewer.prepareAnimations(m);
    setupAnimBar(m);
    if (S.carId !== id) return;
    updateTopbar();
    renderPanel();
    updateMeta();
    setLoading(true, '正在加载部件与贴图…');
    await refreshPresets();
    let autoDefault = false;
    if (S.defaultPresetId && S.presets.some((p) => p.id === S.defaultPresetId)) {
      const dp = S.presets.find((p) => p.id === S.defaultPresetId);
      await loadPreset(S.defaultPresetId, { silent: true });
      autoDefault = true;
      toast(`已自动加载默认配装「${dp.name}」`, 'ok');
    }
    if (S.tab === 'presets') renderPanel();
    if (!autoDefault) await rebuildAndUpdate(true);
    if (S.settingsOpen) renderScenePanel();
    if (S.photoMode) { S.viewer.applyPhotoLive(); syncPhotoUI(); }
    localStorage.setItem('nfs_garage_last_car', id);
    // hash without triggering reload
    history.replaceState(null, '', '#' + encodeURIComponent(id));
  } catch (e) {
    console.error(e);
    toast('加载车辆失败：' + e.message, 'err');
  } finally {
    setLoading(false);
  }
}

function setupAnimBar(m) {
  const bar = $('#animBar'), sel = $('#animSelect');
  // Common 'show' animations with root motion would drive the car off the turntable in the static stage;
  // keep only in-place ones (e.g. BodyIdle / Engine) plus all car-specific door/wing/DRS/light animations.
  const anims = (m.animations || []).filter((a) => a.compatible !== false && a.frames > 1 && a.activeBones && a.activeBones.length
    && (a.group !== 'common' || /BodyIdle|Engine/i.test(a.name || a.id)));
  S.availableAnims = anims;
  S.currentAnimId = '';
  const tune = $('#animTune'), tuneBtn = $('#animTuneBtn');
  if (tune) tune.hidden = true;
  if (tuneBtn) tuneBtn.classList.remove('active');
  if (!anims.length) {
    bar.hidden = true;
    sel.innerHTML = '';
    return;
  }
  const car = anims.filter((a) => a.group === 'car');
  const common = anims.filter((a) => a.group === 'common');
  let html = '<option value="">静态预览（不播放）</option>';
  if (car.length) html += `<optgroup label="车辆动画 · ${car.length}">` + car.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}${animOptTag(a)} · ${a.frames} 帧</option>`).join('') + '</optgroup>';
  if (common.length) html += `<optgroup label="通用展示动画 · ${common.length}（实验性）">` + common.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`).join('') + '</optgroup>';
  sel.innerHTML = html;
  sel.value = '';
  bar.hidden = false;
  $('#animSpeed').value = '1';
  $('#animLoop').checked = !!(S.scene && S.scene.animStopEnd === false);
  $('#animScrub').value = 0;
  $('#animTime').textContent = '0.00 / 0.00s';
  $('#animPlay').textContent = '▶';
  updateAnimTuneUI();
  if (S.settingsOpen) renderScenePanel();
}

function currentAnimObj() {
  if (!S.manifest || !S.currentAnimId) return null;
  return (S.manifest.animations || []).find((a) => a.id === S.currentAnimId) || null;
}

function animBaseRot(a) {
  return {
    perm: (Array.isArray(a.rotPerm) && a.rotPerm.length === 3 ? a.rotPerm : [0, 2, 1]).slice(),
    signs: (Array.isArray(a.rotSigns) && a.rotSigns.length === 3 ? a.rotSigns : [-1, -1, -1]).slice(),
  };
}
function animSideFix(a, side) {
  const base = animBaseRot(a);
  const sf = a.sideFixes && a.sideFixes[side];
  if (sf && Array.isArray(sf.perm) && sf.perm.length === 3 && Array.isArray(sf.signs) && sf.signs.length === 3) {
    return { perm: sf.perm.slice(), signs: sf.signs.slice(), custom: true };
  }
  return { perm: base.perm, signs: base.signs, custom: false };
}
function animSidesOf(a) {
  return (a && a.doorSides) ? Object.keys(a.doorSides).filter((k) => a.doorSides[k] && a.doorSides[k].length) : [];
}

function updateAnimTuneUI(savedText = '') {
  const panel = $('#animTune');
  if (!panel) return;
  const a = currentAnimObj();
  const ctrls = $$('button, input', panel);
  const mapEl = $('#tuneMap'), targetEl = $('#tuneTarget'), savedEl = $('#tuneSaved'), sidesEl = $('#tuneSides');
  if (!a) {
    if (targetEl) targetEl.textContent = '请先在动画条选择一段动画';
    if (mapEl) mapEl.textContent = '—';
    if (savedEl) savedEl.textContent = '';
    ctrls.forEach((el) => { el.disabled = true; });
    if (sidesEl) { sidesEl.hidden = true; sidesEl.innerHTML = ''; }
    return;
  }
  ctrls.forEach((el) => { el.disabled = false; });
  const { perm, signs } = animBaseRot(a);
  const axis = ['X', 'Y', 'Z'];
  const mapText = (p, s) => axis.map((nm, i) => `${nm}←${s[i] > 0 ? '+' : '−'}${axis[p[i]]}`).join(' · ');
  if (mapEl) mapEl.textContent = mapText(perm, signs);
  const sides = animSidesOf(a);
  if (targetEl) targetEl.textContent = `${a.label || a.name || '动画'}${a.rotFix ? ' · 默认：' + a.rotFix : ''}${sides.length ? ' · 检测到车门骨骼：可左右分别修正' : ''}`;
  $$('[data-tune-flip]', panel).forEach((cb) => { if (cb.dataset.tuneFlip) cb.checked = signs[Number(cb.dataset.tuneFlip)] < 0; });
  if (savedEl) savedEl.textContent = savedText || (a.override ? '当前：已自定义并保存' : '当前：默认映射');
  if (sidesEl) {
    if (!sides.length) { sidesEl.hidden = true; sidesEl.innerHTML = ''; }
    else {
      sidesEl.hidden = false;
      sidesEl.innerHTML = sides.map((sk) => {
        const eff = animSideFix(a, sk);
        const nm = sk === 'L' ? '左侧车门（驾驶侧）' : '右侧车门（乘员侧）';
        return `<div class="tune-side-block" data-side-block="${sk}">
          <div class="tune-side-title">${nm} · ${a.doorSides[sk].length} 根骨骼 · ${eff.custom ? '已单独修正' : '跟随整体'}</div>
          <div class="tune-row"><span class="tune-lab">映射</span><span class="tune-map"><code data-side-map="${sk}">${mapText(eff.perm, eff.signs)}</code></span>
            <button class="tune-btn" data-tune-side="${sk}" data-tune-side-act="invert">整体反向</button>
            <button class="tune-btn subtle" data-tune-side="${sk}" data-tune-side-act="reset">跟随整体</button></div>
          <div class="tune-row"><span class="tune-lab">翻转</span>${[0, 1, 2].map((i) => `<label class="tune-chk"><input type="checkbox" data-tune-side="${sk}" data-tune-side-flip="${sk}" data-idx="${i}" ${eff.signs[i] < 0 ? 'checked' : ''}/> ${axis[i]} 翻转</label>`).join('')}</div>
          <div class="tune-row"><span class="tune-lab">对调</span>
            <button class="tune-btn" data-tune-side="${sk}" data-tune-side-swap="${sk}" data-pair="01">X ↔ Y</button>
            <button class="tune-btn" data-tune-side="${sk}" data-tune-side-swap="${sk}" data-pair="12">Y ↔ Z</button>
            <button class="tune-btn" data-tune-side="${sk}" data-tune-side-swap="${sk}" data-pair="02">X ↔ Z</button></div>
        </div>`;
      }).join('');
    }
  }
}

async function saveAnimTransform(animId, body, savedLabel) {
  try {
    await api('/api/anim-overrides', { method: 'POST', body: JSON.stringify(Object.assign({ carId: S.carId, animId }, body)) });
    const m = await api('/api/manifest/' + encodeURIComponent(S.carId));
    S.manifest = m;
    if (S.viewer) S.viewer.manifest = m;
    const byId = new Map((m.animations || []).map((x) => [x.id, x]));
    S.availableAnims = (S.availableAnims || []).map((x) => byId.get(x.id) || x);
    if (S.viewer) await S.viewer.refreshAnimationTransform(animId);
    updateAnimTuneUI(savedLabel || '已保存，导出时生效');
    if (S.settingsOpen) renderScenePanel();
  } catch (e) {
    console.error(e);
    toast('保存动画修正失败：' + e.message, 'err');
  }
}

function onAnimTuneClick(e) {
  const a = currentAnimObj();
  if (!a) return;
  const sideBtn = e.target.closest ? e.target.closest('[data-tune-side]') : null;
  const sideSwap = e.target.closest ? e.target.closest('[data-tune-side-swap]') : null;
  if (sideBtn || sideSwap) {
    if ((sideBtn || sideSwap).disabled) return;
    const side = (sideBtn || sideSwap).dataset.tuneSide;
    const eff = animSideFix(a, side);
    let perm = eff.perm.slice(), signs = eff.signs.slice();
    const sideLabel = side === 'L' ? '左侧车门' : '右侧车门';
    if (sideBtn) {
      const act = sideBtn.dataset.tuneSideAct;
      if (act === 'reset') { saveAnimTransform(a.id, { side, reset: true }, `${sideLabel}已恢复跟随整体`); return; }
      if (act === 'invert') signs = signs.map((v) => -v);
    } else if (sideSwap) {
      const pair = sideSwap.dataset.pair || '01';
      const i = Number(pair[0]), j = Number(pair[1]);
      const tp = perm[i]; perm[i] = perm[j]; perm[j] = tp;
      const ts = signs[i]; signs[i] = signs[j]; signs[j] = ts;
    }
    saveAnimTransform(a.id, { side, perm, signs }, `${sideLabel}修正已保存，导出时生效`);
    return;
  }
  const btn = e.target.closest ? e.target.closest('[data-tune], [data-tune-swap]') : null;
  if (!btn || btn.disabled) return;
  const { perm, signs } = (() => {
    const base = animBaseRot(a); let p = base.perm.slice(), s = base.signs.slice();
    if (btn.dataset.tune === 'invert') s = s.map((v) => -v);
    else if (btn.dataset.tuneSwap) { const i = Number(btn.dataset.tuneSwap[0]), j = Number(btn.dataset.tuneSwap[1]); const tp = p[i]; p[i] = p[j]; p[j] = tp; const ts = s[i]; s[i] = s[j]; s[j] = ts; }
    return { perm: p, signs: s };
  })();
  if (btn.dataset.tune === 'reset') {
    saveAnimTransform(a.id, { reset: true }, '已恢复默认');
    return;
  }
  if (btn.dataset.tune === 'invert' || btn.dataset.tuneSwap) {
    saveAnimTransform(a.id, { perm, signs }, '已保存，导出时生效');
  }
}

function onAnimTuneFlip(e) {
  const cb = e.target;
  if (!cb.matches) return;
  const a = currentAnimObj();
  if (cb.matches('[data-tune-side-flip]')) {
    if (!a) { cb.checked = !cb.checked; return; }
    const side = cb.dataset.tuneSide || cb.dataset.tuneSideFlip;
    const eff = animSideFix(a, side);
    const i = Number(cb.dataset.idx);
    eff.signs[i] = -eff.signs[i];
    saveAnimTransform(a.id, { side, perm: eff.perm, signs: eff.signs }, `${side === 'L' ? '左侧车门' : '右侧车门'}修正已保存，导出时生效`);
    return;
  }
  if (!cb.matches('[data-tune-flip]')) return;
  if (!a) { cb.checked = !cb.checked; return; }
  const { perm, signs } = animBaseRot(a);
  const i = Number(cb.dataset.tuneFlip);
  signs[i] = -signs[i];
  saveAnimTransform(a.id, { perm, signs }, '已保存，导出时生效');
}

function updateAnimUI(info) {
  if (!info) return;
  const play = $('#animPlay'), scrub = $('#animScrub'), timeEl = $('#animTime');
  if (!play) return;
  play.textContent = info.has ? (info.playing ? '❚❚' : '▶') : '▶';
  play.title = info.has ? (info.playing ? '暂停' : '播放') : '先选择一段动画';
  const dur = Math.max(0.001, info.duration || 0);
  if (scrub && document.activeElement !== scrub) scrub.value = Math.round((info.time / dur) * 1000);
  if (timeEl) timeEl.textContent = info.has ? `${info.time.toFixed(2)} / ${dur.toFixed(2)}s` : '0.00 / 0.00s';
  $('#animSpeed').value = String(info.speed || 1);
  $('#animLoop').checked = !!info.loop;
}

function bindAnimEvents() {
  $('#animSelect').addEventListener('change', async (e) => {
    const id = e.target.value;
    S.currentAnimId = id;
    if (!id) { S.viewer.stopAnimation(); updateAnimTuneUI(); return; }
    const a = (S.availableAnims || []).find((x) => x.id === id);
    if (!a) return;
    updateAnimTuneUI();
    const loop = S.scene && S.scene.animStopEnd === false;
    const ok = await S.viewer.playAnimation(a, true, { loop });
    if (!ok) { $('#animSelect').value = ''; S.currentAnimId = ''; }
    S.doors = { L: false, R: false }; S.toggles = { roof: false, wing: false };
    updateAnimTuneUI();
    if (S.settingsOpen) renderScenePanel();
  });
  const tuneBtn = $('#animTuneBtn'), tunePanel = $('#animTune');
  if (tuneBtn && tunePanel) {
    tuneBtn.addEventListener('click', () => {
      tunePanel.hidden = !tunePanel.hidden;
      tuneBtn.classList.toggle('active', !tunePanel.hidden);
      updateAnimTuneUI();
    });
    tunePanel.addEventListener('click', onAnimTuneClick);
    tunePanel.addEventListener('change', onAnimTuneFlip);
  }
  $('#animPlay').addEventListener('click', () => {
    if (!S.currentAnimId) {
      // no animation chosen yet: start the first car animation automatically
      const first = (S.availableAnims || []).find((a) => a.group === 'car') || (S.availableAnims || [])[0];
      if (!first) return;
      S.currentAnimId = first.id;
      $('#animSelect').value = first.id;
      updateAnimTuneUI();
      const loop = S.scene && S.scene.animStopEnd === false;
      S.doors = { L: false, R: false }; S.toggles = { roof: false, wing: false };
      S.viewer.playAnimation(first, true, { loop });
      if (S.settingsOpen) renderScenePanel();
    } else {
      S.viewer.toggleAnimation();
    }
  });
  $('#animScrub').addEventListener('input', (e) => {
    const info = S.viewer.animInfo();
    if (!info.has) { e.target.value = 0; return; }
    S.viewer.seekAnimation((parseInt(e.target.value, 10) / 1000) * info.duration, false);
  });
  $('#animSpeed').addEventListener('change', (e) => {
    if (S.viewer.anim) { S.viewer.anim.speed = parseFloat(e.target.value) || 1; updateAnimUI(S.viewer.animInfo()); }
  });
  $('#animLoop').addEventListener('change', (e) => {
    if (S.viewer.anim) S.viewer.anim.loop = !!e.target.checked;
    if (S.scene) { S.scene.animStopEnd = !e.target.checked; saveJson('nfs_garage_scene', S.scene); }
    const cb = $('#spAnimStopEnd'); if (cb) cb.checked = !!S.scene.animStopEnd;
    if (S.settingsOpen) renderScenePanel();
  });
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    if (S.photoMode) return;
    const tag = (e.target.tagName || '').toUpperCase();
    if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(tag)) return;
    if (!$('#modalBackdrop').hidden) return;
    if (S.viewer && S.viewer.anim && S.viewer.anim.anim) { e.preventDefault(); S.viewer.toggleAnimation(); }
  });
}

/* ==========================================================================
   Scene settings panel & photo mode UI
   ========================================================================== */
function newAnimSlot() {
  return { id: 's' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), animId: '', reverse: false };
}
function animSlotsKey() { return 'nfs_garage_animslots_' + (S.carId || 'none'); }
function loadAnimSlots() {
  let arr = [];
  try { arr = JSON.parse(localStorage.getItem(animSlotsKey()) || '[]'); } catch (e) { arr = []; }
  S.animSlots = Array.isArray(arr) ? arr.filter((x) => x && x.id).map((x) => ({ id: String(x.id), animId: String(x.animId || ''), reverse: !!x.reverse })) : [];
  if (!S.animSlots.length) S.animSlots = [newAnimSlot()];
}
function saveAnimSlots() { try { localStorage.setItem(animSlotsKey(), JSON.stringify(S.animSlots || [])); } catch (e) {} }

function doorAnimFor(side) {
  const list = (S.availableAnims || []).filter((a) => a.doorSides && a.doorSides[side] && a.doorSides[side].length);
  if (!list.length) return null;
  return list.find((a) => /door|车门/i.test((a.name || '') + (a.label || ''))) || list[0];
}
/* convertible roof (敞篷) and active rear wing (尾翼) toggle animations */
function roofAnimFor() {
  const list = (S.availableAnims || []).filter((a) => (a.group === 'car' || !a.group)
    && /敞篷/.test(a.label || '') && !/车窗/.test(a.label || ''));
  if (!list.length) return null;
  // longest timeline = the real fold/unfold cycle (skips brief helper tracks)
  return list.slice().sort((a, b) => (b.frames || 0) - (a.frames || 0) || (b.activeBones || []).length - (a.activeBones || []).length)[0];
}
function wingAnimFor() {
  const list = (S.availableAnims || []).filter((a) => (a.group === 'car' || !a.group)
    && (/尾翼/.test(a.label || '') || /DRS/i.test(a.label || '')) && !/敞篷/.test(a.label || ''));
  if (!list.length) return null;
  // prefer a dedicated wing raise/lower over a DRS flap track; then the more complete timeline
  const wingOnly = list.filter((a) => /尾翼/.test(a.label || '') && !/DRS/i.test(a.label || ''));
  const pool = wingOnly.length ? wingOnly : list;
  return pool.slice().sort((a, b) => (b.frames || 0) - (a.frames || 0) || (b.activeBones || []).length - (a.activeBones || []).length)[0];
}

function spSliderRow(label, attrs, val, lo, hi, step, unit, disp) {
  const fill = ((val - lo) / Math.max(1e-6, hi - lo)) * 100;
  const text = disp != null ? disp : (unit === '%' ? `${Math.round(val * 100)}%` : (unit === '°' ? `${Math.round(val)}°` : (unit === 'x' ? `${Math.round(val * 100) / 100}×` : (unit === 'mm' ? `${Math.round(val * 100) / 100} mm` : `${Math.round(val * 100) / 100}`))));
  return `<div class="fp-slider"><div class="slider-lab">${label}</div><input class="slider" type="range" ${attrs} min="${lo}" max="${hi}" step="${step}" value="${val}" style="--fill:${fill}%"/><div class="fp-val" data-sp-val>${text}</div></div>`;
}

function studioCardHTML(st, i, studioOn) {
  const typeOpts = Object.entries(STUDIO_TYPES).map(([k, v]) => `<option value="${k}" ${st.type === k ? 'selected' : ''}>${v}</option>`).join('');
  const rng = (field, label, val, lo, hi, step, unit, axis = '') => {
    const fill = ((val - lo) / Math.max(1e-6, hi - lo)) * 100;
    const disp = unit === 'mm' ? `${Number(val).toFixed(1)}` : unit === '°' ? `${Math.round(val)}°` : `${Number(val).toFixed(2)}${unit === 'x' ? '×' : ''}`;
    return `<div class="fp-slider"><div class="slider-lab">${label}</div><input class="slider" type="range" data-studio-range="${field}" data-si="${i}" ${axis !== '' ? `data-axis="${axis}"` : ''} min="${lo}" max="${hi}" step="${step}" value="${val}" style="--fill:${fill}%"/><div class="fp-val" data-sp-val>${disp}</div></div>`;
  };
  return `<div class="fp-studio" data-studio="${i}" style="${studioOn && st.enabled ? '' : 'opacity:.62'}">
    <div class="fp-studio-head"><div class="fp-studio-title"><span class="fp-dot ${studioOn && st.enabled ? 'on' : ''}"></span>棚灯 ${i + 1}</div>
      <div class="fp-kv">
        <label class="fp-mini" style="padding:0 6px;gap:3px"><input type="checkbox" data-studio-field="enabled" data-si="${i}" ${st.enabled ? 'checked' : ''}/>开</label>
        <input type="color" data-studio-color="${i}" value="${st.color}" style="width:26px;height:24px;border:0;background:transparent;padding:0" title="灯光颜色" />
        <select class="fp-select" data-studio-field="type" data-si="${i}" style="width:92px">${typeOpts}</select>
        <button class="link-btn" data-studio-reset="${i}" title="将此棚灯恢复为默认设置">重置</button>
      </div></div>
    ${rng('intensity', '亮度', st.intensity, 0, 8, 0.1, 'x')}
    ${rng('pos', '位置 X', st.pos[0], -10, 10, 0.2, 'mm', 0)}
    ${rng('pos', '位置 Y', st.pos[1], -10, 10, 0.2, 'mm', 1)}
    ${rng('pos', '位置 Z', st.pos[2], -10, 10, 0.2, 'mm', 2)}
    ${rng('target', '目标 X', st.target[0], -10, 10, 0.2, 'mm', 0)}
    ${rng('target', '目标 Y', st.target[1], -10, 10, 0.2, 'mm', 1)}
    ${rng('target', '目标 Z', st.target[2], -10, 10, 0.2, 'mm', 2)}
    ${(st.type === 'spot' || st.type === 'area') ? rng('angle', '光束角', st.angle, 10, 80, 1, '°') : ''}
    <label class="check-row" style="padding:5px 0 0;font-size:11px"><input type="checkbox" data-studio-field="shadow" data-si="${i}" ${st.shadow ? 'checked' : ''}/><span>投射阴影</span></label>
  </div>`;
}

function envCustomHTML(sc) {
  if (S.hdriFiles === null || S.hdriFiles === undefined) {
    loadHdriList().then(() => { if (S.settingsOpen) renderScenePanel(); });
  }
  const files = S.hdriFiles || [];
  const curPath = sc.envPath || '';
  const curName = sc.envFile || '';
  const norm = (p) => String(p || '').replace(/\\/g, '/').toLowerCase();
  const curBase = (curPath || curName).split(/[\\/]/).pop();
  let selected = null;
  if (curPath) {
    selected = files.find((f) => {
      const fp = f.path || ((S.hdriDir || '') + '/' + f.name);
      return norm(fp) === norm(curPath) || (f.name === curBase && norm((S.hdriDir || '') + '/' + f.name) === norm(curPath));
    }) || null;
  } else if (curName) {
    selected = files.find((f) => f.name === curName || norm((S.hdriDir || '') + '/' + f.name) === norm(curName)) || null;
  }
  let opts = '';
  if (!selected && curPath) opts += `<option value="${esc(curPath)}" selected>${esc(curPath.split(/[\\/]/).pop())} · 当前</option>`;
  if (files.length) {
    opts += files.map((f) => {
      const v = f.path || f.name;
      return `<option value="${esc(v)}" ${selected === f ? 'selected' : ''}>${esc(f.name)} · ${(f.size / 1048576).toFixed(0)}MB</option>`;
    }).join('');
  } else if (!opts) {
    opts = `<option value="">${S.hdriError ? '扫描失败，请检查文件夹路径' : '该文件夹没有找到 EXR / HDR 文件'}</option>`;
  }
  const dirTxt = S.hdriDir || '';
  const inten = Number(sc.envIntensity) || 1;
  return `<div class="fp-subcard" style="margin-top:8px">
    <div class="fp-row"><span class="fp-lab">文件夹路径</span><div class="fp-kv" style="flex:1;min-width:0"><input class="fp-text" id="spEnvDir" type="text" value="${esc(dirTxt)}" placeholder="例如 D://HDR 或 C://Users//...//Downloads" spellcheck="false" style="flex:1;min-width:0"/><button class="fp-mini" id="spHdriUp" title="打开上一级文件夹" ${S.hdriParent ? '' : 'disabled'}>↑ 上级</button><button class="fp-mini" id="spHdriScan" title="扫描该文件夹中的 EXR / HDR 文件">扫描</button></div></div>
    <div class="fp-row"><span class="fp-lab">环境贴图</span><div class="fp-kv" style="flex:1;min-width:0;justify-content:flex-end"><select class="fp-select" id="spEnvFile" style="flex:1;min-width:0;max-width:230px">${opts}</select><button class="fp-mini" id="spHdriPick" title="打开系统文件选择窗口，可挑选任意位置的 EXR / HDR">浏览选择…</button></div></div>
    <div class="fp-slider"><div class="slider-lab">环境亮度</div><input class="slider" type="range" data-scene-range="envIntensity" min="0.2" max="3" step="0.05" value="${inten}" style="--fill:${((inten - 0.2) / 2.8) * 100}%"/><div class="fp-val" data-scene-val="envIntensity">${inten.toFixed(2)}×</div></div>
    <p class="fp-note" style="margin-top:4px">不再局限于系统「下载」文件夹：可直接在上方输入任意文件夹路径并点「扫描」，或点「浏览选择…」在系统文件选择窗口中挑选任意位置的 <code>.exr</code> / <code>.hdr</code>。首次选择会用 Blender 生成 2K HDR 预览并缓存（保留高动态范围光照），导出 Blender 工程时直接引用原始 EXR / HDR 作为世界环境。</p>
  </div>`;
}

function animSlotsHTML() {
  const slots = S.animSlots || [];
  const anims = S.availableAnims || [];
  if (!slots.length) return `<p class="fp-note" style="margin:4px 0">还没有槽位：点击「＋ 添加槽位」开始组合动画。</p>`;
  return slots.map((sl, i) => {
    const key = 'slot:' + sl.id;
    const playing = S.viewer && S.viewer.layerPlaying ? S.viewer.layerPlaying(key) : false;
    const opts = ['<option value="">选择动画…</option>', ...anims.map((a) => `<option value="${esc(a.id)}" ${sl.animId === a.id ? 'selected' : ''}>${esc(a.label)}${animOptTag(a)}${a.group === 'common' ? ' · 通用' : ''}</option>`)].join('');
    return `<div class="slot-anim-row" data-slot-row="${esc(sl.id)}">
      <div class="slot-anim-idx">${i + 1}</div>
      <select class="fp-select slot-anim-sel" data-slot-anim="${esc(sl.id)}">${opts}</select>
      <label class="fp-mini" style="padding:0 6px;gap:3px" title="倒放该槽位动画"><input type="checkbox" data-slot-rev="${esc(sl.id)}" ${sl.reverse ? 'checked' : ''}/>倒放</label>
      <button class="fp-mini ${playing ? 'active' : ''}" data-slot-play="${esc(sl.id)}" ${sl.animId ? '' : 'disabled'} title="${playing ? '停止这个槽位' : '单独播放这个槽位（可与其它槽位叠加）'}">${playing ? '■' : '▶'}</button>
      <button class="fp-mini danger" data-slot-remove="${esc(sl.id)}" title="移除槽位">✕</button>
    </div>`;
  }).join('');
}

function renderScenePanel() {
  const el = $('#scenePanel');
  if (!el || !S.manifest || !S.cfg) return;
  ensureAllCfg();
  const keep = el.scrollTop;
  const sc = S.scene, lc = S.cfg.lights, ug = S.cfg.underglow, ex = S.cfg.exhaust;
  const info = lightFixtureInfo(S.cfg);
  const ls = sc.lights;
  const doorL = doorAnimFor('L'), doorR = doorAnimFor('R');
  const roofA = roofAnimFor(), wingA = wingAnimFor();
  const animList = S.availableAnims || [];
  const animOpts = ['<option value="">静态预览（不播放）</option>', ...animList.map((a) => `<option value="${esc(a.id)}" ${S.currentAnimId === a.id ? 'selected' : ''}>${esc(a.label)}${animOptTag(a)} · ${a.frames} 帧</option>`)].join('');
  const exhaustReady = info.exhaust.ready;
  const ugReady = !!(ug.installed && info.underglow.ready && Object.values(ug.zones || {}).some(Boolean));
  const lightBtn = (key, label, on, sub, color) => {
    const dis = key === 'underglow' && !ug.installed;
    return `<button class="fp-mini ${on ? 'active' : ''}" data-light-toggle="${key}" title="${esc(label)}${dis ? '（未安装）' : ''}"><span class="fp-emoji" style="background:${esc(color)};border-color:rgba(255,255,255,.45)"></span>${label}${on ? ' 开' : ' 关'}</button>`;
  };
  const doorBtn = (side, anim) => {
    const open = !!S.doors[side];
    return `<button class="fp-mini ${open ? 'active' : ''}" data-door-side="${side}" data-door-act="${open ? 'close' : 'open'}" ${anim ? '' : 'disabled title="该车没有可用的车门动画"'}>${LIGHT_NAMES_DOOR[side]}：${open ? '关闭' : '打开'}</button>`;
  };
  const toggleBtn = (kind, anim, span) => {
    if (!anim) return '';
    const open = !!(S.toggles && S.toggles[kind]);
    const text = kind === 'roof' ? `敞篷车顶：${open ? '关闭' : '打开'}` : `尾翼：${open ? '收起' : '升起'}`;
    const tip = kind === 'roof' ? '正放敞篷动画并停在末帧（打开）/ 倒放回起始帧（关闭），组合动画自动同步' : '正放尾翼动画并停在末帧（升起）/ 倒放回起始帧（收起）';
    return `<button class="fp-mini ${open ? 'active' : ''}" data-toggle-kind="${kind}" data-toggle-act="${open ? 'close' : 'open'}" title="${esc(tip)}" ${span ? 'style="grid-column:1/-1"' : ''}>${text}</button>`;
  };
  const tglBtns = (roofA ? toggleBtn('roof', roofA, !wingA) : '') + (wingA ? toggleBtn('wing', wingA, !roofA) : '');
  const envs = [['dark', '暗棚'], ['dawn', '清晨'], ['day', '白昼'], ['dusk', '傍晚'], ['midnight', '午夜']];
  const steer = Math.round((Number(S.cfg.steer.angle) || 0) * 10) / 10;
  const accentPresets = ['#ff5b1f', '#ffcb3d', '#55e6a5', '#4f8fd6', '#b06bff', '#ff4f8b'];
  const presetList = (S.scenePresets || []).map((p, i) => `<div class="fp-preset"><b>${esc(p.name)}</b><div class="fp-kv"><button class="fp-mini" data-scene-preset-load="${i}">载入</button><button class="fp-mini danger" data-scene-preset-del="${i}">✕</button></div></div>`).join('') || '<p class="fp-note">还没有保存的场景预设。</p>';
  el.innerHTML = `
    <div class="fp-head"><div class="fp-title">场景与设置<small>SCENE &amp; LIGHTING</small></div><button class="fp-close" id="scenePanelClose" title="关闭">✕</button></div>

    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>01</span>车灯控制</div><div class="fp-kv"><span class="fp-tag">默认关闭</span><button class="fp-mini ghost" data-light-all="off">全关</button></div></div>
      <div class="fp-grid3">
        ${lightBtn('head', '头灯', ls.head, '', lc.head.color)}
        ${lightBtn('tail', '尾灯', ls.tail, '', lc.tail.color)}
        ${lightBtn('reverse', '倒车灯', ls.reverse, '', lc.reverse.color)}
        ${lightBtn('interior', '内饰灯', ls.interior, '', lc.interior.color)}
        ${lightBtn('underglow', '底盘灯', ls.underglow, '', ug.color)}
      </div>
      <p class="fp-note">头灯按 <code>TEX_Light_On_D × TEX_Light_Mask.R</code> 点亮并投射光束；尾灯 <code>.G</code> 自发光；倒车灯 <code>.B</code>；内饰灯复用 <code>TEX_Details_INT_D</code>（<code>ARM.R</code> 遮罩）自然点亮。${ug.installed ? (info.underglow.source === 'missing' ? ' 底盘灯未检测到专用安装位，使用车身轮廓估算（冗余）。' : '') : ' 底盘灯尚未安装：请先到外观页「灯光 / 底盘灯 / 排气」安装。'}</p>
    </div>

    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>02</span>车门与动画</div><span class="fp-tag">${sc.animStopEnd !== false ? '播完即停' : '循环'}</span></div>
      <div class="fp-grid2">${doorBtn('L', doorL)}${doorBtn('R', doorR)}</div>
      ${tglBtns ? `<div class="fp-grid2" style="margin-top:6px">${tglBtns}</div>` : ''}
      <p class="fp-note">两侧车门分别控制：打开=正放该侧车门动画并停在末帧，关闭=倒放回起始帧；互不影响（只驱动所选侧的门骨骼）。${tglBtns ? ' 敞篷车顶 / 尾翼同理：打开（升起）=正放停在末帧，关闭（收起）=倒放回起始帧；由多段配合的动画（如软顶 + 后舱盖）会自动同步驱动伴随动画。' : ''}</p>
      <div class="fp-row" style="margin-top:9px"><select class="fp-select" id="spAnimSelect" style="flex:1">${animOpts}</select></div>
      <div class="fp-grid4" style="margin-top:6px">
        <button class="fp-mini" data-sp-anim="play" ${S.currentAnimId ? '' : 'disabled'}>▶ 正放</button>
        <button class="fp-mini" data-sp-anim="reverse" ${S.currentAnimId ? '' : 'disabled'}>◀ 倒放</button>
        <button class="fp-mini" data-sp-anim="stop">■ 停止</button>
        <label class="fp-mini" style="gap:4px"><input type="checkbox" id="spAnimStopEnd" ${sc.animStopEnd !== false ? 'checked' : ''}/>播完即停</label>
      </div>
      <p class="fp-note">普通动画默认播完停在末帧（不循环）；需要循环可取消「播完即停」。倒放从末帧播回起点，同样播完即停。</p>
      <div class="fp-subhead" style="margin-top:12px"><span>动画合成槽位</span><span class="fp-tag">可叠加 · 可按序连播</span></div>
      <div class="slot-anim-list" id="spAnimSlots">${animSlotsHTML()}</div>
      <div class="fp-grid4" style="margin-top:6px">
        <button class="fp-mini" data-slot-add="1">＋ 添加槽位</button>
        <button class="fp-mini fp-btn-primary" data-slot-seq="1" ${(S.animSlots || []).some((sl) => sl.animId) ? '' : 'disabled'}>▶ 连续播放</button>
        <button class="fp-mini" data-slot-stop="1">■ 全部停止</button>
        <button class="fp-mini" data-slot-reset="1" title="清空所有槽位">清空槽位</button>
      </div>
      <p class="fp-note">每个槽位控制一处动画（例如左车门、右车门、尾翼 / 空气刹车）。点击槽位右侧「播放」可与其他槽位同时叠加播放（各自动画只驱动自己的骨骼）；「连续播放」会按槽位从上到下的顺序，等上一段播完再自动播下一段，避免相互冲突。标注「组合」的动画表示由多段同帧数的动画配合完成（如敞篷软顶 + 后舱盖），播放时会自动同步驱动全部伴随动画。</p>
    </div>

    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>03</span>引擎与排气</div><span class="fp-tag ${exhaustReady ? 'ok' : 'warn'}">${exhaustReady ? '燃油车 · 排气就绪' : '电动车 · 无排气'}</span></div>
      <div class="fp-grid2">
        <button class="fp-mini ${S.engineOn ? 'active' : ''}" id="spEngineToggle" ${exhaustReady ? '' : 'disabled'}>${S.engineOn ? '关闭引擎' : '启动引擎'}</button>
        <button class="fp-mini" id="spBackfireBtn" ${exhaustReady ? '' : 'disabled'}>回火</button>
      </div>
      <p class="fp-note">${exhaustReady ? `启动引擎后排气管会持续排出淡淡烟雾；回火喷出短促火焰与烟雾。颜色 <b style="color:${esc(ex.color)}">${esc(String(ex.color).toUpperCase())}</b> 在外观页可调。` : (info.sources.exhaust === 'missing' ? '未检测到排气安装位：按规则默认视为电动车，不播放烟雾与回火。可到外观页「灯光 / 底盘灯 / 排气」开启排气冗余兼容并勾选安装后手动定位。' : '当前未安装排气；可到外观页重新勾选「安装排气」。')}</p>
    </div>

    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>04</span>前轮转向</div><div class="fp-kv"><button class="link-btn" id="spSteerReset">回正</button><div class="fp-tag acc" data-sp-steer-val>${steer > 0 ? '+' : ''}${steer}°</div></div></div>
      ${spSliderRow('前轮角度', 'data-sp-steer', steer, -40, 40, 1, '°')}
      <p class="fp-note">调整前轮方向并联动方向盘骨骼旋转（约 10 倍角度）；导出时可选是否带上前轮转向角度。</p>
    </div>

    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>05</span>场景与棚灯</div><span class="fp-tag">${(envs.find((e) => e[0] === sc.env) || envs[0])[1]}</span></div>
      <div class="fp-grid2">
        <label class="fp-mini" style="justify-content:space-between;padding:0 10px;gap:6px"><span>阴影</span><input type="checkbox" id="spShadows" ${sc.shadows ? 'checked' : ''}/></label>
        <label class="fp-mini" style="justify-content:space-between;padding:0 10px;gap:6px"><span>环境光吸收 AO</span><input type="checkbox" id="spAO" ${sc.ao ? 'checked' : ''}/></label>
      </div>
      <label class="fp-mini" style="justify-content:space-between;padding:0 10px;gap:6px;margin-top:6px;width:100%" title="时间性抗锯齿：轻量、低开销，静止画面更干净，移动时自动降低历史权重避免拖影"><span>TAA 抗锯齿<small style="opacity:.6;margin-left:6px">轻量时间抗锯齿</small></span><input type="checkbox" id="spTAA" ${sc.taa ? 'checked' : ''}/></label>
      <div class="fp-slider" style="margin-top:8px"><div class="slider-lab">阴影柔和度</div><input class="slider" type="range" data-scene-range="shadowSoft" min="0" max="3" step="0.1" value="${sc.shadowSoft}" style="--fill:${((sc.shadowSoft) / 3) * 100}%"/><div class="fp-val" data-scene-val="shadowSoft">${Number(sc.shadowSoft).toFixed(1)}</div></div>
      <div class="fp-slider"><div class="slider-lab">雾气浓度</div><input class="slider" type="range" data-scene-range="fogDensity" min="0" max="1" step="0.01" value="${Number(sc.fogDensity || 0).toFixed(2)}" style="--fill:${Number(sc.fogDensity || 0) * 100}%"/><div class="fp-val" data-scene-val="fogDensity">${Number(sc.fogDensity || 0).toFixed(2)}</div></div>
      <div class="fp-row"><span class="fp-lab">渲染精度</span><select class="fp-select" id="spRenderScale">${[0.5, 0.75, 1, 1.5, 2].map((v) => `<option value="${v}" ${Math.abs(sc.renderScale - v) < 0.01 ? 'selected' : ''}>${v}× ${v <= 0.75 ? '省电' : v <= 1 ? '标准' : '高清'}</option>`).join('')}</select></div>
      <div class="fp-row"><span class="fp-lab">场景外壳</span><div class="fp-grid5" style="margin-left:auto">${envs.map(([k, lbl]) => `<button class="fp-mini ${sc.env === k ? 'active' : ''}" data-env="${k}">${lbl}</button>`).join('')}<button class="fp-mini ${sc.env === 'custom' ? 'active' : ''}" data-env="custom" title="使用下载文件夹中的 EXR / HDR 环境贴图">自定义</button></div></div>
      ${sc.env === 'custom' ? envCustomHTML(sc) : ''}
      <div class="fp-row" style="margin-top:10px"><span class="fp-lab">棚灯（最多 3 盏）</span><div class="fp-kv"><label class="fp-mini" style="padding:0 10px;gap:5px"><input type="checkbox" id="spStudioOn" ${sc.studioOn ? 'checked' : ''}/>启用棚灯</label><button class="link-btn" id="spResetStudio">棚灯恢复默认</button></div></div>
      ${sc.studio.map((st, i) => studioCardHTML(st, i, sc.studioOn)).join('')}
      <p class="fp-note">每个棚灯可单独开关、选择类型（平行光 / 点光 / 聚光 / 柔光面光）、颜色、亮度、位置与朝向目标；位置与目标坐标为预览场景坐标（米）。AO 为屏幕空间环境光遮蔽（亮处减弱、透过玻璃自动抑制并略微压暗内饰）；TAA 为轻量时间抗锯齿；阴影使用柔和阴影贴图，可用「阴影柔和度」调节软硬；雾气浓度会影响远景空气感与头灯丁达尔光束强度。自定义环境会读取 <code>下载</code> 文件夹里的 EXR / HDR 贴图，并保留其高动态范围光照信息用于车漆反射与环境照明。</p>
    </div>

    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>06</span>场景预设</div><button class="link-btn" id="scenePresetReset">恢复默认场景</button></div>
      <div class="fp-row"><input class="fp-text" id="scenePresetName" placeholder="预设名称，例如 傍晚蓝调" /><button class="fp-mini fp-btn-primary" id="scenePresetSave">保存</button></div>
      <div style="margin-top:6px">${presetList}</div>
      <p class="fp-note">保存当前场景外壳、棚灯、阴影 / AO / 精度、播完即停与车灯开关；载入后可继续微调。</p>
    </div>

    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>07</span>界面主题</div><button class="link-btn" id="themeReset">恢复默认</button></div>
      <div class="fp-row"><span class="fp-lab">明暗模式</span><div class="fp-grid2" style="margin-left:auto"><button class="fp-mini ${S.theme.mode === 'dark' ? 'active' : ''}" data-theme-mode="dark">深色</button><button class="fp-mini ${S.theme.mode === 'light' ? 'active' : ''}" data-theme-mode="light">浅色</button></div></div>
      <div class="fp-row"><span class="fp-lab">主题色（高亮）</span><div class="fp-kv">${accentPresets.map((c) => `<button class="fp-emoji ${S.theme.accent.toLowerCase() === c ? 'on' : ''}" data-theme-accent="${c}" style="background:${c};${S.theme.accent.toLowerCase() === c ? 'box-shadow:0 0 0 2px #fff' : ''}"></button>`).join('')}<input type="color" id="themeAccentPicker" value="${S.theme.accent}" style="width:28px;height:24px;border:0;background:transparent;padding:0" /></div></div>
    </div>`;
  el.scrollTop = keep;
}

function applyLightToggle(kind) {
  ensureAllCfg();
  const ls = S.scene.lights;
  if (kind === 'underglow') {
    const info = lightFixtureInfo(S.cfg);
    if (!S.cfg.underglow.installed) { toast('请先在外观页「灯光 / 底盘灯 / 排气」安装底盘灯'); return; }
    if (!info.underglow.ready) { toast('底盘灯需要开启冗余兼容或选择至少一个发光位置'); return; }
  }
  ls[kind] = !ls[kind];
  saveJson('nfs_garage_scene', S.scene);
  S.viewer.setLightState(ls);
  renderScenePanel();
}

function applySceneChange() {
  saveJson('nfs_garage_scene', S.scene);
  S.viewer.applySceneState(S.scene);
}

function renderPhotoPanel() {
  const el = $('#photoPanel'); if (!el) return;
  const p = S.photo || defaultPhoto();
  const keep = el.scrollTop;
  const rng = (key, label, lo, hi, step, unit, disp) => {
    const val = Number(p[key]) || 0;
    const fill = ((val - lo) / (hi - lo)) * 100;
    return `<div class="fp-slider"><div class="slider-lab">${label}</div><input class="slider" type="range" data-photo-range="${key}" min="${lo}" max="${hi}" step="${step}" value="${val}" style="--fill:${fill}%"/><div class="fp-val" data-photo-val="${key}">${disp}</div></div>`;
  };
  const filters = [['none', '原图（无滤镜）'], ['film', '胶片'], ['mono', '黑白'], ['noir', '高反差黑白'], ['vintage', '复古'], ['cool', '冷调'], ['warm', '暖调'], ['cyber', '赛博'], ['vivid', '鲜艳']];
  const resList = ['1280x720', '1920x1080', '2560x1440', '3840x2160', '1080x1080', '1440x1440'];
  if (!resList.includes(p.resolution)) resList.push(p.resolution);
  el.innerHTML = `
    <div class="fp-head"><div class="fp-title">拍照模式<small>PHOTO MODE</small></div><div class="fp-head-btns"><button class="fp-close" id="photoHide" title="隐藏拍照设置，专注架设摄像机">–</button><button class="fp-close" id="photoExit" title="退出拍照模式">✕</button></div></div>
    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>01</span>调色与滤镜</div><button class="link-btn" id="photoReset">重置</button></div>
      <div class="fp-row"><span class="fp-lab">滤镜</span><select class="fp-select" data-photo-field="filter" style="flex:1;max-width:170px">${filters.map(([k, v]) => `<option value="${k}" ${p.filter === k ? 'selected' : ''}>${v}</option>`).join('')}</select></div>
      ${rng('exposure', '曝光', -2, 2, 0.05, '', (Number(p.exposure) >= 0 ? '+' : '') + Number(p.exposure).toFixed(2))}
      ${rng('contrast', '对比度', -1, 1, 0.02, '', (Number(p.contrast) >= 0 ? '+' : '') + Number(p.contrast).toFixed(2))}
      ${rng('saturation', '饱和度', -1, 1, 0.02, '', (Number(p.saturation) >= 0 ? '+' : '') + Number(p.saturation).toFixed(2))}
      ${rng('temperature', '色温', -100, 100, 1, '', Math.round(Number(p.temperature)) + '')}
      ${rng('tint', '色调', -100, 100, 1, '', Math.round(Number(p.tint)) + '')}
    </div>
    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>02</span>镜头与景深</div><button class="link-btn" id="photoResetLens">恢复默认</button></div>
      ${rng('aperture', '光圈（景深强度）', 0, 1, 0.01, '', (Number(p.aperture) * 100).toFixed(0) + '%')}
      ${rng('focus', '对焦距离', 0.5, 30, 0.05, 'm', Number(p.focus || 6).toFixed(2) + ' m')}
      <div class="fp-grid2" style="margin-top:4px"><button class="fp-mini" id="photoFocusCenter" title="对画面中心的物体自动对焦">◎ 对焦到画面中心</button><button class="fp-mini" id="photoFocusHintBtn" disabled style="opacity:.78">在画面上单击即可对焦</button></div>
      <p class="fp-note" style="margin-top:5px">景深由真实深度缓冲计算：只有偏离对焦距离的物体才会虚化，前景 / 背景过渡自然。关闭光圈（0%）即为全清晰。</p>
      ${rng('vignette', '暗角', 0, 1, 0.01, '', (Number(p.vignette) * 100).toFixed(0) + '%')}
      ${rng('sharpen', '锐度', 0, 2.5, 0.05, '', Number(p.sharpen).toFixed(2))}
      ${rng('fov', '焦距（视角）', 12, 100, 1, '°', Math.round(p.fov || 34) + '°')}
    </div>
    <div class="fp-sec">
      <div class="fp-sec-head"><div class="fp-sec-title"><span>03</span>输出设置</div><button class="link-btn" id="photoResetOut">恢复默认</button></div>
      <div class="fp-row"><span class="fp-lab">分辨率</span><select class="fp-select" data-photo-field="resolution">${resList.map((r) => `<option value="${r}" ${p.resolution === r ? 'selected' : ''}>${r.split('x')[0]} × ${r.split('x')[1]}</option>`).join('')}</select></div>
      <div class="fp-row"><span class="fp-lab">文件格式</span><select class="fp-select" data-photo-field="format"><option value="png" ${p.format === 'png' ? 'selected' : ''}>PNG（无损）</option><option value="jpeg" ${p.format === 'jpeg' ? 'selected' : ''}>JPEG</option><option value="webp" ${p.format === 'webp' ? 'selected' : ''}>WebP</option></select></div>
      <div class="fp-row"><span class="fp-lab">图像质量</span><input type="range" class="slider" data-photo-range="quality" min="0.4" max="1" step="0.02" value="${p.quality}" style="flex:1;--fill:${((p.quality - 0.4) / 0.6) * 100}%"/></div>
      <div class="fp-grid2" style="margin-top:9px"><button class="fp-mini fp-btn-primary" id="photoCapture" style="height:34px">拍照并下载</button><button class="fp-mini" id="photoExit2" style="height:34px">退出拍照</button></div>
      <p class="fp-note">WASD 移动 · Q/E 升降（Shift 加速）· 左键拖动旋转场景 · 右键拖动旋转镜头 · 左键单击画面对焦 · 滚轮调整视角。照片以所选分辨率离屏渲染，应用当前景深（光圈 + 对焦距离）/ 调色 / 滤镜 / 暗角 / 锐度后直接下载。</p>
    </div>`;
  el.scrollTop = keep;
  if (S.photoMode) notePhotoPanelActivity();
}

function photoCssFilter(p) {
  if (!p) return 'none';
  let exp = 1 + (Number(p.exposure) || 0) * 0.4;
  let con = 1 + (Number(p.contrast) || 0);
  let sat = 1 + (Number(p.saturation) || 0);
  let sepia = 0, gray = 0, hue = 0, blur = 0;  // aperture is handled as depth-of-field in the post shader
  switch (p.filter) {
    case 'film': con *= 1.08; sat *= 0.9; sepia = 0.18; break;
    case 'mono': gray = 1; con *= 1.1; break;
    case 'noir': gray = 1; con *= 1.38; sat *= 0.8; break;
    case 'vintage': sepia = 0.45; con *= 0.94; exp *= 1.05; sat *= 0.85; break;
    case 'cool': hue = -10; sat *= 0.95; con *= 1.05; break;
    case 'warm': sepia = 0.16; sat *= 1.12; exp *= 1.03; break;
    case 'cyber': sat *= 1.35; con *= 1.14; hue = 6; break;
    case 'vivid': sat *= 1.45; con *= 1.1; break;
  }
  const f = [];
  if (Math.abs(exp - 1) > 0.001) f.push(`brightness(${exp.toFixed(3)})`);
  if (Math.abs(con - 1) > 0.001) f.push(`contrast(${con.toFixed(3)})`);
  if (Math.abs(sat - 1) > 0.001) f.push(`saturate(${Math.max(0, sat).toFixed(3)})`);
  if (sepia > 0) f.push(`sepia(${sepia})`);
  if (gray > 0) f.push(`grayscale(${gray})`);
  if (hue) f.push(`hue-rotate(${hue}deg)`);
  if (blur > 0.01) f.push(`blur(${blur.toFixed(2)}px)`);
  return f.length ? f.join(' ') : 'none';
}

function photoDisp(key, v) {
  if (key === 'exposure') return (Number(v) >= 0 ? '+' : '') + Number(v).toFixed(2);
  if (key === 'contrast' || key === 'saturation') return (Number(v) >= 0 ? '+' : '') + Number(v).toFixed(2);
  if (key === 'temperature' || key === 'tint') return String(Math.round(Number(v)));
  if (key === 'aperture' || key === 'vignette') return (Number(v) * 100).toFixed(0) + '%';
  if (key === 'sharpen') return Number(v).toFixed(2);
  if (key === 'focus') return Number(v).toFixed(2) + ' m';
  if (key === 'fov') return Math.round(Number(v)) + '°';
  if (key === 'quality') return Math.round(Number(v) * 100) + '%';
  return String(v);
}

function syncPhotoUI() {
  if (!S.viewer || !S.photo) return;
  const fov = S.viewer.photo && S.viewer.photo.active ? S.viewer.photo.fov : (Number(S.photo.fov) || 34);
  S.photo.fov = Math.round(fov);
  const fr = document.querySelector('[data-photo-range="fov"]');
  if (fr) { fr.value = S.photo.fov; fr.style.setProperty('--fill', (((S.photo.fov - 12) / 88) * 100) + '%'); }
  const fv = document.querySelector('[data-photo-val="fov"]'); if (fv) fv.textContent = S.photo.fov + '°';
  const focus = Math.max(0.5, Math.min(30, Number(S.photo.focus) || 6));
  S.photo.focus = focus;
  if (S.viewer.photo) S.viewer.photo.focus = focus;
  const fr2 = document.querySelector('[data-photo-range="focus"]');
  if (fr2) { fr2.value = focus; fr2.style.setProperty('--fill', (((focus - 0.5) / 29.5) * 100) + '%'); }
  const fv2 = document.querySelector('[data-photo-val="focus"]'); if (fv2) fv2.textContent = focus.toFixed(2) + ' m';
  const ap = document.querySelector('[data-photo-range="aperture"]');
  if (ap) { ap.value = S.photo.aperture; ap.style.setProperty('--fill', (Number(S.photo.aperture) * 100) + '%'); }
  const av = document.querySelector('[data-photo-val="aperture"]'); if (av) av.textContent = (Number(S.photo.aperture) * 100).toFixed(0) + '%';
}

function setPhotoPanelVisible(show) {
  const pn = $('#photoPanel'), rs = $('#photoRestore');
  if (pn) pn.classList.toggle('user-hidden', !show);
  if (rs) rs.hidden = !!show;
  if (show) notePhotoPanelActivity();
  else { clearTimeout(S._photoDimTimer); if (pn) pn.classList.remove('panel-dim'); }
}

function notePhotoPanelActivity() {
  const pn = $('#photoPanel'); if (!pn) return;
  pn.classList.remove('panel-dim');
  clearTimeout(S._photoDimTimer);
  if (pn.hidden || pn.classList.contains('user-hidden')) return;
  S._photoDimTimer = setTimeout(() => {
    const el = $('#photoPanel');
    if (!el || el.hidden || el.classList.contains('user-hidden')) return;
    if (!el.matches(':hover')) el.classList.add('panel-dim');
  }, 1800);
}

function enterPhotoMode() {
  if (!S.viewer || !S.manifest) return;
  closeScenePanel();
  renderPhotoPanel();
  S.photoMode = true;
  S.viewer.enterPhoto();
  setPhotoPanelVisible(true);
  syncPhotoUI();
}

function exitPhotoMode() {
  if (!S.viewer) return;
  S.viewer.exitPhoto();
  S.photoMode = false;
  clearTimeout(S._photoDimTimer);
  const pn = $('#photoPanel'); if (pn) { pn.classList.remove('panel-dim'); pn.classList.add('user-hidden'); }
  const rs = $('#photoRestore'); if (rs) rs.hidden = true;
  savePhotoState();
}

function closeScenePanel() {
  S.settingsOpen = false;
  const sp = $('#scenePanel'); if (sp) sp.hidden = true;
  const btn = $('#btnSceneSettings'); if (btn) btn.classList.remove('active');
}

function openScenePanel() {
  if (!S.manifest || !S.cfg) return;
  if (S.photoMode) exitPhotoMode();
  S.settingsOpen = true;
  const sp = $('#scenePanel'); if (sp) sp.hidden = false;
  const btn = $('#btnSceneSettings'); if (btn) btn.classList.add('active');
  renderScenePanel();
}

function toggleScenePanel() { if (S.settingsOpen) closeScenePanel(); else openScenePanel(); }

function saveScenePreset() {
  const inp = $('#scenePresetName');
  const name = ((inp && inp.value) || '').trim() || `场景 ${new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })}`;
  S.scenePresets = S.scenePresets || [];
  S.scenePresets.unshift({ name, scene: clone(S.scene) });
  S.scenePresets = S.scenePresets.slice(0, 20);
  saveJson('nfs_garage_scene_presets', S.scenePresets);
  renderScenePanel();
  toast(`场景预设「${name}」已保存`, 'ok');
}

function loadScenePreset(i) {
  const p = (S.scenePresets || [])[i];
  if (!p || !p.scene) return;
  S.scene = normSceneState(clone(p.scene));
  if (!Array.isArray(S.scene.studio) || !S.scene.studio.length) S.scene.studio = defaultScene().studio;
  saveJson('nfs_garage_scene', S.scene);
  S.viewer.applySceneState(S.scene);
  S.viewer.setLightState(S.scene.lights);
  if (S.engineOn && !lightFixtureInfo(S.cfg).exhaust.ready) { S.engineOn = false; S.viewer.setEngine(false); }
  renderScenePanel();
  toast(`已载入场景预设「${p.name}」`, 'ok');
}

function bindScenePanelEvents() {
  const panel = $('#scenePanel'); if (!panel) return;
  panel.addEventListener('click', async (e) => {
    const t = e.target;
    if (t.closest('#scenePanelClose')) { closeScenePanel(); return; }
    if (t.closest('#spSteerReset')) {
      ensureAllCfg(); S.cfg.steer.angle = 0; S.presetId = null;
      S.viewer.setSteer(0); renderScenePanel(); updateMeta(); return;
    }
    // ---- animation slots ----
    if (t.closest('[data-slot-add]')) { S.animSlots.push(newAnimSlot()); saveAnimSlots(); renderScenePanel(); return; }
    if (t.closest('[data-slot-reset]')) { if (S.viewer) S.viewer.stopSequence(); S.animSlots = [newAnimSlot()]; saveAnimSlots(); renderScenePanel(); return; }
    const slotRem = t.closest('[data-slot-remove]');
    if (slotRem) {
      const uid = slotRem.dataset.slotRemove;
      if (S.viewer) S.viewer.stopLayer('slot:' + uid);
      S.animSlots = S.animSlots.filter((x) => x.id !== uid);
      if (!S.animSlots.length) S.animSlots = [newAnimSlot()];
      saveAnimSlots(); renderScenePanel(); return;
    }
    const slotPlay = t.closest('[data-slot-play]');
    if (slotPlay) {
      const uid = slotPlay.dataset.slotPlay;
      const sl = S.animSlots.find((x) => x.id === uid);
      if (!sl) return;
      const key = 'slot:' + uid;
      if (S.viewer.layerPlaying(key)) { S.viewer.stopLayer(key); return; }
      const anim = (S.availableAnims || []).find((a) => a.id === sl.animId);
      if (!anim) { toast('请先为该槽位选择一段动画', 'err'); return; }
      await S.viewer.playLayer(anim, { key, reverse: !!sl.reverse, loop: false, stopPrimary: true });
      renderScenePanel(); return;
    }
    if (t.closest('[data-slot-stop]')) { if (S.viewer) S.viewer.clearLayers(); renderScenePanel(); return; }
    if (t.closest('[data-slot-seq]')) {
      const steps = [];
      for (const sl of (S.animSlots || [])) {
        if (!sl.animId) continue;
        const anim = (S.availableAnims || []).find((a) => a.id === sl.animId);
        if (anim) steps.push({ anim, reverse: !!sl.reverse, key: 'slot:' + sl.id });
      }
      if (!steps.length) { toast('请先为至少一个槽位选择动画', 'err'); return; }
      toast(`开始按槽位顺序连续播放 ${steps.length} 个动画…`, 'ok');
      S.viewer.playSlotSequence(steps);
      return;
    }
    // ---- studio / theme / env resets ----
    if (t.closest('#themeReset')) {
      S.theme = { mode: 'dark', accent: '#ff5b1f' }; applyTheme();
      if (S.viewer && S.viewer.accentRing) S.viewer.accentRing.color.set(S.theme.accent);
      renderScenePanel(); return;
    }
    if (t.closest('#spResetStudio')) {
      S.scene.studio = clone(defaultScene().studio); S.scene.studioOn = true;
      applySceneChange(); renderScenePanel(); toast('棚灯已恢复默认'); return;
    }
    const stReset = t.closest('[data-studio-reset]');
    if (stReset) {
      const i = Number(stReset.dataset.studioReset);
      S.scene.studio[i] = clone(defaultScene().studio[i]);
      applySceneChange(); renderScenePanel(); return;
    }
    if (t.closest('#spHdriScan')) {
      const inp = document.querySelector('#spEnvDir');
      const dir = inp ? inp.value.trim() : (S.hdriDir || '');
      await loadHdriList(true, dir || null);
      renderScenePanel();
      if (S.hdriError) toast(S.hdriError, 'err');
      else toast(`扫描到 ${(S.hdriFiles || []).length} 个 EXR / HDR 环境贴图`, 'ok');
      return;
    }
    if (t.closest('#spHdriUp')) {
      if (!S.hdriParent) return;
      await loadHdriList(true, S.hdriParent);
      renderScenePanel();
      if (S.hdriError) toast(S.hdriError, 'err');
      return;
    }
    if (t.closest('#spHdriPick')) {
      if (S.hdriPicking) return;
      S.hdriPicking = true;
      toast('请在系统弹出的窗口中选择 EXR / HDR 环境贴图…', 'ok');
      try {
        const r = await api('/api/hdri/pick', { method: 'POST', body: JSON.stringify({ dir: S.hdriDir || '', path: S.scene.envPath || '' }) });
        if (r && r.error) toast(r.error, 'err');
        else if (r && r.path) {
          S.scene.env = 'custom';
          S.scene.envPath = r.path;
          S.scene.envFile = r.name || '';
          S.hdriPicking = false;
          saveJson('nfs_garage_scene', S.scene);
          await loadHdriList(true, r.dir || null);
          if (S.viewer) S.viewer.applySceneState(S.scene);
          renderScenePanel();
          toast(`已选择环境贴图：${r.name || r.path}`, 'ok');
          return;
        }
      } catch (e) {
        toast('打开文件选择窗口失败：' + ((e && e.message) || e), 'err');
      }
      S.hdriPicking = false;
      return;
    }
    if (t.closest('[data-light-all="off"]')) {
      S.scene.lights = { head: false, tail: false, reverse: false, interior: false, underglow: false };
      saveJson('nfs_garage_scene', S.scene);
      S.viewer.setLightState(S.scene.lights);
      renderScenePanel(); return;
    }
    const lt = t.closest('[data-light-toggle]');
    if (lt) { applyLightToggle(lt.dataset.lightToggle); return; }
    const tgl = t.closest('[data-toggle-kind]');
    if (tgl) {
      const kind = tgl.dataset.toggleKind, open = tgl.dataset.toggleAct === 'open';
      const anim = kind === 'roof' ? roofAnimFor() : wingAnimFor();
      if (!anim) { toast(kind === 'roof' ? '该车没有可用的敞篷动画' : '该车没有可用的尾翼动画', 'err'); return; }
      S.currentAnimId = anim.id;
      const sel0 = $('#animSelect'); if (sel0) sel0.value = anim.id;
      updateAnimTuneUI();
      const ok = await S.viewer.playToggle(kind, anim, open, 1.0);
      if (ok) {
        S.toggles[kind] = open;
        renderScenePanel();
      }
      return;
    }
    const door = t.closest('[data-door-side]');
    if (door) {
      const side = door.dataset.doorSide, open = door.dataset.doorAct === 'open';
      const anim = doorAnimFor(side);
      if (!anim) { toast('该车没有可用的车门动画', 'err'); return; }
      S.currentAnimId = anim.id;
      const sel = $('#animSelect'); if (sel) sel.value = anim.id;
      updateAnimTuneUI();
      const ok = await S.viewer.playDoor(anim, side, open, 1.0);
      if (ok) {
        S.doors[side] = open;
        const cb = $('#animLoop'); if (cb) cb.checked = !(S.scene.animStopEnd !== false);
        renderScenePanel(); updateAnimUI(S.viewer.animInfo());
      }
      return;
    }
    const spAnim = t.closest('[data-sp-anim]');
    if (spAnim) {
      const act = spAnim.dataset.spAnim;
      if (act === 'stop') {
        S.viewer.stopAnimation(); S.doors = { L: false, R: false }; S.toggles = { roof: false, wing: false }; S.engineOn = S.engineOn;
        renderScenePanel(); return;
      }
      const sel = $('#spAnimSelect');
      const id = sel ? sel.value : S.currentAnimId;
      const anim = (S.availableAnims || []).find((a) => a.id === id);
      if (!anim) { toast('请先选择一段动画'); return; }
      S.currentAnimId = anim.id;
      const loop = S.scene.animStopEnd === false;
      const ok = await S.viewer.playAnimation(anim, true, { reverse: act === 'reverse', loop });
      if (ok) {
        S.doors = { L: false, R: false }; S.toggles = { roof: false, wing: false };
        const barSel = $('#animSelect'); if (barSel && barSel.value !== anim.id) barSel.value = anim.id;
        const cb = $('#animLoop'); if (cb) cb.checked = loop;
        updateAnimTuneUI(); renderScenePanel();
      }
      return;
    }
    if (t.closest('#spEngineToggle')) {
      const on = !S.engineOn;
      const ok = S.viewer.setEngine(on);
      if (!ok) { toast('当前没有可用排气，无法启动引擎烟雾（电动车模式）', 'err'); return; }
      S.engineOn = on;
      renderScenePanel(); return;
    }
    if (t.closest('#spBackfireBtn')) {
      const ok = S.viewer.triggerBackfire();
      if (!ok) toast('当前没有可用排气，无法回火（电动车模式）', 'err');
      else toast('回火！', 'ok');
      return;
    }
    const env = t.closest('[data-env]');
    if (env) {
      S.scene.env = env.dataset.env;
      if (S.scene.env === 'custom') {
        await loadHdriList(false, null);
        if (!S.scene.envPath && !S.scene.envFile && S.hdriFiles && S.hdriFiles.length) {
          S.scene.envPath = S.hdriFiles[0].path || S.hdriFiles[0].name;
          S.scene.envFile = S.hdriFiles[0].name || '';
        }
        if (!S.scene.envPath && !S.scene.envFile) toast('未找到 EXR / HDR 环境贴图：可在场景面板中输入文件夹路径扫描，或点「浏览选择…」挑选任意文件', 'err');
      }
      applySceneChange(); renderScenePanel(); return;
    }
    if (t.closest('#scenePresetSave')) { saveScenePreset(); return; }
    const pload = t.closest('[data-scene-preset-load]');
    if (pload) { loadScenePreset(Number(pload.dataset.scenePresetLoad)); return; }
    const pdel = t.closest('[data-scene-preset-del]');
    if (pdel) {
      S.scenePresets.splice(Number(pdel.dataset.scenePresetDel), 1);
      saveJson('nfs_garage_scene_presets', S.scenePresets); renderScenePanel(); return;
    }
    if (t.closest('#scenePresetReset')) {
      S.scene = defaultScene();
      S.scene.lights = { head: false, tail: false, reverse: false, interior: false, underglow: false };
      S.engineOn = false; if (S.viewer) S.viewer.setEngine(false);
      applySceneChange(); S.viewer.setLightState(S.scene.lights);
      renderScenePanel(); toast('已恢复默认场景'); return;
    }
    const tm = t.closest('[data-theme-mode]');
    if (tm) { S.theme.mode = tm.dataset.themeMode === 'light' ? 'light' : 'dark'; applyTheme(); if (S.viewer) S.viewer.accentRing.color.set(S.theme.accent); renderScenePanel(); return; }
    const ta = t.closest('[data-theme-accent]');
    if (ta) { S.theme.accent = ta.dataset.themeAccent; applyTheme(); if (S.viewer) S.viewer.accentRing.color.set(S.theme.accent); renderScenePanel(); return; }
    if (t.closest('[data-open-parts-tab]')) { closeScenePanel(); S.tab = 'parts'; renderPanel(); return; }
  });
  panel.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target && e.target.id === 'spEnvDir') {
      e.preventDefault();
      const b = panel.querySelector('#spHdriScan');
      if (b) b.click();
    }
  });
  panel.addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset && t.dataset.sceneRange) {
      const key = t.dataset.sceneRange; const v = parseFloat(t.value);
      S.scene[key] = v;
      t.style.setProperty('--fill', ((v - Number(t.min)) / (Number(t.max) - Number(t.min)) * 100) + '%');
      const out = panel.querySelector(`[data-scene-val="${key}"]`);
      if (out) out.textContent = key === 'envIntensity' ? `${v.toFixed(2)}×` : (key === 'fogDensity' ? v.toFixed(2) : v.toFixed(1));
      clearTimeout(S._sceneApplyTimer);
      S._sceneApplyTimer = setTimeout(() => { applySceneChange(); }, 50);
      return;
    }
    if (t.matches && t.matches('[data-sp-steer]')) {
      const v = Math.max(-40, Math.min(40, Math.round(parseFloat(t.value) || 0)));
      ensureAllCfg(); S.cfg.steer.angle = v; S.presetId = null;
      t.style.setProperty('--fill', ((v + 40) / 80 * 100) + '%');
      const row = t.closest('.fp-slider'); const val = row ? row.querySelector('[data-sp-val]') : null; if (val) val.textContent = `${v > 0 ? '+' : ''}${v}°`;
      const tag = document.querySelector('[data-sp-steer-val]'); if (tag) tag.textContent = `${v > 0 ? '+' : ''}${v}°`;
      S.viewer.setSteer(v);
      updateMeta();
      return;
    }
    if (t.matches && t.matches('[data-studio-range]')) {
      const i = Number(t.dataset.si), field = t.dataset.studioRange, v = parseFloat(t.value);
      const st = S.scene.studio[i]; if (!st) return;
      if (field === 'pos' || field === 'target') st[field][Number(t.dataset.axis)] = v; else st[field] = v;
      t.style.setProperty('--fill', ((v - Number(t.min)) / (Number(t.max) - Number(t.min)) * 100) + '%');
      const row = t.closest('.fp-slider'); const out = row ? row.querySelector('[data-sp-val]') : null;
      if (out) out.textContent = field === 'intensity' ? `${v.toFixed(2)}×` : field === 'angle' ? `${Math.round(v)}°` : `${v.toFixed(1)}`;
      S.viewer.applySceneState(S.scene);
      saveJson('nfs_garage_scene', S.scene);
      return;
    }
    if (t.dataset && t.dataset.studioColor !== undefined) {
      const i = Number(t.dataset.studioColor); S.scene.studio[i].color = hexOr(t.value, '#ffffff');
      S.viewer.applySceneState(S.scene); saveJson('nfs_garage_scene', S.scene);
      return;
    }
    if (t.id === 'themeAccentPicker') {
      S.theme.accent = hexOr(t.value, '#ff5b1f'); applyTheme();
      if (S.viewer) S.viewer.accentRing.color.set(S.theme.accent);
      return;
    }
  });
  panel.addEventListener('change', (e) => {
    const t = e.target;
    if (t.id === 'spAnimSelect') {
      S.currentAnimId = t.value;
      const barSel = $('#animSelect'); if (barSel) barSel.value = t.value;
      updateAnimTuneUI();
      if (!t.value) { S.viewer.stopAnimation(); S.doors = { L: false, R: false }; S.toggles = { roof: false, wing: false }; renderScenePanel(); return; }
      const anim = (S.availableAnims || []).find((a) => a.id === t.value);
      if (anim) S.viewer.playAnimation(anim, true, { loop: S.scene.animStopEnd === false });
      renderScenePanel(); return;
    }
    if (t.id === 'spAnimStopEnd') {
      S.scene.animStopEnd = !!t.checked; saveJson('nfs_garage_scene', S.scene);
      if (S.viewer.anim) S.viewer.anim.loop = !t.checked;
      const cb = $('#animLoop'); if (cb) cb.checked = !t.checked;
      renderScenePanel(); return;
    }
    if (t.id === 'spShadows') { S.scene.shadows = !!t.checked; applySceneChange(); return; }
    if (t.id === 'spAO') { S.scene.ao = !!t.checked; applySceneChange(); return; }
    if (t.id === 'spTAA') { S.scene.taa = !!t.checked; applySceneChange(); return; }
    if (t.id === 'spEnvFile') {
      const v = String(t.value || '');
      if (v) {
        const isFull = /[\\/]|^[A-Za-z]:/.test(v);
        S.scene.envPath = isFull ? v : ((S.hdriDir || '').replace(/[\\/]+$/, '') + '/' + v);
        S.scene.envFile = v.split(/[\\/]/).pop();
        S.scene.env = 'custom';
        saveJson('nfs_garage_scene', S.scene);
        applySceneChange();
      }
      return;
    }
    if (t.dataset && t.dataset.slotAnim !== undefined) {
      const sl = (S.animSlots || []).find((x) => x.id === t.dataset.slotAnim);
      if (sl) { sl.animId = t.value; saveAnimSlots(); renderScenePanel(); }
      return;
    }
    if (t.dataset && t.dataset.slotRev !== undefined) {
      const sl = (S.animSlots || []).find((x) => x.id === t.dataset.slotRev);
      if (sl) { sl.reverse = !!t.checked; saveAnimSlots(); if (S.viewer) S.viewer.stopLayer('slot:' + sl.id); renderScenePanel(); }
      return;
    }
    if (t.id === 'spRenderScale') { S.scene.renderScale = Math.max(0.5, Math.min(2, parseFloat(t.value) || 1)); applySceneChange(); return; }
    if (t.dataset && t.dataset.sceneRange) { applySceneChange(); return; }
    if (t.id === 'spStudioOn') { S.scene.studioOn = !!t.checked; applySceneChange(); renderScenePanel(); return; }
    if (t.dataset && t.dataset.studioField) {
      const i = Number(t.dataset.si), f = t.dataset.studioField;
      const st = S.scene.studio[i]; if (!st) return;
      if (f === 'enabled' || f === 'shadow') st[f] = !!t.checked;
      else if (f === 'type' && STUDIO_TYPES[t.value]) st.type = t.value;
      applySceneChange();
      if (f === 'type' || f === 'enabled') renderScenePanel();
      return;
    }
    if (t.id === 'themeAccentPicker') { S.theme.accent = hexOr(t.value, '#ff5b1f'); applyTheme(); if (S.viewer) S.viewer.accentRing.color.set(S.theme.accent); renderScenePanel(); return; }
  });
}

function bindPhotoPanelEvents() {
  const panel = $('#photoPanel'); if (!panel) return;
  panel.addEventListener('mouseenter', () => notePhotoPanelActivity());
  panel.addEventListener('mousemove', () => { if (panel.classList.contains('panel-dim') || !S._photoDimTimer) notePhotoPanelActivity(); });
  panel.addEventListener('mouseleave', () => notePhotoPanelActivity());
  const rs = $('#photoRestore');
  if (rs) rs.addEventListener('click', () => setPhotoPanelVisible(true));
  panel.addEventListener('click', (e) => {
    const t = e.target;
    if (t.closest('#photoHide')) { setPhotoPanelVisible(false); return; }
    if (t.closest('#photoExit') || t.closest('#photoExit2')) { exitPhotoMode(); return; }
    if (t.closest('#photoCapture')) { S.viewer.capturePhoto(); return; }
    if (t.closest('#photoReset')) {
      const fov = S.photo.fov; S.photo = defaultPhoto(); S.photo.fov = fov || 34; savePhotoState();
      renderPhotoPanel(); S.viewer.applyPhotoLive(); return;
    }
    if (t.closest('#photoResetLens')) {
      const d = defaultPhoto();
      S.photo.aperture = d.aperture; S.photo.focus = d.focus; S.photo.vignette = d.vignette; S.photo.sharpen = d.sharpen; S.photo.fov = d.fov;
      if (S.viewer.photo.active) { S.viewer.photo.fov = d.fov; S.viewer.photo.focus = d.focus; S.viewer.camera.fov = d.fov; S.viewer.camera.updateProjectionMatrix(); }
      savePhotoState(); renderPhotoPanel(); S.viewer.applyPhotoLive(); return;
    }
    if (t.closest('#photoResetOut')) {
      const d = defaultPhoto(); S.photo.resolution = d.resolution; S.photo.format = d.format; S.photo.quality = d.quality;
      savePhotoState(); renderPhotoPanel(); return;
    }
    if (t.closest('#photoFocusCenter')) {
      const rect = S.viewer.canvas.getBoundingClientRect();
      S.viewer._photoFocusAt(rect.left + rect.width / 2, rect.top + rect.height / 2);
      return;
    }
  });
  panel.addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset && t.dataset.photoRange) {
      const key = t.dataset.photoRange; const v = parseFloat(t.value);
      S.photo[key] = v;
      t.style.setProperty('--fill', ((v - Number(t.min)) / (Number(t.max) - Number(t.min)) * 100) + '%');
      const out = panel.querySelector(`[data-photo-val="${key}"]`); if (out) out.textContent = photoDisp(key, v);
      if (key === 'fov' && S.viewer.photo.active) {
        S.viewer.photo.fov = v; S.viewer.camera.fov = v; S.viewer.camera.updateProjectionMatrix();
      }
      if (key === 'focus') { S.viewer.photo.focus = v; }
      savePhotoState();
      S.viewer.applyPhotoLive();
      return;
    }
  });
  panel.addEventListener('change', (e) => {
    const t = e.target;
    if (t.dataset && t.dataset.photoField) {
      S.photo[t.dataset.photoField] = t.value;
      savePhotoState();
      S.viewer.applyPhotoLive();
      if (t.dataset.photoField === 'format') renderPhotoPanel();
    }
  });
}

function bindEvents() {
  $('#carList').addEventListener('click', (e) => {
    const item = e.target.closest('[data-car]');
    if (item) selectCar(item.dataset.car);
  });
  $('#tabs').addEventListener('click', (e) => {
    const tb = e.target.closest('.tab');
    if (!tb) return;
    S.tab = tb.dataset.tab;
    renderPanel();
  });
  const body = $('#tabBody');
  body.addEventListener('click', onPanelClick);
  body.addEventListener('change', onPanelChange);
  body.addEventListener('input', onPanelInput);
  body.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches && e.target.matches('input.slider-num')) { e.preventDefault(); e.target.blur(); }
  });
  body.addEventListener('focusin', (e) => { if (e.target.matches && e.target.matches('input.slider-num')) e.target.select(); });

  $('#btnRefresh').addEventListener('click', async () => {
    const btn = $('#btnRefresh'); btn.disabled = true;
    const old = btn.innerHTML;
    btn.textContent = '扫描中…';
    try {
      await loadCars(true);
      toast(`车库已刷新，共识别 ${S.cars.length} 台车`, 'ok');
      if (S.carId && !S.cars.some((c) => c.id === S.carId) && S.cars.length) await selectCar(S.cars[0].id);
      else if (!S.carId && S.cars.length) await selectCar(S.cars[0].id);
    } catch (e) { toast('刷新失败：' + e.message, 'err'); }
    btn.disabled = false; btn.innerHTML = old;
  });

  $('#btnExport').addEventListener('click', openExportModal);
  const sCollapse = $('#sidebarCollapse'), cCollapse = $('#configCollapse'), sExpand = $('#sidebarExpand'), cExpand = $('#configExpand');
  if (sCollapse) sCollapse.addEventListener('click', () => { S.panels.left = true; applyPanelDrawers(true); });
  if (cCollapse) cCollapse.addEventListener('click', () => { S.panels.right = true; applyPanelDrawers(true); });
  if (sExpand) sExpand.addEventListener('click', () => { S.panels.left = false; applyPanelDrawers(true); });
  if (cExpand) cExpand.addEventListener('click', () => { S.panels.right = false; applyPanelDrawers(true); });
  applyPanelDrawers(false);
  const btnScene = $('#btnSceneSettings'); if (btnScene) btnScene.addEventListener('click', toggleScenePanel);
  const btnPhoto = $('#btnPhotoMode'); if (btnPhoto) btnPhoto.addEventListener('click', enterPhotoMode);
  bindScenePanelEvents();
  bindPhotoPanelEvents();
  $('#modalClose').addEventListener('click', closeExportModal);
  $('#modalBackdrop').addEventListener('mousedown', (e) => { if (e.target.id === 'modalBackdrop') closeExportModal(); });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (!$('#modalBackdrop').hidden) closeExportModal();
      else if (S.photoMode) exitPhotoMode();
      else if (S.settingsOpen) closeScenePanel();
    }
  });

  $$('.view-btn[data-view]').forEach((b) => b.addEventListener('click', () => {
    $$('.view-btn[data-view]').forEach((x) => x.classList.remove('active'));
    b.classList.add('active');
    S.viewer.setView(b.dataset.view);
  }));
  $('#btnAutoRotate').addEventListener('click', (e) => {
    const btn = e.currentTarget;
    btn.classList.toggle('on');
    S.viewer.setAutoRotate(btn.classList.contains('on'));
  });
  $('#btnResetView').addEventListener('click', () => {
    $$('.view-btn[data-view]').forEach((x) => x.classList.toggle('active', x.dataset.view === 'front'));
    S.viewer.setView('front');
  });
  $('#brand').addEventListener('click', () => window.scrollTo(0, 0));
}

function showBootError(e) {
  console.error(e);
  const msg = (e && e.message) ? e.message : String(e || '未知错误');
  const el = $('#stageLoading'), tx = $('#stageLoadingText');
  if (tx) tx.textContent = '启动失败：' + msg + '（请先按 Ctrl+F5 强制刷新；若仍失败，把这段提示或命令行窗口报错发给我）';
  if (el) el.classList.remove('hidden');
  const tn = $('#topCarName'); if (tn) tn.textContent = '初始化失败';
  try { toast('启动失败：' + msg, 'err'); } catch (_) {}
}

async function init() {
  window.__garage = S;
  try {
    initUiState();
    S.viewer = new Viewer($('#gl'));
    S.syncPhotoUI = syncPhotoUI;
    S.viewer.onSlotsChange = () => { if (S.settingsOpen) renderScenePanel(); };
    S.viewer.applySceneState(S.scene);
    S.viewer.setLightState(S.scene.lights);
    bindEvents();
    bindAnimEvents();
    setLoading(true, '正在读取车库索引…');
    await loadCars();
    const hashId = decodeURIComponent((location.hash || '').replace(/^#/, ''));
    const last = localStorage.getItem('nfs_garage_last_car');
    const pick = S.cars.find((c) => c.id === hashId) || S.cars.find((c) => c.id === last) || S.cars[0];
    if (pick) await selectCar(pick.id);
    else { setLoading(false); $('#topCarName').textContent = '没有发现车辆资源'; }
  } catch (e) {
    showBootError(e);
  }
}

init();
