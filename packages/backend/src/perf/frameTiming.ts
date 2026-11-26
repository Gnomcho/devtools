import type { WebGLRenderer, WebGPURenderer } from 'pixi.js';
import { PixiHandler } from '../handler';

/**
 * Measures what one frame costs, so the panel can estimate how many frames per second the page
 * could draw if nothing capped it (the display's refresh rate always does in a browser).
 *
 * - JS: time inside requestAnimationFrame callbacks (the Pixi ticker, the game's update code, other
 *   rAF loops), minus the rendering and the devtools' own work done inside them.
 * - Render: CPU time inside `renderer.render()`: walking the scene, batching, issuing draw calls.
 * - GPU: time the GPU spends running those draw calls. WebGL2 measures it with a timer query;
 *   WebGPU without the `timestamp-query` feature can only time submit → work done, an upper bound.
 *
 * Nothing runs until the panel asks for a report, and it stops on its own 3 s after the last one.
 */

/** What one display frame cost; `gpuPending` counts renders whose GPU time hasn't come back yet. */
interface FrameRecord {
  key: number;
  start: number;
  js: number;
  render: number;
  devtools: number;
  renders: number;
  gpu: number;
  gpuPending: number;
  gpuMeasured: number;
}

export type GpuTimingMethod = 'timer-query' | 'submitted-work-done';

export interface FrameTimingReport {
  /** Display frames per second (requestAnimationFrame) and frames that rendered at least once. */
  displayFps: number;
  fps: number;
  frames: number;
  /** Average ms per rendered frame. `gpu` is null when it can't be measured. */
  js: number;
  render: number;
  gpu: number | null;
  devtools: number;
  cpu: number;
  total: number;
  p95: number;
  worst: number;
  /** 1000 / (JS + render + GPU) ms: the work done back to back. */
  maxFps: number | null;
  /** 1000 / max(CPU, GPU) ms: when the GPU draws one frame while the CPU prepares the next. */
  maxFpsOverlap: number | null;
  bound: 'cpu' | 'gpu' | null;
  gpuMethod: GpuTimingMethod | null;
  /** Why the GPU time is missing, when it is. */
  gpuNote: string | null;
  /** Renders per rendered frame (more than 1 means something renders twice). */
  rendersPerFrame: number;
}

const WINDOW_MS = 1000;
const KEEP_MS = 2500;
const WANTED_MS = 3000;

type FrameCallbackFn = FrameRequestCallback & { __devtoolIgnore?: boolean };
type RafWindow = Window & typeof globalThis & { __devtoolRafPatched?: boolean };

/** WebGL2 TIME_ELAPSED queries, one per top-level render, read back a few frames later. */
class GlTimer {
  private _free: WebGLQuery[] = [];
  private _pending: { query: WebGLQuery; frame: FrameRecord }[] = [];
  private _active: { query: WebGLQuery; frame: FrameRecord } | null = null;

  constructor(
    public readonly gl: WebGL2RenderingContext,
    private _ext: { TIME_ELAPSED_EXT: number; GPU_DISJOINT_EXT: number },
  ) {}

  public begin(frame: FrameRecord) {
    // only one TIME_ELAPSED query can run at a time
    if (this._active || this.gl.isContextLost()) return;
    this.poll();
    // a GPU that never answers shouldn't make us leak queries
    if (this._pending.length > 120) this._drop(this._pending.splice(0, 60));
    const query = this._free.pop() ?? this.gl.createQuery();
    if (!query) return;
    this.gl.beginQuery(this._ext.TIME_ELAPSED_EXT, query);
    this._active = { query, frame };
    frame.gpuPending++;
  }

  public end() {
    if (!this._active) return;
    if (!this.gl.isContextLost()) this.gl.endQuery(this._ext.TIME_ELAPSED_EXT);
    this._pending.push(this._active);
    this._active = null;
  }

  /** Hands finished results to their frames. Results only become available in a later task. */
  public poll() {
    if (!this._pending.length || this.gl.isContextLost()) return;
    const gl = this.gl;
    const disjoint = gl.getParameter(this._ext.GPU_DISJOINT_EXT);
    while (this._pending.length) {
      const { query, frame } = this._pending[0];
      if (!disjoint && !gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) break;
      this._pending.shift();
      frame.gpuPending--;
      // a disjoint event (clock change, context switch) makes every result in flight meaningless
      if (!disjoint) {
        frame.gpu += gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
        frame.gpuMeasured++;
      }
      this._free.push(query);
    }
  }

  public destroy() {
    if (this._active) this.end();
    this._drop(this._pending.splice(0));
    if (!this.gl.isContextLost()) for (const query of this._free) this.gl.deleteQuery(query);
    this._free.length = 0;
  }

