// ORBHOLE — dom.js: the landing page and the desktop toolbar (index.html). main.js talks to the DOM only here.
//
//   const dom = new DomUI({ onEnterVR, onEnterAR, onDesktop, onMode, onTheme, onReform, onSound, onAutoReform });
//   dom.setSupport({ vr, ar, reason })   show Enter VR / Enter Mixed Reality; reason explains a missing WebXR:
//                                        'insecure' | 'no-webxr' | 'unsupported' | 'error' | any sentence
//   dom.setState({ mode, theme, sound, autoReform })   any subset (also recolours the page to the theme)
//   dom.showLanding() / dom.showDesktop() / dom.hideAll()   (hideAll while an XR session runs)
//   dom.toast(text, ms = 2600)
//   dom.canvas                           the full-screen <canvas id="scene"> for the renderer
//   dom.view                             'landing' | 'desktop' | 'xr'
//
// Callbacks: onEnterVR() / onEnterAR() may return a promise (the button shows a busy state until it settles,
// and a rejection is shown as a toast); onDesktop(); onMode(id); onTheme(id); onReform(); onSound(on);
// onAutoReform(on), onRecenter(), onPerf(). Toolbar presses update the UI right away (optimistic) and main confirms
// with setState().
// "Play on this screen" switches to the desktop view itself (main may call showDesktop() again: harmless).
// The home button on the toolbar returns to the landing page without a callback (the scene keeps running).
// Keyboard (desktop view): 1/2/3 mode, T / Shift+T theme, R reform, A auto-reform, M sound, H or ? help, Esc;
// also on the landing page: C recenter the view (onRecenter), F the performance readout (onPerf).
//   dom.setPerf(text | null)             small fixed performance readout (null hides it)
//   dom.landingInset()                   right edge (px) of the landing page's left column, 0 when it is not a column

import { MODES, THEMES, themeById, hexToRgb } from './config.js';

const COACH_SECS = 6.5;
const COACH = {
  blackhole: {
    mouse: 'Hold the <b>left button</b> to pull the orbs in · <b>right-click</b> or <b>Space</b> to explode',
    touch: '<b>Hold a finger</b> to pull the orbs in · tap <b>BOOM</b> (or a second finger) to explode',
  },
  sculpt: {
    mouse: 'Move to <b>push</b> · hold the <b>left button</b> to grab a chunk · hold <b>Space</b> to pinch strands',
    touch: '<b>Touch and drag</b> to grab a chunk and move it · two fingers to look around',
  },
  vacuum: {
    mouse: 'Hold the <b>left button</b> to vacuum the orbs · <b>accent orbs</b> are worth 5',
    touch: '<b>Hold a finger</b> to vacuum the orbs · <b>accent orbs</b> are worth 5',
  },
};
const REASONS = {
  insecure: 'VR needs a secure (https) page — open the https:// address in the Meta Quest Browser. Or play with your {ptr} right here.',
  'no-webxr': 'Open this page in the <strong>Meta Quest Browser</strong> to play in VR — or play with your {ptr} right here.',
  unsupported: 'No VR headset found. Open this page in the <strong>Meta Quest Browser</strong> to play in VR — or play with your {ptr} right here.',
  error: 'Couldn’t check for VR. Open this page in the <strong>Meta Quest Browser</strong> to play in VR — or play with your {ptr} right here.',
};

const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const rgbTriplet = (hex) => hexToRgb(hex).map((c) => Math.round(c * 255)).join(', ');

export class DomUI {
  constructor(cb = {}) {
    this.cb = cb;
    this.state = { mode: MODES[0].id, theme: THEMES[0].id, sound: true, autoReform: true };
    this.view = 'landing';
    this.support = null;
    this.doc = document.documentElement;
    const $ = (id) => document.getElementById(id);
    this.el = {
      landing: $('landing'), toolbar: $('toolbar'), help: $('help'), coach: $('coach'), toast: $('toast'),
      vr: $('btn-vr'), ar: $('btn-ar'), desktop: $('btn-desktop'), status: $('xr-status'),
      reform: $('btn-reform'), sound: $('btn-sound'), autoreform: $('btn-autoreform'), helpBtn: $('btn-help'), home: $('btn-home'),
      modes: document.querySelector('#toolbar .modes'), swatches: $('theme-swatches'),
    };
    this.canvas = $('scene');
    if (this.el.status) this.el.status.dataset.ready = '1';
    this.touch = this.doc.classList.contains('touch');
    this._toastT = 0; this._coachT = 0; this._coached = false;

    this._buildSwatches();
    this._wire();
    this.setState(this.state);
  }

