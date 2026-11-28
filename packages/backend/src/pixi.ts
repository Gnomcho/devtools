import type { GlobalDevtoolState } from '@devtool/frontend/types';
import { DevtoolMessage } from '@devtool/frontend/types';
import type { Devtools } from '@pixi/devtools';
import type { Application, Container, Renderer, WebGLRenderer } from 'pixi.js';
import { Textures } from './assets/gpuTextures/textures';
import { extensions } from './extensions/Extensions';
import { FrameTiming } from './perf/frameTiming';
import { Rendering } from './rendering/rendering';
import { overlayExtension } from './scene/overlay/overlayExtension';
import { Scene } from './scene/scene';
import { pixiStatsExtension, totalStatsExtension } from './scene/stats/statsExtension';
import { animatedSpritePropertyExtension } from './scene/tree/extensions/animatedSprite/animatedSpritePropertyExtension';
import { containerPropertyExtension } from './scene/tree/extensions/container/containerPropertyExtension';
import { nineSlicePropertyExtension } from './scene/tree/extensions/ninesliceSprite/ninesliceSpritePropertyExtension';
import { textPropertyExtension } from './scene/tree/extensions/text/textPropertyExtension';
import { tilingSpritePropertyExtension } from './scene/tree/extensions/tilingSprite/tilingSpritePropertyExtension';
import { viewPropertyExtension } from './scene/tree/extensions/view/viewPropertyExtension';
import { isParticleContainer } from './utils/getPixiType';
import { loop } from './utils/loop';
import { Throttle } from './utils/throttle';

/**
 * PixiWrapper is a class that wraps around the PixiJS library.
 * It provides access to the main PixiJS objects such as the Application, Stage, Renderer, Canvas, and the PixiJS library itself.
 * It also provides a method to search for these objects in the window and its frames.
 */
class PixiWrapper {
  public settings = {
    throttle: 250,
  };
  public state: Omit<GlobalDevtoolState, 'active' | 'setActive'> = {
    version: null,
    setVersion: function (version: GlobalDevtoolState['version']) {
      this.version = version;
    },
  };

  public textures = new Textures(this);
  public rendering = new Rendering(this);
  public scene = new Scene(this);
  public perf = new FrameTiming(this);
  // Private properties
  private _devtools: Devtools | undefined;
  private _app: Application | undefined;
  private _stage: Container | undefined;
  private _renderer: Renderer | undefined;
  private _canvas: HTMLCanvasElement | undefined;
  private _pixi: typeof import('pixi.js') | undefined;
  private _version: string | undefined;
  private _pixiSearchedAt = 0;
  private _majorVersion: string | null = null;

  private _updateThrottle = new Throttle();

  private _initialized = false;
  /** The renderer whose render method is hooked, and the method it had before. */
  private _injected: { renderer: Renderer; render: Renderer['render'] } | undefined;
  /** The panel is open and wants the page hooked: set by inject(), cleared by reset(). */
  private _wanted = false;

  /**
   * Searches for a property in the window and its frames.
   * @param props - The properties to search for.
   * @returns The found property or undefined if not found.
   */
  public searchIFrames(props: (keyof Window)[]) {
    for (const prop of props) {
      if (window[prop]) {
        return window[prop];
      }
      if (window.frames) {
        for (let i = 0; i < window.frames.length; i += 1) {
          try {
            if (window.frames[i][prop]) {
              return window.frames[i][prop];
            }
          } catch (_) {
            // access to iframe was denied
          }
        }
      }
    }
    return undefined;
  }

  public get devtools() {
    if (this._devtools) return this._devtools;
    this._devtools = this.searchIFrames(['__PIXI_DEVTOOLS__']) as Devtools;

    if (!this._devtools) return undefined;

    const exts = this._devtools.extensions || [];
    this._devtools.extensions = exts;

    this._devtools.extensions.forEach((plugin) => {
      extensions.add(plugin);
    });

    return this._devtools;
  }

  /**
   * Gets the PixiJS Application.
   */
  public get app() {
    if (this._app) return this._app;

    this._app = this.devtools?.app;
    if (this._app) return this._app;

    this._app = this.searchIFrames(['__PIXI_APP__']) as Application;
    return this._app;
  }