  private _drop(entries: { query: WebGLQuery; frame: FrameRecord }[]) {
    for (const { query, frame } of entries) {
      frame.gpuPending--;
      if (!this.gl.isContextLost()) this.gl.deleteQuery(query);
    }
  }
}

/**
 * WebGPU without timestamp queries: time from the end of a render (Pixi submits there) to the
 * queue reporting that work done. Includes the round trip, so it reads a little high.
 */
class GpuQueueTimer {
  private _doneAt = 0;

  constructor(public readonly device: GPUDevice) {}

  public end(frame: FrameRecord) {
    const submitted = performance.now();
    frame.gpuPending++;
    this.device.queue.onSubmittedWorkDone().then(
      () => {
        const now = performance.now();
        // renders that overlap on the GPU only count once
        frame.gpu += Math.max(0, now - Math.max(submitted, this._doneAt));
        frame.gpuMeasured++;
        frame.gpuPending--;
        this._doneAt = now;
      },
      () => frame.gpuPending--,
    );
  }
}

export class FrameTiming extends PixiHandler {
  public requestedAt = -Infinity;

  private _frames: FrameRecord[] = [];
  private _current: FrameRecord | null = null;
  private _rafDepth = 0;
  private _renderDepth = 0;
  private _renderStart = 0;
  private _nestedDevtools = 0;
  private _loopWindow: RafWindow | null = null;
  private _originalRaf = new WeakMap<Window, Window['requestAnimationFrame']>();
  private _glTimer: GlTimer | null = null;
  private _gpuTimer: GpuQueueTimer | null = null;
  private _timerFor: unknown = null;
  private _gpuNote: string | null = null;

  public get wanted() {
    return performance.now() - this.requestedAt < WANTED_MS;
  }

  public override reset() {
    this._frames = [];
    this._current = null;
    this._renderDepth = 0;
    this._glTimer?.destroy();
    this._glTimer = null;
    this._gpuTimer = null;
    this._timerFor = null;
  }

  /** The panel polls this; it also keeps the measuring switched on. */
  public get(): FrameTimingReport | null {
    const renderer = this._devtool.renderer;
    if (!renderer) return null;
    this.requestedAt = performance.now();
    this._startLoop();
    this._glTimer?.poll();
    return this._report();
  }

  /** Called by the render proxy before the real render, with the time the devtools' own update took. */
  public beginRender(devtoolsMs: number) {
    const frame = this._frame();
    frame.devtools += devtoolsMs;
    if (this._rafDepth > 0) frame.js -= devtoolsMs;
    if (this._renderDepth++ > 0) {
      // a render inside a render (generateTexture and friends) is part of the outer one
      this._nestedDevtools += devtoolsMs;
      return;
    }
    this._nestedDevtools = 0;
    frame.renders++;
    this._timers()?.begin(frame);
    this._renderStart = performance.now();
  }

  public endRender() {
    if (--this._renderDepth > 0) return;
    this._renderDepth = 0;
    const frame = this._frame();
    const elapsed = performance.now() - this._renderStart - this._nestedDevtools;
    frame.render += elapsed;
    if (this._rafDepth > 0) frame.js -= elapsed;
    this._glTimer?.end();
    this._gpuTimer?.end(frame);
  }

  private _timers() {
    const renderer = this._devtool.renderer;
    if (renderer === this._timerFor) return this._glTimer;
    this._glTimer?.destroy();
    this._glTimer = null;
    this._gpuTimer = null;
    this._timerFor = renderer;
    this._gpuNote = null;

    if (renderer?.type === 0b10) {
      const device = (renderer as WebGPURenderer).gpu?.device;
      if (device?.queue) this._gpuTimer = new GpuQueueTimer(device);
      else this._gpuNote = 'WebGPU device not available';
      return null;
    }

    const gl = (renderer as WebGLRenderer | undefined)?.gl as WebGL2RenderingContext | undefined;
    if (!gl || typeof gl.createQuery !== 'function') {
      this._gpuNote = 'needs WebGL2';
      return null;
    }
    const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    if (!ext) {
      this._gpuNote = 'browser has no GPU timer (EXT_disjoint_timer_query_webgl2)';
      return null;
    }
    this._glTimer = new GlTimer(gl, ext);
    return this._glTimer;
  }

  /** The frame now being drawn. Renders outside any rAF callback count towards the latest one. */
  private _frame() {
    return this._current ?? this._advance(-1);
  }

  private _advance(key: number) {
    const current = this._current;
    if (current && current.key === key) return current;
    const now = performance.now();
    const frame: FrameRecord = {
      key,
      start: now,
      js: 0,
      render: 0,
      devtools: 0,
      renders: 0,
      gpu: 0,
      gpuPending: 0,
      gpuMeasured: 0,
    };
    this._current = frame;
    this._frames.push(frame);
    let drop = 0;
    while (drop < this._frames.length && now - this._frames[drop].start > KEEP_MS) drop++;
    if (drop) this._frames.splice(0, drop);
    return frame;
  }