  /* ---------------------------------------------------------------- public API */
  setSupport({ vr = false, ar = false, reason = '' } = {}) {
    this.support = { vr: !!vr, ar: !!ar, reason: reason || '' };
    const { el } = this;
    if (el.vr) el.vr.hidden = !vr;
    if (el.ar) el.ar.hidden = !ar;
    if (el.desktop) el.desktop.classList.toggle('primary', !vr && !ar);
    // with VR available, Mixed Reality is the secondary choice; alone it leads
    if (el.ar) el.ar.classList.toggle('primary', !!ar && !vr);
    if (el.ar) el.ar.classList.toggle('mr', !(ar && !vr));
    const st = el.status;
    if (!st) return;
    const ptr = this.touch ? 'finger' : 'mouse';
    if (vr || ar) {
      st.dataset.state = 'ready';
      st.innerHTML = '<span>' + (vr
        ? 'Headset ready. For hand tracking, <strong>put your controllers down</strong> before you enter.'
        : 'Mixed reality is ready. <strong>Put your controllers down</strong> to use your hands.') + '</span>';
    } else {
      st.dataset.state = 'none';
      const r = String(reason || 'no-webxr');
      st.innerHTML = '<span>' + (REASONS[r] ? REASONS[r].replace('{ptr}', ptr)
        : /\s/.test(r) ? esc(r) : REASONS['no-webxr'].replace('{ptr}', ptr)) + '</span>';
    }
  }

  setState(s = {}) {
    if (!s) return;
    const st = this.state;
    if (typeof s.mode === 'string' && MODES.some((m) => m.id === s.mode)) st.mode = s.mode;
    if (typeof s.theme === 'string') st.theme = themeById(s.theme).id;
    if (typeof s.sound === 'boolean') st.sound = s.sound;
    if (typeof s.autoReform === 'boolean') st.autoReform = s.autoReform;
    // modes
    const idx = Math.max(0, MODES.findIndex((m) => m.id === st.mode));
    if (this.el.modes) this.el.modes.style.setProperty('--i', idx);
    for (const m of MODES) {
      const b = document.getElementById('mode-' + m.id);
      if (b) { b.setAttribute('aria-checked', String(m.id === st.mode)); b.tabIndex = m.id === st.mode ? 0 : -1; }
    }
    // themes
    for (const b of this.el.swatches ? this.el.swatches.children : []) {
      const on = b.dataset.theme === st.theme;
      b.setAttribute('aria-checked', String(on));
      b.tabIndex = on ? 0 : -1;
    }
    this._applyTheme(themeById(st.theme));
    // toggles
    if (this.el.sound) this.el.sound.setAttribute('aria-pressed', String(st.sound));
    if (this.el.autoreform) {
      this.el.autoreform.setAttribute('aria-pressed', String(st.autoReform));
      this.el.autoreform.classList.toggle('dim', st.mode !== 'blackhole');
    }
  }

  showLanding() {
    this.view = 'landing';
    this.doc.classList.remove('in-xr');
    this._closeHelp();
    this._coach(null);
    const { landing, toolbar } = this.el;
    if (landing) { landing.hidden = false; requestAnimationFrame(() => landing.classList.remove('is-hidden')); landing.removeAttribute('inert'); }
    if (toolbar) { toolbar.classList.add('is-hidden'); toolbar.setAttribute('inert', ''); }
    this._busy(this.el.vr, false); this._busy(this.el.ar, false);
  }

  showDesktop() {
    const was = this.view;
    this.view = 'desktop';
    this.doc.classList.remove('in-xr');
    const { landing, toolbar } = this.el;
    if (landing) { landing.classList.add('is-hidden'); landing.setAttribute('inert', ''); }
    if (toolbar) {
      toolbar.hidden = false;
      toolbar.removeAttribute('inert');
      requestAnimationFrame(() => requestAnimationFrame(() => toolbar.classList.remove('is-hidden')));
    }
    if (was !== 'desktop' && !this._coached) { this._coached = true; setTimeout(() => this.view === 'desktop' && this._coach(this.state.mode), 600); }
  }

  hideAll() {
    this.view = 'xr';
    this.doc.classList.add('in-xr');
    this._closeHelp();
    this._coach(null);
    const { landing, toolbar } = this.el;
    if (landing) { landing.classList.add('is-hidden'); landing.setAttribute('inert', ''); }
    if (toolbar) { toolbar.classList.add('is-hidden'); toolbar.setAttribute('inert', ''); }
    this._busy(this.el.vr, false); this._busy(this.el.ar, false);
  }

