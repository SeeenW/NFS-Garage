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

async function api(url, opts = {}) {
  const res = await fetch(url, { headers: { 'Content-Type': 'application/json' }, ...opts });
  let data = null;
  try { data = await res.json(); } catch (e) { data = null; }
  if (!res.ok) throw new Error((data && data.error) || `请求失败 (${res.status})`);
  return data;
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
};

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
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;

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

    const pmrem = new THREE.PMREMGenerator(this.renderer);
    this.scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    this.scene.environmentIntensity = 1.08;
    pmrem.dispose();

    this._buildStage();
    this._buildLights();

    this.carGroup = new THREE.Group();
    this.carGroup.name = 'car';
    this.scene.add(this.carGroup);
    this.rigRoot = new THREE.Group();
    this.rigRoot.name = 'anim-rig';
    this.scene.add(this.rigRoot);
    this.skinnedParts = [];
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
    this.tween = null;
    this.fit = { target: new THREE.Vector3(0, 0.55, 0), dist: 7.4 };
    this.resize();
    this._lastW = 0; this._lastH = 0;
    new ResizeObserver(() => this.resize()).observe(this.stage);
    this._tick = this._tick.bind(this);
    requestAnimationFrame(this._tick);
    canvas.addEventListener('wheel', (e) => e.preventDefault(), { passive: false });
  }

  _buildStage() {
    this.scene.add(new THREE.HemisphereLight(0xd6e4ff, 0x2a1c12, 0.55));

    const ground = new THREE.Mesh(
      new THREE.PlaneGeometry(90, 90),
      new THREE.MeshStandardMaterial({ color: 0x0b0d11, roughness: 0.62, metalness: 0.3 })
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = -0.1;
    ground.receiveShadow = true;
    this.scene.add(ground);

    const podiumMat = new THREE.MeshStandardMaterial({ color: 0x151920, roughness: 0.34, metalness: 0.55 });
    const podium = new THREE.Mesh(new THREE.CylinderGeometry(3.5, 3.62, 0.1, 96), podiumMat);
    podium.position.y = -0.05;
    podium.receiveShadow = true;
    podium.castShadow = false;
    this.scene.add(podium);

    const topPlate = new THREE.Mesh(
      new THREE.CircleGeometry(3.48, 96),
      new THREE.MeshStandardMaterial({ color: 0x1a1e26, roughness: 0.42, metalness: 0.45 })
    );
    topPlate.rotation.x = -Math.PI / 2;
    topPlate.position.y = 0.002;
    topPlate.receiveShadow = true;
    this.scene.add(topPlate);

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
    const key = new THREE.DirectionalLight(0xfff3e2, 2.5);
    key.position.set(4.5, 8.5, 5.5);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.camera.left = -5.5; key.shadow.camera.right = 5.5;
    key.shadow.camera.top = 5.5; key.shadow.camera.bottom = -5.5;
    key.shadow.camera.near = 1; key.shadow.camera.far = 26;
    key.shadow.bias = -0.0004;
    key.shadow.normalBias = 0.02;
    key.shadow.radius = 3;
    this.scene.add(key);

    const rim = new THREE.DirectionalLight(0x9fd8ff, 1.6);
    rim.position.set(-6, 4.5, -5);
    this.scene.add(rim);

    const warm = new THREE.DirectionalLight(0xffb27a, 0.9);
    warm.position.set(4, 2.5, -6);
    this.scene.add(warm);

    const fill = new THREE.PointLight(0xffffff, 12, 18, 2);
    fill.position.set(-2.5, 2.4, 3.5);
    this.scene.add(fill);
  }

  resize() {
    const w = this.stage.clientWidth || 800;
    const h = this.stage.clientHeight || 500;
    if (w === this._lastW && h === this._lastH) return;
    this._lastW = w; this._lastH = h;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / h;
    this.camera.updateProjectionMatrix();
  }

  _tick() {
    requestAnimationFrame(this._tick);
    const now = performance.now();
    if (this.anim && this.anim.playing && this.anim.anim && this.anim.parsed) {
      const dt = Math.min(0.1, (now - (this.anim.lastTick || now)) / 1000);
      this.anim.lastTick = now;
      const dur = Math.max(0.033, this.anim.duration);
      let t = this.anim.time + dt * this.anim.speed;
      if (t >= dur) {
        if (this.anim.loop) t = t % dur;
        else { t = dur; this.anim.playing = false; }
      }
      this.anim.time = t;
      this.applyAnimationFrame(t * this.anim.fps);
      if (this.onAnimFrame) this.onAnimFrame(this.animInfo());
    } else if (this.anim) {
      this.anim.lastTick = now;
    }
    if (this.tween) {
      const t = Math.min(1, (performance.now() - this.tween.time0) / this.tween.ms);
      const e = 1 - Math.pow(1 - t, 3);
      this.camera.position.lerpVectors(this.tween.p0, this.tween.p1, e);
      this.controls.target.lerpVectors(this.tween.v0, this.tween.v1, e);
      if (t >= 1) this.tween = null;
    }
    this.controls.update();
    this.renderer.render(this.scene, this.camera);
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

  material(name, opts = {}) {
    const spec0 = (this.manifest && this.manifest.materials[name]) || null;
    const isGlass0 = !!(spec0 && (spec0.kind || 'detail') === 'glass');
    const gkeys = ['front', 'rear', 'window'];
    const gcolors = isGlass0 ? normGlassColors({ glassColors: opts.glassColors || {} }) : null;
    const anyCustomGlass = !!isGlass0 && !!(gcolors.front || gcolors.rear || gcolors.window);
    const plateTex = (!isGlass0 && opts.plateTex && opts.plateTex.url) ? opts.plateTex : null;
    const gcKey = isGlass0 ? gkeys.map((k) => gcolors[k] || '-').join(',') : '';
    const cacheKey = isGlass0 ? `${name}|gc:${gcKey}` : (plateTex ? `${name}|pt:${plateTex.id}` : name);
    if (this.matCache.has(cacheKey)) return this.matCache.get(cacheKey);
    const spec = spec0;
    let mat;
    if (!spec) {
      mat = new THREE.MeshStandardMaterial({ color: 0x1c1e24, metalness: 0.4, roughness: 0.5 });
      mat.name = name;
      this.matCache.set(cacheKey, mat);
      return mat;
    }
    const kind = spec.kind || 'detail';
    const maps = plateTex ? Object.assign({}, spec.maps || {}, { diffuse: plateTex.url }) : (spec.maps || {});
    const uvSpec = spec.uv || {};
    const hooks = [];
    let customTintEntry = null;
    if (kind === 'paint') {
      this.matCache.set(cacheKey, this.paintMat);
      return this.paintMat;
    }
    const load = (slot, nonColor, alpha) => {
      const url = maps[slot];
      if (!url) return null;
      const ch = Number(uvSpec[slot] != null ? uvSpec[slot] : 0);
      const e = this._tex(url, nonColor, alpha, ch);
      if (e) hooks.push(e);
      return e;
    };
    const useArm = !!maps.arm && spec.useArm !== false;

    if (kind === 'glass') {
      const c = (spec.baseColor || [0.109, 0.141, 0.162]).map((x) => Math.max(0.0, x));
      // glassTint / glassAlpha are baked from TEX_Glass_Mask channels + MAT_Glass props
      // (R = whole-car glass/frame, G = front lamp glass, B = rear lamp glass, none = clear
      // front glass); glass textures use UV1 (channel 1).  Custom colours are applied *per
      // channel* by the server baker (gc=...) into the tint map, so one material can tint only
      // the selected region while the glassAlpha opacity map stays untouched.
      const anyCustom = anyCustomGlass;
      const hasTint = !!maps.glassTint;
      const hasAlpha = !!maps.glassAlpha;
      // While textures load, use the original MAT_Glass clear colour (never flat white):
      // the default baked tint is shown first and then swapped for the masked custom tint.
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
      if (hasAlpha) {
        const ga = load('glassAlpha', true, false); if (ga) mat._glassAlpha = ga;
      }
      if (hasTint) {
        const chT = Number(uvSpec.glassTint != null ? uvSpec.glassTint : 1);
        // Placeholder: default baked tint (cached from the stock render) until custom arrives.
        const baseTint = load('glassTint', false, false);
        if (baseTint) mat._glassTint = baseTint;
        if (anyCustom) {
          let tintUrl = maps.glassTint;
          const gcObj = {};
          for (const k of gkeys) gcObj[k] = gcolors[k] || null;
          const b64 = btoa(JSON.stringify(gcObj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
          tintUrl += (tintUrl.includes('?') ? '&' : '?') + 'gc=' + b64;
          customTintEntry = this._tex(tintUrl, false, false, chT);
        }
      }
    } else if (kind === 'light') {
      mat = new THREE.MeshStandardMaterial({
        color: 0xffffff, metalness: useArm ? 1.0 : 0.15, roughness: useArm ? 1.0 : 0.2,
        emissive: new THREE.Color().setRGB(...(spec.emissive || [1, 0.95, 0.86]), THREE.SRGBColorSpace),
        emissiveIntensity: spec.emissiveStrength == null ? 2.0 : spec.emissiveStrength, side: THREE.DoubleSide,
      });
      const d = load('diffuse', false, false); if (d) mat._map = d;
      const e = load('emissive', false, false); if (e) mat._emissive = e;
      const n = load('normal', true, false); if (n) { mat._normal = n; }
      if (useArm) { const a = load('arm', true, false); if (a) mat._arm = a; }
    } else if (kind === 'alpha') {
      mat = new THREE.MeshStandardMaterial({
        color: 0xffffff, metalness: spec.metallic == null ? 0.5 : spec.metallic,
        roughness: spec.roughness == null ? 0.55 : spec.roughness,
        alphaTest: spec.alphaTest == null ? 0.35 : spec.alphaTest, side: THREE.DoubleSide, transparent: false,
      });
      const d = load('diffuse', false, true); if (d) mat._map = d;
      const n = load('normal', true, false); if (n) mat._normal = n;
    } else if (kind === 'carbon') {
      const hasTex = !!maps.carbonBase;
      mat = new THREE.MeshPhysicalMaterial({
        color: hasTex ? 0xffffff : new THREE.Color().setRGB(...(spec.baseColor || [0.035, 0.038, 0.043]), THREE.SRGBColorSpace),
        metalness: hasTex ? 1.0 : (spec.metallic == null ? 0.5 : spec.metallic),
        roughness: hasTex ? 1.0 : (spec.roughness == null ? 0.32 : spec.roughness),
        clearcoat: spec.clearcoat == null ? 0.55 : spec.clearcoat,
        clearcoatRoughness: spec.clearcoatRoughness == null ? 0.22 : spec.clearcoatRoughness,
        envMapIntensity: 0.5,
      });
      if (hasTex) {
        const cb = load('carbonBase', false, false); if (cb) mat._map = cb;
        const cr = load('carbonRough', true, false); if (cr) mat._rough = cr;
        const cm = load('carbonMetal', true, false); if (cm) mat._metal = cm;
      }
    } else {
      // detail / wheel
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
    }
    const applyBase = () => {
      if (mat._map) { const t = mat._map.tex; if (t) { mat.map = t; mat.needsUpdate = true; } }
      if (mat._emissive) { const t = mat._emissive.tex; if (t) { mat.emissiveMap = t; mat.emissive.set(0xffffff); mat.needsUpdate = true; } }
      if (mat._normal) { const t = mat._normal.tex; if (t) { mat.normalMap = t; mat.needsUpdate = true; } }
      if (mat._rough) { const t = mat._rough.tex; if (t) { mat.roughnessMap = t; mat.roughness = 1.0; mat.needsUpdate = true; } }
      if (mat._metal) { const t = mat._metal.tex; if (t) { mat.metalnessMap = t; mat.metalness = 1.0; mat.needsUpdate = true; } }
      if (mat._glassTint) {
        const t = mat._glassTint.tex;
        if (t) { mat.map = t; mat.color.set(0xffffff); mat.needsUpdate = true; }
      }
      if (mat._glassAlpha) {
        const t = mat._glassAlpha.tex;
        if (t) { mat.alphaMap = t; mat.opacity = 1.0; mat.transparent = true; mat.needsUpdate = true; }
      }
      if (mat._arm) {
        const t = mat._arm.tex;
        if (t) {
          // Packed ARM: R=AO, G=Roughness, B=Metallic (uv channel stored on the texture).
          // Roughness/Metallic use G/B; AO stays subtle (kept out of the base color like the reference scene).
          mat.roughnessMap = t; mat.metalnessMap = t;
          mat.roughness = 1.0; mat.metalness = 1.0; mat.needsUpdate = true;
        }
      }
    };
    applyBase();
    for (const h of hooks) if (!h.tex) h.cbs.push(() => applyBase());
    if (customTintEntry) {
      // Swap from the placeholder default tint to the mask-coloured tint once it is ready.
      const swapCustom = () => { mat._glassTint = customTintEntry; applyBase(); };
      if (customTintEntry.tex) swapCustom(); else customTintEntry.cbs.push(swapCustom);
    }
    mat.name = anyCustomGlass ? `${name} (glass custom)` : (plateTex ? `${name} (${plateTex.id || 'tex'})` : name);
    this.matCache.set(cacheKey, mat);
    return mat;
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

  _addEntry(entry, matrix, parent, opts = {}) {
    const gspec = entry.matName && this.manifest && this.manifest.materials[entry.matName];
    const isGlass = !!(gspec && gspec.kind === 'glass');
    const mat = this.material(entry.matName || '', isGlass
      ? { glassColors: opts.glassColors || this.glassColors }
      : (opts.plateTex ? { plateTex: opts.plateTex } : {}));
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
    }
    return mesh;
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
    this.skinnedParts = [];
    this.wheelRigs = [];
    this.carGroup.position.set(0, 0, 0);
    this.rigRoot.position.set(0, 0, 0);
    this.carGroup.quaternion.identity();
    this.rigRoot.quaternion.identity();
  }

  setManifest(m) {
    this.manifest = m;
    this.partCache.clear();
    this.matCache.clear();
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
    this.accentRing.color.set(hex);
  }

  async rebuild(manifest, cfg, opts = {}) {
    const token = ++this.rebuildSeq;
    this.manifest = manifest;
    if (!manifest) return null;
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
        this.wheelRigs.push({ group: cornerGroup, boneName });
        for (const comp of order) {
          const info = c[comp];
          if (!info || !info.path) continue;
          const part = partsMap.get(info.path);
          if (!part) continue;
          ids.add(info.path);
          const cc = (comp === 'brake' || comp === 'disk') ? (c.brakeCenter || c.center) : c.center;
          const center = new THREE.Vector3(cc[0], cc[1], cc[2]);
          let M, geoOverride = null, entryMatrix = null;
          if (comp === 'tyre') {
            // tyre geometry already carries target rim/outer radius and width
            M = new THREE.Matrix4().makeTranslation(center.x, center.y, center.z);
          } else {
            const sc = new THREE.Vector3(info.scale[0], info.scale[1], info.scale[2]);
            M = new THREE.Matrix4().compose(center, new THREE.Quaternion(), sc);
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
    this.anim.active = !!this.anim.anim;
    if (this.anim.anim) this.applyAnimationFrame(this.anim.time * this.anim.fps);
    else this.resetPose();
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
    this.anim = { anim: null, parsed: null, frames: 0, fps: 30, time: 0, playing: false, speed: 1, loop: true, duration: 0, lastTick: 0 };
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
    if (nb && frames > 1) {
      for (let bi = 0; bi < nb; bi++) {
        let moved = false;
        const q = new Float32Array(frames * 4), t = new Float32Array(frames * 3);
        const bn = bones[bi] || '';
        const abs = absSet.has(bn);
        for (let fi = 0; fi < frames; fi++) {
          const off = keysOff + (fi * nb + bi) * 32;
          if (off + 32 > buf.byteLength) break;
          const pos = [dv.getFloat32(off, true), dv.getFloat32(off + 4, true), dv.getFloat32(off + 8, true)];
          const quat = [dv.getFloat32(off + 12, true), dv.getFloat32(off + 16, true), dv.getFloat32(off + 20, true), dv.getFloat32(off + 24, true)];
          const d = this._ueDelta(pos, quat, rotPerm, rotSigns);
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

  animInfo() {
    const a = this.anim;
    return {
      has: !!(a && a.anim), label: a && a.anim ? a.anim.label : '', time: a ? a.time : 0, duration: a ? a.duration : 0,
      playing: !!(a && a.playing), speed: a ? a.speed : 1, loop: a ? !!(a && a.loop) : true,
      frames: a ? a.frames : 0, fps: a ? a.fps : 30, group: a && a.anim ? a.anim.group : 'car',
    };
  }

  async playAnimation(anim, autoplay = true) {
    const token = (this._animToken = (this._animToken || 0) + 1);
    let parsed;
    try { parsed = await this._loadParsedAnim(anim); } catch (e) { console.error(e); toast('动画读取失败：' + e.message, 'err'); return false; }
    if (token !== this._animToken) return false;
    const dur = Math.max(0.1, parsed.duration);
    this.anim = { anim, parsed, frames: parsed.frames, fps: parsed.fps, time: 0, playing: !!autoplay, speed: this.anim ? this.anim.speed || 1 : 1, loop: true, duration: dur, lastTick: performance.now() };
    this.applyAnimationFrame(0);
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
      speed: this.anim.speed || 1, loop: this.anim.loop !== false, duration: parsed.duration, lastTick: performance.now() };
    this.applyAnimationFrame(this.anim.time * this.anim.fps);
    if (this.onAnimFrame) this.onAnimFrame(this.animInfo());
  }

  stopAnimation() {
    this._animToken = (this._animToken || 0) + 1;
    this.anim = { anim: null, parsed: null, frames: 0, fps: 30, time: 0, playing: false, speed: 1, loop: true, duration: 0, lastTick: 0 };
    this.resetPose();
    if (this.onAnimFrame) this.onAnimFrame(this.animInfo());
  }

  toggleAnimation() {
    if (!this.anim || !this.anim.anim || !this.anim.parsed) return;
    if (!this.anim.playing && this.anim.time >= this.anim.duration - 0.01) this.anim.time = 0;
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
    for (const wr of this.wheelRigs) wr.group.matrix.identity();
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
    const parsed = this.anim && this.anim.parsed;
    if (!parsed) { this.resetPose(); return; }
    const frames = parsed.frames;
    const frame = Math.max(0, Math.min(frames - 1, frameFloat));
    const f0 = Math.floor(frame), f1 = Math.min(frames - 1, f0 + 1), k = frame - f0;
    const samples = new Map();
    for (const [name, tr] of parsed.tracks) samples.set(name, this._sampleTrack(tr, f0, f1, k));
    // 1) deform every part with its own local skeleton (matching bone names)
    for (const inst of this.skinnedParts) {
      for (const bone of inst.bones) {
        const rest = bone.userData.rest;
        const d = samples.get(bone.name);
        if (!d) {
          bone.position.copy(rest.pos); bone.quaternion.copy(rest.quat); bone.scale.copy(rest.scale);
        } else if (d.abs) {
          bone.position.copy(d.t);
          bone.quaternion.copy(d.q);
          bone.scale.copy(rest.scale);
        } else {
          // local delta expressed in the parent's axes: T = restT + dt, R = dq * restQ
          bone.position.copy(rest.pos).add(d.t);
          bone.quaternion.copy(d.q).multiply(rest.quat);
          bone.scale.copy(rest.scale);
        }
      }
    }
    // 2) rigidly move wheel corner groups by the root skeleton's wheel bone deltas (common animations)
    if (this.rootRig && this.wheelRigs.length) {
      const entries = this.rootRig.entries;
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
        if (info) wr.group.matrix.multiplyMatrices(worlds[info.orderPos != null ? info.orderPos : info.idx], info.restInv);
      }
    }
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
    const bs = hubRad * (cfg.wheels.brakeScale || 1.0);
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
      disk: { path: disk ? (corner[1] === 'L' ? disk.L : disk.R) : null, scale: [bs, bs, 1.0] },
      brake: { path: brake ? brake.paths[corner] : null, scale: [bs, bs, bs] },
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
    const dimChanged = key(wh.front) !== key(dw.front) || (wh.staggered && key(wh.rear) !== key(dw.rear)) || !!wh.staggered !== !!dw.staggered || (wh.brakeScale || 1) !== 1;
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
  const dimsSame = ['front', 'rear'].every((ax) => {
    const a = wh[ax], b = (wh.staggered ? dw[ax] : dw.front);
    return Math.abs(a.rim - b.rim) < 0.011 && Math.abs(a.width - b.width) < 0.5 && Math.abs(a.aspect - b.aspect) < 0.011;
  });
  const isStock = partsSame
    && (cfg.paint || '').toLowerCase() === (d.paint || '').toLowerCase()
    && wh.hub === dw.hub && wh.tyre === dw.tyre && wh.brake === dw.brake
    && !!wh.staggered === !!dw.staggered && dimsSame && (wh.brakeScale || 1) === 1 && platesSame
    && !rideChanged && !groundChanged && !offsetsChanged && !glassChanged.length
    && !wmChanged && !saChanged && !plateAdjChanged;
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
  const swatches = Array.from(new Set([d.paint, ...PAINT_SWATCHES, c.paint])).map((col) =>
    `<button class="swatch ${col.toLowerCase() === c.paint.toLowerCase() ? 'active' : ''}" data-paint="${esc(col)}" style="background:${esc(col)}" title="${esc(col)}"></button>`
  ).join('');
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
    <div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">02</span>车漆颜色</div></div><span class="paint-hex">${esc(c.paint.toUpperCase())}</span></div>
      <div class="paint-row">
        <label class="paint-picker" style="background:${esc(c.paint)}" title="自定义颜色"><input type="color" id="paintPicker" value="${esc(c.paint)}" /></label>
        <div class="swatches">${swatches}</div>
      </div>
      <p class="section-note" style="margin-top:9px">车漆颜色会同步到预览和 Blender 车漆材质（金属漆 + 清漆层）。</p>
    </div>
    ${glassColorsHTML()}
    <div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">04</span>外观部件</div></div></div>
      ${slotHTML}
    </div>
    ${plateHTML}`;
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
        <div class="dims-head"><div class="dims-title">刹车盘 / 卡钳<span>BRAKE SCALE</span></div><div class="dims-mini" data-out="global-brakeScale">${Math.round((wh.brakeScale || 1) * 100)}%</div></div>
        <div class="slider-row" style="margin-top:6px"><div class="slider-lab">随轮缩放</div><input class="slider" type="range" data-scope="global" data-key="brakeScale" min="0.8" max="1.35" step="0.01" value="${wh.brakeScale || 1}" style="--fill:${Math.max(0, Math.min(100, (((wh.brakeScale || 1) - 0.8) / 0.55) * 100))}%" /><div class="slider-val">${Math.round((wh.brakeScale || 1) * 100)}%</div></div>
        <p class="section-note" style="margin-top:8px">刹车盘与卡钳默认跟随轮毂直径等比缩放；此滑杆可额外微调（100% 为匹配状态）。</p>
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
  if (key === 'scale') return [50, 250];
  if (key === 'rx' || key === 'ry' || key === 'rz') return [-180, 180];
  const lim = scope === 'spoiler' ? 1200 : 400;
  return [-lim, lim];
}

function adjRowHTML(scope, adj, key, label) {
  const isPct = key === 'scale';
  const [lo, hi] = adjBounds(scope, key);
  const raw = isPct
    ? (Number.isFinite(Number(adj.scale)) ? Number(adj.scale) * 100 : 100)
    : (Number.isFinite(Number(adj[key])) ? Number(adj[key]) : 0);
  const v = Math.round(Math.max(lo, Math.min(hi, raw)));
  const fill = ((v - lo) / (hi - lo)) * 100;
  const unit = isPct ? '%' : (key[0] === 'r' ? '°' : 'mm');
  const step = isPct ? 1 : (key[0] === 'r' ? 1 : (scope === 'spoiler' ? 10 : 5));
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
      <div class="preset-top"><div class="preset-name">${esc(p.name)}</div><div class="preset-time">${esc((p.savedAt || '').replace('T', ' ').slice(5, 16))}</div></div>
      <div class="preset-summary">${esc(p.summary || '原厂状态')}</div>
      <div class="preset-actions"><button class="btn small primary" data-load="${esc(p.id)}">载入配装</button><button class="btn small danger" data-del="${esc(p.id)}">删除</button></div>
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
    <div class="section">
      <div class="section-head"><div><div class="section-title"><span class="idx">SAVED BUILDS</span>${esc(S.manifest.car.name)} 的配装</div><span class="paint-hex">${list.length} 个</span></div></div>
      ${items}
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
  S.cfg.paint = hex.toLowerCase();
  S.viewer.setPaint(S.cfg.paint);
  updateMeta();
  const pk = $('#paintPicker'); if (pk) pk.value = S.cfg.paint;
  const hexEl = $('.paint-hex'); if (hexEl && S.tab === 'parts') hexEl.textContent = S.cfg.paint.toUpperCase();
  const picker = $('.paint-picker'); if (picker) picker.style.background = S.cfg.paint;
  $$('.swatch').forEach((s) => s.classList.toggle('active', s.dataset.paint.toLowerCase() === S.cfg.paint));
  const sum = summarize();
  $('#stageBuildTag').textContent = sum.isStock ? '原厂状态' : `已改装 · ${sum.changes.length} 项变更`;
  // update quick kit highlight (paint change makes factory build non-stock)
  if (S.tab === 'parts') $$('.kit-btn').forEach((b) => { if (b.dataset.kit === '__stock') b.classList.toggle('active', sum.isStock); });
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
  target[key] = key === 'scale' ? Math.round((v / 100) * 1000) / 1000 : v;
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
  if (t.closest('#resetGlassColors')) { resetGlassColors(); return; }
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

async function loadPreset(id) {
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
  const numRide = (v, fb) => (v === undefined || v === null || v === '' || !Number.isFinite(Number(v))) ? fb : Math.max(-80, Math.min(80, Math.round(Number(v))));
  const legacyRide = numRide(pw.rideHeight, null);   // old single-value presets -> both axles
  S.cfg.wheels.rideHeightFront = numRide(pw.rideHeightFront, legacyRide === null ? 0 : legacyRide);
  S.cfg.wheels.rideHeightRear = numRide(pw.rideHeightRear, legacyRide === null ? 0 : legacyRide);
  S.cfg.wheels.groundPlace = pw.groundPlace !== false;
  for (const k of OFFSET_KEYS) S.cfg.wheels[k] = offsetVal(pw[k]);
  S.cfg.wheels.manual = normWheelManual(pw.manual, (S.manifest.defaultConfig.wheels || {}).manual || {});
  S.presetId = p.id; S.presetName = p.name;
  S.viewer.setPaint(S.cfg.paint);
  showManifestState();
  await rebuildAndUpdate(false);
  toast(`已载入「${p.name}」`, 'ok');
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
  S.exportLabel = label;
  try {
    const r = await api('/api/export', {
      method: 'POST',
      body: JSON.stringify({
        carId: S.carId, config: S.cfg, label,
        options: { lods, animations: includeAnims ? 'all' : 'none', includeCommonAnims: includeCommon, openBlender },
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
    S.tab = 'parts';
    if (S.carId !== id) return;
    S.viewer.onAnimFrame = updateAnimUI;
    S.viewer.setManifest(m);
    S.viewer.setPaint(S.cfg.paint);
    await S.viewer.prepareAnimations(m);
    setupAnimBar(m);
    if (S.carId !== id) return;
    updateTopbar();
    renderPanel();
    updateMeta();
    setLoading(true, '正在加载部件与贴图…');
    await refreshPresets();
    if (S.tab === 'presets') renderPanel();
    await rebuildAndUpdate(true);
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
  if (car.length) html += `<optgroup label="车辆动画 · ${car.length}">` + car.map((a) => `<option value="${esc(a.id)}">${esc(a.label)} · ${a.frames} 帧</option>`).join('') + '</optgroup>';
  if (common.length) html += `<optgroup label="通用展示动画 · ${common.length}（实验性）">` + common.map((a) => `<option value="${esc(a.id)}">${esc(a.label)}</option>`).join('') + '</optgroup>';
  sel.innerHTML = html;
  sel.value = '';
  bar.hidden = false;
  $('#animSpeed').value = '1';
  $('#animLoop').checked = true;
  $('#animScrub').value = 0;
  $('#animTime').textContent = '0.00 / 0.00s';
  $('#animPlay').textContent = '▶';
  updateAnimTuneUI();
}

function currentAnimObj() {
  if (!S.manifest || !S.currentAnimId) return null;
  return (S.manifest.animations || []).find((a) => a.id === S.currentAnimId) || null;
}

function updateAnimTuneUI(savedText = '') {
  const panel = $('#animTune');
  if (!panel) return;
  const a = currentAnimObj();
  const ctrls = $$('button, input', panel);
  const mapEl = $('#tuneMap'), targetEl = $('#tuneTarget'), savedEl = $('#tuneSaved');
  if (!a) {
    if (targetEl) targetEl.textContent = '请先在动画条选择一段动画';
    if (mapEl) mapEl.textContent = '—';
    if (savedEl) savedEl.textContent = '';
    ctrls.forEach((el) => { el.disabled = true; });
    return;
  }
  ctrls.forEach((el) => { el.disabled = false; });
  const perm = Array.isArray(a.rotPerm) && a.rotPerm.length === 3 ? a.rotPerm : [0, 2, 1];
  const signs = Array.isArray(a.rotSigns) && a.rotSigns.length === 3 ? a.rotSigns : [-1, -1, -1];
  const axis = ['X', 'Y', 'Z'];
  if (mapEl) mapEl.textContent = axis.map((nm, i) => `${nm}←${signs[i] > 0 ? '+' : '−'}${axis[perm[i]]}`).join(' · ');
  if (targetEl) targetEl.textContent = `${a.label || a.name || '动画'}${a.rotFix ? ' · 默认：' + a.rotFix : ''}`;
  $$('[data-tune-flip]', panel).forEach((cb) => { cb.checked = signs[Number(cb.dataset.tuneFlip)] < 0; });
  if (savedEl) savedEl.textContent = savedText || (a.override ? '当前：已自定义并保存' : '当前：默认映射');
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
  } catch (e) {
    console.error(e);
    toast('保存动画修正失败：' + e.message, 'err');
  }
}

function onAnimTuneClick(e) {
  const btn = e.target.closest ? e.target.closest('[data-tune], [data-tune-swap]') : null;
  if (!btn || btn.disabled) return;
  const a = currentAnimObj();
  if (!a) return;
  let perm = (Array.isArray(a.rotPerm) && a.rotPerm.length === 3 ? a.rotPerm : [0, 2, 1]).slice();
  let signs = (Array.isArray(a.rotSigns) && a.rotSigns.length === 3 ? a.rotSigns : [-1, -1, -1]).slice();
  if (btn.dataset.tune === 'reset') {
    saveAnimTransform(a.id, { reset: true }, '已恢复默认');
    return;
  }
  if (btn.dataset.tune === 'invert') {
    signs = signs.map((v) => -v);
  } else if (btn.dataset.tuneSwap) {
    const i = Number(btn.dataset.tuneSwap[0]), j = Number(btn.dataset.tuneSwap[1]);
    const tp = perm[i]; perm[i] = perm[j]; perm[j] = tp;
    const ts = signs[i]; signs[i] = signs[j]; signs[j] = ts;
  } else {
    return;
  }
  saveAnimTransform(a.id, { perm, signs }, '已保存，导出时生效');
}

function onAnimTuneFlip(e) {
  const cb = e.target;
  if (!cb.matches || !cb.matches('[data-tune-flip]')) return;
  const a = currentAnimObj();
  if (!a) { cb.checked = !cb.checked; return; }
  const perm = (Array.isArray(a.rotPerm) && a.rotPerm.length === 3 ? a.rotPerm : [0, 2, 1]).slice();
  const signs = (Array.isArray(a.rotSigns) && a.rotSigns.length === 3 ? a.rotSigns : [-1, -1, -1]).slice();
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
    const ok = await S.viewer.playAnimation(a, true);
    if (!ok) { $('#animSelect').value = ''; S.currentAnimId = ''; }
    updateAnimTuneUI();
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
      S.viewer.playAnimation(first, true);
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
  });
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    const tag = (e.target.tagName || '').toUpperCase();
    if (['INPUT', 'SELECT', 'TEXTAREA', 'BUTTON'].includes(tag)) return;
    if (!$('#modalBackdrop').hidden) return;
    if (S.viewer && S.viewer.anim && S.viewer.anim.anim) { e.preventDefault(); S.viewer.toggleAnimation(); }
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
  $('#modalClose').addEventListener('click', closeExportModal);
  $('#modalBackdrop').addEventListener('mousedown', (e) => { if (e.target.id === 'modalBackdrop') closeExportModal(); });
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#modalBackdrop').hidden) closeExportModal(); });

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

async function init() {
  window.__garage = S;
  S.viewer = new Viewer($('#gl'));
  bindEvents();
  bindAnimEvents();
  setLoading(true, '正在读取车库索引…');
  try {
    await loadCars();
    const hashId = decodeURIComponent((location.hash || '').replace(/^#/, ''));
    const last = localStorage.getItem('nfs_garage_last_car');
    const pick = S.cars.find((c) => c.id === hashId) || S.cars.find((c) => c.id === last) || S.cars[0];
    if (pick) await selectCar(pick.id);
    else { setLoading(false); $('#topCarName').textContent = '没有发现车辆资源'; }
  } catch (e) {
    console.error(e);
    setLoading(false);
    $('#topCarName').textContent = '无法连接本地服务';
    toast('初始化失败：' + e.message, 'err');
  }
}

init();