  /**
   * Our own rAF loop marks where frames begin, and patching requestAnimationFrame times every
   * callback the page registers from now on. Loops that kept a reference to the original
   * function (GSAP's ticker does) can't be seen.
   */
  private _startLoop() {
    const win = (this._devtool.canvas?.ownerDocument?.defaultView ?? window) as RafWindow;
    this._patchRaf(win);
    if (this._loopWindow === win) return;
    this._loopWindow = win;
    const raf = this._originalRaf.get(win)!;
    const loop = (time: number) => {
      if (this._loopWindow !== win) return;
      if (!this.wanted) {
        this._loopWindow = null;
        this._current = null;
        return;
      }
      this._advance(time);
      this._glTimer?.poll();
      raf.call(win, loop);
    };
    raf.call(win, loop);
  }

  private _patchRaf(win: RafWindow) {
    if (win.__devtoolRafPatched) return;
    const original = win.requestAnimationFrame;
    if (typeof original !== 'function') return;
    win.__devtoolRafPatched = true;
    this._originalRaf.set(win, original);
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const timing = this;
    const timed = (callback: FrameCallbackFn) => (time: number) => {
      const frame = timing._advance(time);
      timing._rafDepth++;
      const start = performance.now();
      try {
        callback(time);
      } finally {
        frame.js += performance.now() - start;
        timing._rafDepth--;
      }
    };
    win.requestAnimationFrame = function requestAnimationFrame(callback: FrameCallbackFn) {
      if (!timing.wanted || typeof callback !== 'function' || callback.__devtoolIgnore) {
        return original.call(win, callback);
      }
      return original.call(win, timed(callback));
    };
  }

  private _report(): FrameTimingReport {
    const now = performance.now();
    const current = this._current;
    // the frame being drawn is incomplete, and the newest ones may still wait for their GPU time
    const inWindow = this._frames.filter((f) => f !== current && now - f.start <= WINDOW_MS + 100);
    const span = inWindow.length > 1 ? inWindow[inWindow.length - 1].start - inWindow[0].start : 0;
    const displayFrames = inWindow.filter((f) => f.key >= 0).length;
    const rendered = inWindow.filter((f) => f.renders > 0);
    const gpuMethod: GpuTimingMethod | null = this._glTimer
      ? 'timer-query'
      : this._gpuTimer
        ? 'submitted-work-done'
        : null;

    let js = 0;
    let render = 0;
    let devtools = 0;
    let renders = 0;
    for (const f of rendered) {
      js += Math.max(0, f.js);
      render += f.render;
      devtools += f.devtools;
      renders += f.renders;
    }
    const n = rendered.length || 1;
    js /= n;
    render /= n;
    devtools /= n;

    // GPU time from frames whose every render has reported back
    const gpuFrames = gpuMethod ? rendered.filter((f) => f.gpuPending <= 0 && f.gpuMeasured > 0) : [];
    const gpu = gpuFrames.length ? gpuFrames.reduce((sum, f) => sum + f.gpu, 0) / gpuFrames.length : null;

    const cpu = js + render;
    const total = cpu + (gpu ?? 0);
    const totals = rendered
      .map((f) => Math.max(0, f.js) + f.render + (gpu === null ? 0 : f.gpuPending <= 0 && f.gpuMeasured ? f.gpu : gpu))
      .sort((a, b) => a - b);
    const p95 = totals.length ? totals[Math.min(totals.length - 1, Math.floor(totals.length * 0.95))] : 0;
    const worst = totals.length ? totals[totals.length - 1] : 0;
    const displayFps = span > 0 ? ((displayFrames - 1) * 1000) / span : 0;

    return {
      displayFps,
      // frames the page actually drew; fewer than the display offers when a ticker caps its rate
      fps: displayFrames ? (displayFps * Math.min(rendered.length, displayFrames)) / displayFrames : 0,
      frames: rendered.length,
      js,
      render,
      gpu,
      devtools,
      cpu,
      total,
      p95,
      worst,
      maxFps: rendered.length && total > 0 ? 1000 / total : null,
      maxFpsOverlap: rendered.length && gpu !== null && total > 0 ? 1000 / Math.max(cpu, gpu) : null,
      bound: !rendered.length ? null : gpu !== null && gpu > cpu ? 'gpu' : 'cpu',
      gpuMethod: gpu === null ? null : gpuMethod,
      gpuNote: gpu !== null ? null : this._gpuNote ?? (rendered.length ? 'waiting for GPU results' : null),
      rendersPerFrame: rendered.length ? renders / rendered.length : 0,
    };
  }
}