  /**
   * Gets the PixiJS Stage.
   */
  public get stage() {
    if (this._stage) return this._stage;

    this._stage = this.devtools?.stage;
    if (this._stage) return this._stage;

    this._stage = this.searchIFrames(['__PIXI_STAGE__']) as Container;
    if (this._stage) return this._stage;

    this._stage = this.app?.stage;
    if (this._stage) return this._stage;

    this._stage = this.renderer?.lastObjectRendered as Container;
    return this._stage;
  }

  /**
   * Gets the PixiJS Renderer.
   */
  public get renderer() {
    if (this._renderer) return this._renderer;
    this._renderer = this.devtools?.renderer;
    if (this._renderer) return this._renderer;

    this._renderer = this.searchIFrames(['__PIXI_RENDERER__']);
    if (this._renderer) return this._renderer;

    this._renderer = this.app?.renderer;
    return this._renderer;
  }

  /**
   * Gets the PixiJS Canvas.
   */
  public get canvas() {
    if (this._canvas) return this._canvas;

    const renderer = this.renderer!;
    const validKeys = ['canvas', 'view'] as const;

    // find the first valid key
    const key = validKeys.find((key) => renderer && key in renderer) as 'view' | 'canvas' | undefined;

    this._canvas = key ? (renderer[key] as HTMLCanvasElement) : undefined;

    return this._canvas;
  }

  /**
   * Gets the PixiJS library.
   */
  public get pixi() {
    if (this._pixi) return this._pixi;

    this._pixi = this.devtools?.pixi;
    if (this._pixi) return this._pixi;

    // Most apps never expose PIXI globally, and this getter is hit for every node of every scene
    // walk, so don't scan the window and its frames more than once in a while.
    const now = Date.now();
    if (now - this._pixiSearchedAt < 2000) return undefined;
    this._pixiSearchedAt = now;

    this._pixi = this.searchIFrames(['PIXI', '__PIXI__']) as typeof import('pixi.js');
    return this._pixi;
  }

  /**
   * Gets the PixiJS version.
   */
  public get version() {
    if (this._version) return this._version;
    this._version = this._devtools?.version ?? this.pixi?.VERSION ?? '';
    return this._version;
  }

  /**
   * Gets the major version of PixiJS.
   */
  public get majorVersion() {
    if (this.version === '') {
      if (!this.stage) {
        return null;
      }

      // lets try and find the version
      const stage = this.stage;
      if (stage.effects != null && Array.isArray(stage.effects) && '_updateFlags' in stage) {
        return '8';
      }
      return '7';
    }
    // read for every node of a scene walk, so don't split the string each time
    if (this._majorVersion === null) this._majorVersion = this.version.split('.')[0];
    return this._majorVersion;
  }

  /**
   * Checks if PixiJS is active.
   * @returns A message indicating if PixiJS is active or not.
   */
  public get isPixiActive() {
    return this.app || (this.stage && this.renderer) ? DevtoolMessage.active : DevtoolMessage.inactive;
  }

  /**
   * Gets the type of renderer being used.
   */
  public get rendererType(): 'webgl' | 'webgl2' | 'webgpu' | null {
    if (!this.renderer) return null;
    return this.renderer.type === 0b10
      ? 'webgpu'
      : (this.renderer as WebGLRenderer).context.webGLVersion === 1
        ? 'webgl'
        : 'webgl2';
  }

  /**
   * Inject into the renderers render method. The panel calls this when it opens and then once a
   * second, so it is cheap to repeat. Returns whether a live renderer is hooked.
   */
  public inject() {
    this._wanted = true;
    // the page destroyed the hooked renderer without making a new one: let go of it
    if (this._injected && isDestroyed(this._injected.renderer)) this._clear();
    const renderer = this.renderer;
    if (!renderer || isDestroyed(renderer)) return false;

    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const that = this;
    if (!renderer.__devtoolInjected) {
      renderer.__devtoolInjected = true;
      // store the original render method, and which renderer it belongs to
      this._injected = { renderer, render: renderer.render };
      renderer.render = new Proxy(renderer.render, {
        apply(target, thisArg, ...args) {
          const perf = that.perf;
          if (!perf.wanted) {
            that.update();
            // @ts-expect-error - TODO: fix this type
            return target.apply(thisArg, ...args);
          }
          // time the render, and keep the devtools' own update out of the page's numbers
          const start = performance.now();
          that.update();
          perf.beginRender(performance.now() - start);
          try {
            // @ts-expect-error - TODO: fix this type
            return target.apply(thisArg, ...args);
          } finally {
            perf.endRender();
          }
        },
      });
      window.postMessage({ method: DevtoolMessage.active, data: {} }, '*');
    }
    return true;
  }

