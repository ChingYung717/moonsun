import { describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as THREE from 'three';
import {
  AppState,
  MAX_VALID_UTC_MS,
  MIN_VALID_UTC_MS,
} from '../src/state/AppState';
import {
  FrameRunner,
  SimulationClock,
  togglePlayPause,
} from '../src/time/Clock';
import { computeEphemeris } from '../src/astro/ephemeris';
import { computeEarthOrientation } from '../src/astro/earthOrientation';
import { computeMoonOrientation } from '../src/astro/moonOrientation';
import { computeMoonSurfaceSky } from '../src/astro/observer';
import { sceneToMoonHorizonMatrix } from '../src/astro/horizonFrames';
import { latLonToEcefUnit } from '../src/astro/frames';
import {
  clearShadowPathCache,
  computeSolarEclipsePath,
} from '../src/astro/eclipses/shadowPath';
import {
  describeRegionZh,
  evaluateChinaVisibility,
  searchEclipsesInYear,
} from '../src/astro/eclipses/search';
import * as Astronomy from 'astronomy-engine';
import { makeAstroTime } from '../src/astro/ephemeris';
import { isPointInChina } from '../src/astro/geo/chinaBoundary';
import { ScaleController } from '../src/render/scale';
import { SpaceOverlays } from '../src/render/overlays/SpaceOverlays';
import { MoonSurfaceView } from '../src/render/views/MoonSurfaceView';
import { PlanetaryTextures } from '../src/render/textures';
import { TimePanel } from '../src/ui/TimePanel';

function createMockDomEnv() {
  type Handler = (e: any) => void;
  class MockClassList {
    private set = new Set<string>();
    add(...cls: string[]) {
      cls.forEach((c) => this.set.add(c));
    }
    remove(...cls: string[]) {
      cls.forEach((c) => this.set.delete(c));
    }
    toggle(c: string, force?: boolean) {
      if (force === undefined) {
        if (this.set.has(c)) this.set.delete(c);
        else this.set.add(c);
      } else if (force) {
        this.set.add(c);
      } else {
        this.set.delete(c);
      }
    }
    contains(c: string) {
      return this.set.has(c);
    }
  }
  class MockElement {
    tagName: string;
    id = '';
    className = '';
    type = '';
    value = '';
    textContent = '';
    hidden = false;
    disabled = false;
    width = 0;
    height = 0;
    style: Record<string, string> = {};
    dataset: Record<string, string> = {};
    classList = new MockClassList();
    children: MockElement[] = [];
    parent: MockElement | null = null;
    listeners = new Map<string, Handler[]>();
    private _innerHTML = '';

    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
    }
    get innerHTML() {
      return this._innerHTML;
    }
    set innerHTML(html: string) {
      this._innerHTML = html;
      this.children = [];
      // Lightweight nested tag parser for TimePanel DOM tests
      const tokenRegex = /<\/?(input|select|option|button|div|span|p|label|h2|section)\b([^>]*)>/gi;
      const voidTags = new Set(['INPUT']);
      const stack: MockElement[] = [this];
      let m: RegExpExecArray | null;
      while ((m = tokenRegex.exec(html)) !== null) {
        const full = m[0];
        const tag = m[1].toUpperCase();
        if (full.startsWith('</')) {
          for (let i = stack.length - 1; i > 0; i--) {
            if (stack[i].tagName === tag) {
              stack.length = i;
              break;
            }
          }
          continue;
        }
        const el = new MockElement(tag);
        const attrs = m[2];
        const idM = /\bid="([^"]+)"/.exec(attrs);
        if (idM) el.id = idM[1];
        const valM = /\bvalue="([^"]*)"/.exec(attrs);
        if (valM) el.value = valM[1];
        const stepM = /\bdata-step="([^"]+)"/.exec(attrs);
        if (stepM) el.dataset.step = stepM[1];
        if (/\bstyle="[^"]*display:\s*none/i.test(attrs)) {
          el.style.display = 'none';
        }
        const parent = stack[stack.length - 1];
        el.parent = parent;
        parent.children.push(el);
        const selfClosing = full.endsWith('/>') || voidTags.has(tag);
        if (!selfClosing) {
          stack.push(el);
        }
      }
    }
    append(...nodes: MockElement[]) {
      for (const n of nodes) {
        n.parent = this;
        this.children.push(n);
      }
    }
    appendChild(n: MockElement) {
      n.parent = this;
      this.children.push(n);
      return n;
    }
    addEventListener(type: string, fn: Handler) {
      const list = this.listeners.get(type) ?? [];
      list.push(fn);
      this.listeners.set(type, list);
    }
    trigger(type: string, event: any = {}) {
      const list = this.listeners.get(type) ?? [];
      for (const fn of list) fn(event);
    }
    blur() {
      this.parent?.trigger('focusout', {});
    }
    getContext() {
      return {
        createRadialGradient: () => ({ addColorStop: () => {} }),
        fillStyle: '',
        fillRect: () => {},
        font: '',
        textAlign: '',
        textBaseline: '',
        fillText: () => {},
        clearRect: () => {},
      };
    }
    private allDescendants(): MockElement[] {
      const out: MockElement[] = [];
      const visit = (node: MockElement) => {
        for (const c of node.children) {
          out.push(c);
          visit(c);
        }
      };
      visit(this);
      return out;
    }
    querySelector(sel: string): MockElement | null {
      const all = this.allDescendants();
      if (sel.startsWith('#')) {
        const id = sel.slice(1);
        return all.find((c) => c.id === id) ?? null;
      }
      if (sel === 'input') {
        return all.find((c) => c.tagName === 'INPUT') ?? null;
      }
      return null;
    }
    querySelectorAll(sel: string): MockElement[] {
      const all = this.allDescendants();
      if (sel === 'input') {
        return all.filter((c) => c.tagName === 'INPUT');
      }
      if (sel === '[data-step]') {
        return all.filter((c) => 'step' in c.dataset);
      }
      return [];
    }
  }

  const body = new MockElement('body');
  const mockDoc = {
    body,
    createElement: (tag: string) => new MockElement(tag),
  };
  const mockWin = {
    innerWidth: 1280,
    innerHeight: 720,
    addEventListener: () => {},
  };
  return { MockElement, mockDoc, mockWin };
}