  toast(text, ms = 2600) {
    const t = this.el.toast;
    if (!t) return;
    t.textContent = String(text == null ? '' : text);
    t.classList.add('show');
    clearTimeout(this._toastT);
    this._toastT = setTimeout(() => t.classList.remove('show'), Math.max(800, ms));
  }

  setPerf(text) {
    let el = this.el.perf;
    if (text == null) { if (el) el.hidden = true; return; }
    if (!el) {
      el = this.el.perf = document.createElement('pre');
      el.id = 'perf';
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText = 'position:fixed;left:max(10px,env(safe-area-inset-left));bottom:max(10px,env(safe-area-inset-bottom));'
        + 'z-index:6;margin:0;padding:6px 9px;border-radius:9px;pointer-events:none;white-space:pre;'
        + 'font:500 11px/1.35 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color:#cfe8ff;'
        + 'background:rgba(6,8,20,0.66);border:1px solid rgba(255,255,255,0.1)';
      document.body.appendChild(el);
    }
    el.hidden = false;
    if (el.textContent !== text) el.textContent = text;
  }

  landingInset() {
    const card = this.el.landing && this.el.landing.querySelector('.card');
    if (!card) return 0;
    const r = card.getBoundingClientRect();
    const w = window.innerWidth || 1;
    // a left column (laptops, the Quest 2D window): the card ends well before the middle of the screen
    return r.width > 0 && r.left < w * 0.2 && r.right < w * 0.62 ? r.right : 0;
  }

  /* ---------------------------------------------------------------- internals */
  _call(name, ...args) {
    const fn = this.cb[name];
    if (typeof fn !== 'function') return undefined;
    try { return fn(...args); } catch (e) { console.error('[dom]', name, e); this.toast(e && e.message ? e.message : 'Something went wrong'); return undefined; }
  }

  _busy(btn, on) { if (btn) { if (on) btn.setAttribute('aria-busy', 'true'); else btn.removeAttribute('aria-busy'); } }

  _enter(btn, name, label) {
    if (!btn || btn.getAttribute('aria-busy') === 'true') return;
    const r = this._call(name);
    if (r && typeof r.then === 'function') {
      this._busy(btn, true);
      r.then(() => this._busy(btn, false), (e) => {
        this._busy(btn, false);
        console.warn('[dom]', name, e);
        this.toast(`Couldn’t start ${label}${e && e.message ? ': ' + e.message : '.'}`, 4200);
      });
    }
  }

  _buildSwatches() {
    const box = this.el.swatches;
    if (!box) return;
    box.textContent = '';
    for (const t of THEMES) {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'theme-swatch';
      b.dataset.theme = t.id;
      b.setAttribute('role', 'radio');
      b.setAttribute('aria-checked', 'false');
      b.setAttribute('aria-label', `${t.name} theme`);
      b.title = `${t.name} (T)`;
      const base = t.base;
      b.style.setProperty('--c1', base[0]);
      b.style.setProperty('--c2', base[1 % base.length]);
      b.style.setProperty('--c3', base[(t.rainbow ? 3 : 2) % base.length]);
      b.style.setProperty('--ca', t.accent[0]);
      b.style.setProperty('--sky0', t.sky.top);
      b.style.setProperty('--sky1', t.sky.bottom);
      box.appendChild(b);
    }
  }

  _applyTheme(t) {
    const s = this.doc.style;
    const accent = t.floor, accent2 = t.accent[0], accent3 = t.base[1 % t.base.length];
    s.setProperty('--accent', accent);
    s.setProperty('--accent-2', accent2 === '#ffffff' ? t.base[0] : accent2);
    s.setProperty('--accent-3', accent3);
    s.setProperty('--accent-rgb', rgbTriplet(accent));
    s.setProperty('--accent-2-rgb', rgbTriplet(accent2 === '#ffffff' ? t.base[0] : accent2));
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', t.sky.top);
  }

  _coach(mode) {
    const c = this.el.coach;
    if (!c) return;
    clearTimeout(this._coachT);
    if (!mode || !COACH[mode] || (this.el.help && !this.el.help.hidden)) { c.classList.remove('show'); return; }
    c.innerHTML = COACH[mode][this.touch ? 'touch' : 'mouse'];
    c.classList.add('show');
    this._coachT = setTimeout(() => c.classList.remove('show'), COACH_SECS * 1000);
  }

  _toggleHelp(force) {
    const h = this.el.help;
    if (!h) return;
    const open = force === undefined ? h.hidden : force;
    h.hidden = !open;
    if (this.el.helpBtn) this.el.helpBtn.setAttribute('aria-expanded', String(open));
    if (open) this._coach(null);
  }