  /** The panel closed: unhook the page and forget it. */
  public reset() {
    this._wanted = false;
    this._clear();
  }

  /**
   * The page made a new app or renderer (Pixi's init hooks call this, once for the renderer and once
   * for the app). Drops the old one and, if the panel is open, hooks the new one at once rather than
   * waiting for the panel to answer the pulse.
   */
  public replaceApp() {
    this._clear();
    if (this._wanted) this.inject();
  }

  private _clear() {
    // Unhook the renderer that was hooked. After a first reset `this.renderer` already finds the
    // new one, and giving it the old renderer's methods broke it.
    const injected = this._injected;
    this._injected = undefined;
    if (injected) {
      injected.renderer.render = injected.render;
      injected.renderer.__devtoolInjected = false;
    }
    // One part failing, say on a renderer the page destroyed, must not keep the old references.
    for (const part of [this.rendering, this.scene, this.textures, this.perf]) {
      try {
        part.reset();
      } catch (error) {
        console.warn('[PixiJS Devtools] reset:', error);
      }
    }
    try {
      this._resetState();
    } catch (_) {
      // the version is looked up again below
    }
    this._devtools = undefined;
    this._app = undefined;
    this._stage = undefined;
    this._renderer = undefined;
    this._canvas = undefined;
    this._pixi = undefined;
    this._pixiSearchedAt = 0;
    this._majorVersion = null;
    this._version = undefined;
    this._initialized = false;
    window.postMessage({ method: DevtoolMessage.pulse, data: {} }, '*');
  }

  public update() {
    if (!this._initialized) {
      this.init();
    }

    this.preupdate();
    this._update();
    if (this._updateThrottle.shouldExecute(this.settings.throttle)) {
      this.updatedThrottled();
      // The walk visits every node during a render, and only feeds the scene stats, so skip it
      // unless the scene panel is reading them. Also check we are accessing the correct stage.
      if (this.scene.stats.wanted && this.renderer!.lastObjectRendered === this.stage) {
        // loop the scene graph
        loop({
          container: this.stage!,
          loop: (container) => {
            this.updateLoop(container);
          },
          test: (container) => {
            if (container.__devtoolIgnore) return false;
            if (container.__devtoolIgnoreChildren) return 'children';
            if (isParticleContainer(container)) return 'children';
            return true;
          },
        });
      }

      this.postupdate();
    }
  }

  private init() {
    this.scene.init();
    this.textures.init();
    this.rendering.init();
    this._initialized = true;
  }

  private _resetState() {
    // TODO: this will cuase us to look through all the iframes each frame if version is not present, we need to add a flag
    this.state.setVersion(this.version === '' ? `>${this.majorVersion}.0.0` : this.version);
  }

  private preupdate() {
    this._resetState();
    this.scene.preupdate();
    this.textures.preupdate();
    this.rendering.preupdate();
  }

  private _update() {
    this.scene.update();
    this.textures.update();
    this.rendering.update();
  }

  private updatedThrottled() {
    this.scene.throttledUpdate();
    this.textures.throttledUpdate();
    this.rendering.throttledUpdate();
  }

  private updateLoop(container: Container) {
    this.scene.loop(container);
    this.textures.loop(container);
    this.rendering.loop(container);
  }

  private postupdate() {
    this.scene.postupdate();
    this.textures.postupdate();
    this.rendering.postupdate();

    try {
      // post the state to the devtools
      window.postMessage({ method: DevtoolMessage.stateUpdate, data: JSON.stringify(this.state) }, '*');
    } catch (error) {
      throw new Error(`[PixiJS Devtools] Error posting state update: ${(error as Error).message}`);
    }
  }
}

extensions.add(overlayExtension);
extensions.add(totalStatsExtension, pixiStatsExtension);
extensions.add(
  containerPropertyExtension,
  viewPropertyExtension,
  textPropertyExtension,
  nineSlicePropertyExtension,
  tilingSpritePropertyExtension,
  animatedSpritePropertyExtension,
);

/** Pixi v8 drops a renderer's pipes when it is destroyed; v7 renderers never look destroyed here. */
function isDestroyed(renderer: Renderer) {
  return 'renderPipes' in renderer && renderer.renderPipes === null;
}

// Export an instance of PixiWrapper
export const PixiDevtools = new PixiWrapper();
window.__PIXI_DEVTOOLS_WRAPPER__ = PixiDevtools;