describe('Audit fixes regressions (H-1..H-2, M-1..M-5, L-1..L-8)', () => {
  it('H-1: MoonSurfaceView applies lunar horizon matrix H to Starfield and rotates stars with Moon rotation', () => {
    const prevDoc = (globalThis as any).document;
    const prevWin = (globalThis as any).window;
    const { MockElement, mockDoc, mockWin } = createMockDomEnv();
    (globalThis as any).document = mockDoc;
    (globalThis as any).window = mockWin;

    try {
      const state = new AppState({
        viewMode: 'moon',
        moonObserver: { name: '正面中心', lat: 0, lon: 0 },
      });
      const dummyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 255]), 1, 1);
      const textures: PlanetaryTextures = {
        earthDay: dummyTex,
        earthNight: dummyTex,
        earthClouds: dummyTex,
        earthNormal: dummyTex,
        earthSpecular: dummyTex,
        moonColor: dummyTex,
        sunSurface: dummyTex,
        starsMilkyWay: dummyTex,
      };
      const canvas = new MockElement('canvas') as unknown as HTMLCanvasElement;
      const moonView = new MoonSurfaceView(canvas, textures, state);

      const starfieldGroup = (moonView as any).starfield.group as THREE.Group;
      expect(starfieldGroup.matrixAutoUpdate).toBe(false);

      const t0 = Date.UTC(2026, 11, 6, 0, 0, 0);
      const t7 = t0 + 7 * 86400 * 1000;

      const runAt = (utcMs: number) => {
        const eph = computeEphemeris(utcMs);
        const earthOri = computeEarthOrientation(utcMs);
        const moonOri = computeMoonOrientation(utcMs);
        const moonSky = computeMoonSurfaceSky(utcMs, 0, 0, eph.sunEclKm, eph.moonEclKm);
        moonView.update(eph, moonSky, earthOri, moonOri);
        const expectedH = sceneToMoonHorizonMatrix(moonOri, 0, 0);
        return { actual: starfieldGroup.matrix.clone(), expected: expectedH };
      };

      const r0 = runAt(t0);
      for (let i = 0; i < 16; i++) {
        expect(r0.actual.elements[i]).toBeCloseTo(r0.expected.elements[i], 6);
      }
      // Verify a J2000 reference star direction rotates significantly over 7 days (~92 deg)
      const star0 = new THREE.Vector3(1, 0, 0).applyMatrix4(r0.actual);
      const r7 = runAt(t7);
      for (let i = 0; i < 16; i++) {
        expect(r7.actual.elements[i]).toBeCloseTo(r7.expected.elements[i], 6);
      }
      const star7 = new THREE.Vector3(1, 0, 0).applyMatrix4(r7.actual);
      const angleDeg = (Math.acos(Math.max(-1, Math.min(1, star0.dot(star7)))) * 180) / Math.PI;
      expect(angleDeg).toBeGreaterThan(80);
      expect(angleDeg).toBeLessThan(105);
    } finally {
      (globalThis as any).document = prevDoc;
      (globalThis as any).window = prevWin;
    }
  });

  it('H-2: Solar eclipse shadowPath endpoints are grid-phase invariant (< 1 km) and 1943-02-04 is central in China', () => {
    const e1943 = searchEclipsesInYear(1943).find((x) => x.id === 'solar-1943-02-04');
    expect(e1943).toBeDefined();
    expect(e1943!.chinaVisibility).toBe('central');
    expect(e1943!.chinaVisibilityLabelZh).toBe('中国可见全/环食');

    const distKm = (a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
      const ua = latLonToEcefUnit(a.lat, a.lon);
      const ub = latLonToEcefUnit(b.lat, b.lon);
      return Math.hypot(ua.x - ub.x, ua.y - ub.y, ua.z - ub.z) * 6371;
    };

    const samplePeaks = [
      e1943!.peakUtcMs,
      Date.UTC(1900, 10, 22, 7, 19, 43),
      Date.UTC(1904, 8, 9, 20, 44, 21),
      Date.UTC(2024, 3, 8, 18, 17, 16),
      Date.UTC(2045, 1, 16, 23, 56, 7),
    ];

    for (const peak of samplePeaks) {
      clearShadowPathCache();
      const p1 = computeSolarEclipsePath(peak);
      clearShadowPathCache();
      const p2 = computeSolarEclipsePath(peak + 60_000);
      expect(p1.centerLine.length).toBeGreaterThan(20);
      expect(p2.centerLine.length).toBeGreaterThan(20);
      expect(distKm(p1.centerLine[0], p2.centerLine[0])).toBeLessThan(1.0);
      expect(
        distKm(p1.centerLine[p1.centerLine.length - 1], p2.centerLine[p2.centerLine.length - 1])
      ).toBeLessThan(1.0);
    }

    // Interior sampling stability: solar-2096-11-15 must not flip China visibility across 0/30/60/90s grid phases
    const s2096 = Astronomy.SearchGlobalSolarEclipse(makeAstroTime(Date.UTC(2096, 10, 14)));
    const vis2096 = [0, 30, 60, 90].map((shiftSec) => {
      clearShadowPathCache();
      return evaluateChinaVisibility(
        'solar',
        s2096.kind === Astronomy.EclipseKind.Total ? 'solar-total' : 'solar-annular',
        s2096.peak.date.getTime() + shiftSec * 1000,
        s2096.latitude ?? 0,
        s2096.longitude ?? 0
      );
    });
    expect(new Set(vis2096).size).toBe(1);
    expect(vis2096[0]).toBe('central');
  });

  it('M-1, L-2, L-3: SpaceOverlays reuses sight-line & orbit buffers without leaks and disposes eclipse paths on rebuild', () => {
    const overlays = new SpaceOverlays();
    const state = new AppState({
      timeUtc: Date.UTC(2024, 3, 8, 18, 17, 0),
      activeEclipseKind: 'solar',
      activeEclipsePeakUtc: Date.UTC(2024, 3, 8, 18, 17, 0),
    });

    const sunLine = (overlays as any).sunSightLine as THREE.Line;
    const moonLine = (overlays as any).moonSightLine as THREE.Line;
    const moonOrbitLine = (overlays as any).moonOrbitLine as THREE.Line;
    const earthOrbitLine = (overlays as any).earthOrbitLine as THREE.Line;
    const eclipsePathGroup = (overlays as any).eclipsePathGroup as THREE.Group;

    const initialSunPosAttr = sunLine.geometry.getAttribute('position');
    const initialSunDistAttr = sunLine.geometry.getAttribute('lineDistance');
    const initialMoonPosAttr = moonLine.geometry.getAttribute('position');
    const initialMoonDistAttr = moonLine.geometry.getAttribute('lineDistance');
    const initialEarthOrbitPosAttr = earthOrbitLine.geometry.getAttribute('position');

    const scaleCtrl = new ScaleController();
    const runFrame = (utcMs: number) => {
      const s = state.get();
      const eph = computeEphemeris(utcMs);
      const ori = computeEarthOrientation(utcMs);
      scaleCtrl.setMode(s.scaleMode);
      const scale = scaleCtrl.computeSceneScale(eph);
      overlays.update(s, eph, ori, scale);
    };

    // Frame 1
    runFrame(Date.UTC(2024, 3, 8, 18, 17, 0));
    const moonOrbitPosAfterFrame1 = moonOrbitLine.geometry.getAttribute('position') as THREE.BufferAttribute;
    const moonOrbitVersion1 = moonOrbitPosAfterFrame1.version;
    const sunPosVersion1 = (initialSunPosAttr as THREE.BufferAttribute).version;

    // Frame 2 with identical time: no redundant uploads
    runFrame(Date.UTC(2024, 3, 8, 18, 17, 0));
    expect((initialSunPosAttr as THREE.BufferAttribute).version).toBe(sunPosVersion1);
    expect(moonOrbitPosAfterFrame1.version).toBe(moonOrbitVersion1);

    // Frames 3..10 advancing by 1 minute each: sight-line attributes updated in place, never replaced;
    // Moon orbit buffer not rebuilt within 6-hour cache window
    for (let m = 1; m <= 8; m++) {
      runFrame(Date.UTC(2024, 3, 8, 18, 17 + m, 0));
    }
    expect(sunLine.geometry.getAttribute('position')).toBe(initialSunPosAttr);
    expect(sunLine.geometry.getAttribute('lineDistance')).toBe(initialSunDistAttr);
    expect(moonLine.geometry.getAttribute('position')).toBe(initialMoonPosAttr);
    expect(moonLine.geometry.getAttribute('lineDistance')).toBe(initialMoonDistAttr);
    expect(earthOrbitLine.geometry.getAttribute('position')).toBe(initialEarthOrbitPosAttr);
    expect(moonOrbitLine.geometry.getAttribute('position')).toBe(moonOrbitPosAfterFrame1);
    expect(moonOrbitPosAfterFrame1.version).toBe(moonOrbitVersion1);

    // L-2: switching to another eclipse disposes all previous geometries & materials
    expect(eclipsePathGroup.children.length).toBe(4);
    const geoDisposeSpies: ReturnType<typeof vi.spyOn>[] = [];
    const matDisposeSpies: ReturnType<typeof vi.spyOn>[] = [];
    for (const child of eclipsePathGroup.children) {
      if (child instanceof THREE.Mesh || child instanceof THREE.Line) {
        geoDisposeSpies.push(vi.spyOn(child.geometry, 'dispose'));
        matDisposeSpies.push(vi.spyOn(child.material as THREE.Material, 'dispose'));
      }
    }

    state.update({
      timeUtc: Date.UTC(2009, 6, 22, 2, 35, 0),
      activeEclipsePeakUtc: Date.UTC(2009, 6, 22, 2, 35, 0),
    });
    runFrame(Date.UTC(2009, 6, 22, 2, 35, 0));
    for (const spy of geoDisposeSpies) expect(spy).toHaveBeenCalledTimes(1);
    for (const spy of matDisposeSpies) expect(spy).toHaveBeenCalledTimes(1);
  });

  it('M-2: All paths that interrupt an eclipse replay reset speedMultiplier to 1x without clobbering manual speeds', () => {
    const startReplay = (st: AppState) => {
      st.update({
        timeUtc: Date.UTC(2024, 3, 8, 17, 30, 0),
        playing: true,
        isRealtimeSync: false,
        speedMultiplier: 300,
        eclipseReplay: {
          active: true,
          startUtcMs: Date.UTC(2024, 3, 8, 17, 0, 0),
          peakUtcMs: Date.UTC(2024, 3, 8, 18, 17, 0),
          endUtcMs: Date.UTC(2024, 3, 8, 19, 30, 0),
        },
      });
    };

    // 1. stepByMs during replay
    const st = new AppState();
    const clock = new SimulationClock(st);
    startReplay(st);
    clock.stepByMs(60_000);
    expect(st.get().eclipseReplay).toBeNull();
    expect(st.get().speedMultiplier).toBe(1);

    // 2. Timeline tick click / drag (update with eclipseReplay: null)
    startReplay(st);
    st.update({ playing: false, isRealtimeSync: false, eclipseReplay: null });
    expect(st.get().eclipseReplay).toBeNull();
    expect(st.get().speedMultiplier).toBe(1);
    togglePlayPause(st);
    expect(st.get().playing).toBe(true);
    expect(st.get().speedMultiplier).toBe(1);

    // 3. setTimeUtc manual jump during replay
    startReplay(st);
    st.setTimeUtc(Date.UTC(2024, 3, 8, 18, 0, 0), true);
    expect(st.get().eclipseReplay).toBeNull();
    expect(st.get().speedMultiplier).toBe(1);

    // 4. FrameRunner error recovery during replay
    startReplay(st);
    const runner = new FrameRunner(st, clock, () => {
      throw new Error('boom');
    });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      runner.runFrame(1000);
    } finally {
      errSpy.mockRestore();
    }
    expect(st.get().eclipseReplay).toBeNull();
    expect(st.get().speedMultiplier).toBe(1);

    // 5. Undo after jumping during an active replay (e.g. Timeline tick click -> Undo) must reset speed to 1x, NOT 300x!
    startReplay(st);
    st.pushUndoSnapshot('时间轴刻度跳转');
    st.update({ playing: false, isRealtimeSync: false, eclipseReplay: null });
    st.setTimeUtc(Date.UTC(2024, 3, 9, 0, 0, 0), true);
    expect(st.get().speedMultiplier).toBe(1);
    const undone = st.undoLastJump();
    expect(undone).not.toBeNull();
    expect(st.get().eclipseReplay).toBeNull();
    expect(st.get().speedMultiplier).toBe(1);

    // 6. Explicit user speed change preserves chosen speed; normal stepByMs & undo without replay preserve manual speed
    startReplay(st);
    st.update({ speedMultiplier: 3600, eclipseReplay: null });
    expect(st.get().speedMultiplier).toBe(3600);
    clock.stepByMs(60_000);
    expect(st.get().speedMultiplier).toBe(3600);
    st.pushUndoSnapshot('普通高倍速跳转');
    st.setTimeUtc(Date.UTC(2024, 3, 10, 0, 0, 0), true);
    st.undoLastJump();
    expect(st.get().speedMultiplier).toBe(3600);
  });

  it('M-3: CSS #ui-root.ui-hidden hides .topbar along with docks and bottom stack', () => {
    const css = fs.readFileSync(
      path.resolve(process.cwd(), 'src/ui/styles.css'),
      'utf-8'
    );
    expect(css).toMatch(/#ui-root\.ui-hidden\s+\.topbar[\s\S]*?opacity:\s*0;[\s\S]*?pointer-events:\s*none;/);
  });

  it('M-4 & L-1: TimePanel hides stale custom timezone option and immediately restores inputs on Esc when paused', () => {
    const prevDoc = (globalThis as any).document;
    const { mockDoc } = createMockDomEnv();
    (globalThis as any).document = mockDoc;

    try {
      const fixedUtc = Date.UTC(2026, 5, 15, 12, 0, 0);
      const state = new AppState({
        timeUtc: fixedUtc,
        playing: false,
        isRealtimeSync: false,
      });
      const clock = new SimulationClock(state);
      const panel = new TimePanel(state, clock);
      const el = panel.el as any;

      // M-4: Switch to non-preset timezone, then back to Asia/Shanghai
      state.setEarthLocation({ name: '马德里', lat: 40.42, lon: -3.7, timezone: 'Europe/Madrid' });
      const customOpt = el.querySelector('#tz-custom-opt');
      expect(customOpt.value).toBe('Europe/Madrid');
      expect(customOpt.style.display).toBe('block');
      expect(customOpt.hidden).toBe(false);

      state.setEarthLocation({ name: '北京', lat: 39.9, lon: 116.4, timezone: 'Asia/Shanghai' });
      expect(customOpt.style.display).toBe('none');
      expect(customOpt.hidden).toBe(true);
      expect(customOpt.disabled).toBe(true);
      expect(customOpt.value).toBe('');
      expect(customOpt.textContent).toBe('');

      // L-1: Focus, edit year while paused, press Esc -> immediately reverts input value
      const dtInputs = el.querySelector('#dt-inputs');
      const yearInput = el.querySelector('#in-year');
      expect(yearInput.value).toBe('2026');
      dtInputs.trigger('focusin', {});
      yearInput.value = '1999';
      yearInput.trigger('input', {});
      yearInput.trigger('keydown', { key: 'Escape', preventDefault: () => {} });
      expect(yearInput.value).toBe('2026');
    } finally {
      (globalThis as any).document = prevDoc;
    }
  });

  it('M-5 & L-6: describeRegionZh uses China polygon (not bbox) and China boundary includes Hong Kong & Macau', () => {
    // M-5: Non-China points inside rectangular bbox must NOT be labeled China
    expect(describeRegionZh(26.5, 123.56)).not.toContain('中国'); // East China Sea (1958-04-19)
    expect(describeRegionZh(19.03, 95.68)).not.toContain('中国'); // Myanmar (1944-07-20)
    expect(describeRegionZh(40.0, 134.0)).not.toContain('中国'); // Sea of Japan
    expect(describeRegionZh(48.0, 138.0)).not.toContain('中国'); // Russian Far East
    expect(describeRegionZh(47.92, 106.92)).not.toContain('中国'); // Ulaanbaatar

    // L-6: Hong Kong & Macau are inside China boundary and described as South China
    expect(isPointInChina(22.32, 114.17)).toBe(true); // Hong Kong
    expect(isPointInChina(22.2, 113.55)).toBe(true); // Macau
    expect(describeRegionZh(22.32, 114.17)).toBe('中国华南及东南沿海');
    expect(describeRegionZh(22.2, 113.55)).toBe('中国华南及东南沿海');
  });

  it('L-4: undoLastJump restores exact groundLockTarget/moonLockTarget without overwriting free camera', () => {
    const state = new AppState({
      viewMode: 'ground',
      activeEclipseKind: 'solar',
      activeEclipsePeakUtc: Date.UTC(2024, 3, 8, 18, 17, 0),
      groundLockTarget: 'sun',
    });

    // User manually drags camera to free look
    state.update({ groundLockTarget: 'free', moonLockTarget: 'free' });
    state.pushUndoSnapshot('手动自由视角后跳转');

    // Jump somewhere else (even switching view & locking sun)
    state.update({
      viewMode: 'space',
      groundLockTarget: 'sun',
      moonLockTarget: 'earth',
      timeUtc: Date.UTC(2026, 0, 1),
    });

    const undone = state.undoLastJump();
    expect(undone).not.toBeNull();
    expect(state.get().viewMode).toBe('ground');
    expect(state.get().groundLockTarget).toBe('free');
    expect(state.get().moonLockTarget).toBe('free');
  });

  it('L-5: Pressing play at max/min time boundary notifies user again, while reverse playback is allowed', () => {
    const state = new AppState({
      timeUtc: MAX_VALID_UTC_MS - 1000,
      playing: true,
      speedMultiplier: 60,
      isRealtimeSync: false,
    });
    const hits: string[] = [];
    state.onTimeBoundaryReached((b) => hits.push(b));

    // Hit max boundary once
    state.setTimeUtc(MAX_VALID_UTC_MS + 10_000, false);
    expect(state.get().playing).toBe(false);
    expect(hits).toEqual(['max']);

    // Pressing play again while still at max with positive speed notifies again instead of silent no-op
    togglePlayPause(state);
    expect(state.get().playing).toBe(false);
    expect(hits).toEqual(['max', 'max']);

    // Switching to negative speed allows playing backward away from max boundary
    state.update({ speedMultiplier: -60 });
    togglePlayPause(state);
    expect(state.get().playing).toBe(true);

    // Same check at min boundary with negative speed
    state.setTimeUtc(MIN_VALID_UTC_MS - 10_000, false);
    expect(state.get().playing).toBe(false);
    expect(hits[hits.length - 1]).toBe('min');
    const countBefore = hits.length;
    togglePlayPause(state);
    expect(state.get().playing).toBe(false);
    expect(hits.length).toBe(countBefore + 1);
    expect(hits[hits.length - 1]).toBe('min');
  });

  it('L-7: Classifies hybrid solar eclipses as solar-hybrid without misclassifying pure total or narrow annular eclipses', () => {
    const e2023 = searchEclipsesInYear(2023).find((x) => x.id === 'solar-2023-04-20');
    const e2013 = searchEclipsesInYear(2013).find((x) => x.id === 'solar-2013-11-03');
    const e1966 = searchEclipsesInYear(1966).find((x) => x.id === 'solar-1966-05-20');
    const e2024 = searchEclipsesInYear(2024).find((x) => x.id === 'solar-2024-04-08');

    expect(e2023?.category).toBe('solar-hybrid');
    expect(e2023?.typeLabelZh).toBe('全环食');
    expect(e2013?.category).toBe('solar-hybrid');
    expect(e2013?.typeLabelZh).toBe('全环食');
    expect(e1966?.category).toBe('solar-annular');
    expect(e2024?.category).toBe('solar-total');
  });

  it('L-8: Build scripts use atomic verified downloads and script-relative catalog output path', () => {
    const buildScript = fs.readFileSync(
      path.resolve(process.cwd(), 'scripts/build-catalog.ts'),
      'utf-8'
    );
    expect(buildScript).not.toContain('process.cwd()');
    expect(buildScript).toContain('fileURLToPath(import.meta.url)');

    const fetchScript = fs.readFileSync(
      path.resolve(process.cwd(), 'scripts/fetch-textures.sh'),
      'utf-8'
    );
    expect(fetchScript).toContain('.part');
    expect(fetchScript).toContain('is_valid_image');
    expect(fetchScript).toContain('mv -f');
  });

  it('Shader & render hygiene: sky shader guards zenith zero-vector normalization and GroundView/MoonBody reuse Matrix4', () => {
    const skyShader = fs.readFileSync(
      path.resolve(process.cwd(), 'src/render/shaders/sky.glsl.ts'),
      'utf-8'
    );
    expect(skyShader).not.toContain('normalize(vec3(dir.x, 0.0, dir.z))');
    expect(skyShader).toContain('length(dirH)');
    expect(skyShader).toContain('length(sunH)');

    const moonBodySrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/render/bodies/Moon.ts'),
      'utf-8'
    );
    expect(moonBodySrc).not.toContain('new THREE.Matrix4().makeScale');

    const groundViewSrc = fs.readFileSync(
      path.resolve(process.cwd(), 'src/render/views/GroundView.ts'),
      'utf-8'
    );
    expect(groundViewSrc).not.toContain('new THREE.Matrix4().makeScale');
  });
});