  _closeHelp() { this._toggleHelp(false); }

  _mode(id) {
    if (id === this.state.mode) return;
    this.setState({ mode: id });
    this._call('onMode', id);
    if (this.view === 'desktop') this._coach(id);
  }

  _theme(id) {
    if (id === this.state.theme) return;
    this.setState({ theme: id });
    this._call('onTheme', id);
  }

  _cycleTheme(dir) {
    const i = THEMES.findIndex((t) => t.id === this.state.theme);
    this._theme(THEMES[(i + dir + THEMES.length) % THEMES.length].id);
  }

  _reform() {
    const b = this.el.reform;
    if (b) { b.classList.remove('spin'); void b.offsetWidth; b.classList.add('spin'); }
    this._call('onReform');
  }

  _sound() { this.setState({ sound: !this.state.sound }); this._call('onSound', this.state.sound); }

  _autoReform() {
    this.setState({ autoReform: !this.state.autoReform });
    this._call('onAutoReform', this.state.autoReform);
    if (this.state.mode !== 'blackhole') this.toast('Auto-reform applies to Black Hole mode');
  }

  _wire() {
    const { el } = this;
    // mouse clicks leave no focus behind (so Space reaches the game), keyboard activation keeps it
    const click = (node, fn) => node && node.addEventListener('click', (e) => { fn(e); if (e.detail > 0 && node.blur) node.blur(); });
    click(el.vr, () => this._enter(el.vr, 'onEnterVR', 'VR'));
    click(el.ar, () => this._enter(el.ar, 'onEnterAR', 'mixed reality'));
    click(el.desktop, () => { this.showDesktop(); this._call('onDesktop'); });
    click(el.home, () => this.showLanding());
    click(el.reform, () => this._reform());
    click(el.sound, () => this._sound());
    click(el.autoreform, () => this._autoReform());
    click(el.helpBtn, () => this._toggleHelp());
    if (el.help) el.help.addEventListener('click', (e) => { if (e.target.closest('[data-close]')) this._closeHelp(); });
    for (const m of MODES) click(document.getElementById('mode-' + m.id), () => this._mode(m.id));
    if (el.swatches) {
      el.swatches.addEventListener('click', (e) => {
        const b = e.target.closest('.theme-swatch');
        if (!b) return;
        this._theme(b.dataset.theme);
        if (e.detail > 0) b.blur();
      });
    }
    // arrow keys inside the radio groups
    const arrows = (group, sel, pick) => group && group.addEventListener('keydown', (e) => {
      const d = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
      if (!d) return;
      e.preventDefault();
      const items = [...group.querySelectorAll(sel)];
      const i = items.indexOf(document.activeElement);
      const next = items[(i + d + items.length) % items.length];
      if (next) { pick(next); next.focus(); }
    });
    arrows(el.modes, '.mode', (b) => this._mode(b.dataset.mode));
    arrows(el.swatches, '.theme-swatch', (b) => this._theme(b.dataset.theme));
    // click outside the help closes it
    document.addEventListener('pointerdown', (e) => {
      if (el.help && !el.help.hidden && !el.help.contains(e.target) && !(el.helpBtn && el.helpBtn.contains(e.target))) this._closeHelp();
    }, true);
    window.addEventListener('keydown', (e) => this._key(e));
    // remember the pointer type actually used (a touch laptop starts as "mouse")
    window.addEventListener('pointerdown', (e) => {
      const t = e.pointerType === 'touch';
      if (t !== this.touch && e.pointerType !== 'pen') { this.touch = t; this.doc.classList.toggle('touch', t); this.doc.classList.toggle('mouse', !t); }
    }, { passive: true, capture: true });
  }

  _key(e) {
    if (e.key === 'Escape') { if (this.el.help && !this.el.help.hidden) { this._closeHelp(); e.preventDefault(); } return; }
    if (this.view === 'xr' || e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    const t = e.target, tag = t && t.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
    const k = e.key.toLowerCase();
    if (k === 'f') { this._call('onPerf'); e.preventDefault(); return; }
    if (k === 'c') { this._call('onRecenter'); e.preventDefault(); return; }
    if (this.view !== 'desktop') return;
    if (k === '1' || k === '2' || k === '3') this._mode(MODES[+k - 1].id);
    else if (k === 't') this._cycleTheme(e.shiftKey ? -1 : 1);
    else if (k === 'r') this._reform();
    else if (k === 'm') this._sound();
    else if (k === 'a') this._autoReform();
    else if (k === 'h' || k === '?') this._toggleHelp();
    else return;
    e.preventDefault();
  }
}
