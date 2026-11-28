import type { TextureDataState, TexturePreview, TexturesResponse } from '@devtool/frontend/pages/assets/assets';
import type { Container, GlTexture, TextureSource, WebGLRenderer, WebGPURenderer } from 'pixi.js';
import { PixiHandler } from '../../handler';
import { getPixiType } from '../../utils/getPixiType';
import type { TextureKind } from './preview';
import {
  fitSize,
  getGpuData,
  getResourceKind,
  PreviewEncoder,
  readBufferResource,
  readGlTexture,
  readGpuTexture,
} from './preview';

const gpuTextureFormatSize: Record<string, number> = {
  r8unorm: 1,
  r8snorm: 1,
  r8uint: 1,
  r8sint: 1,
  r16uint: 2,
  r16sint: 2,
  r16float: 2,
  rg8unorm: 2,
  rg8snorm: 2,
  rg8uint: 2,
  rg8sint: 2,
  r32float: 4,
  r32uint: 4,
  r32sint: 4,
  rg16uint: 4,
  rg16sint: 4,
  rg16float: 4,
  rgba8unorm: 4,
  'rgba8unorm-srgb': 4,
  rgba8snorm: 4,
  rgba8uint: 4,
  rgba8sint: 4,
  bgra8unorm: 4,
  'bgra8unorm-srgb': 4,
  rgb10a2unorm: 4,
  rg11b10ufloat: 4,
  rgb9e5ufloat: 4,
  rg32float: 8,
  rg32uint: 8,
  rg32sint: 8,
  rgba16uint: 8,
  rgba16sint: 8,
  rgba16float: 8,
  rgba32float: 16,
  rgba32uint: 16,
  rgba32sint: 16,
  depth16unorm: 2,
  depth24plus: 3,
  'depth24plus-stencil8': 4,
  depth32float: 4,
  stencil8: 1,
  'depth32float-stencil8': 5,
};

/** Unloaded textures are kept in the list so they can be inspected, up to this many. */
const MAX_UNLOADED = 300;
/** Previews kept in memory; a thumbnail is a few KB of WebP. */
const MAX_CACHED_PREVIEWS = 800;
/** How long one `getPreviews` call may spend encoding before handing back what it has. */
const PREVIEW_BUDGET_MS = 12;

interface CachedPreview {
  version: number;
  url: string | null;
}

/** The listeners put on a source to notice new pixels, so they can be taken off again. */
interface Tracking {
  bump: () => void;
  forget: () => void;
}

export class Textures extends PixiHandler {
  private _sources: Map<number, TextureSource> = new Map();
  private _versions: WeakMap<TextureSource, number> = new WeakMap();
  private _tracked: Map<TextureSource, Tracking> = new Map();
  private _lastUsed: WeakMap<TextureSource, number> = new WeakMap();
  private _previews: Map<string, CachedPreview> = new Map();
  private _pending: Map<string, Promise<void>> = new Map();
  private _unloaded: Map<number, TextureDataState> = new Map();
  private _previousLoaded: Map<number, TextureDataState> = new Map();
  private _encoder = new PreviewEncoder();
  /** What each scratch texture was last borrowed for by a filter or mask, by source uid. */
  private readonly _scratchUsers: Map<number, string> = new Map();
  private _scratchHook: { filterSystem: any; pop: (...args: unknown[]) => unknown } | null = null;
  private _lastJson = '';
  // random start, so a reloaded page never repeats a revision an open panel already holds
  private _revision = Math.floor(Math.random() * 1e9);

  public override init() {
    this.reset();
    this._watchScratchTextures();
  }

  public override reset() {
    this._tracked.forEach((tracking, source) => this._untrack(source, tracking));
    this._tracked.clear();
    this._sources.clear();
    this._previews.clear();
    this._pending.clear();
    this._unloaded.clear();
    this._previousLoaded.clear();
    this._scratchUsers.clear();
    this._lastJson = '';
    this._revision++;
    // unhook the filter system that was hooked, which may belong to a renderer the page replaced
    const hook = this._scratchHook;
    this._scratchHook = null;
    if (hook) {
      hook.filterSystem.pop = hook.pop;
      delete hook.filterSystem.__devtoolScratch;
    }
  }

  public override update() {}

  /**
   * The texture list, without pixels. Pass the revision you already have and you get `null` back
   * while nothing changed, which keeps the once-a-second poll from shipping the list over and over.
   */
  public getState(knownRevision?: number): TexturesResponse | null {
    const textures = this._collect();
    const json = JSON.stringify(textures);

    if (json !== this._lastJson) {
      this._lastJson = json;
      this._revision++;
    }

    if (knownRevision === this._revision) return null;

    return { revision: this._revision, textures };
  }

  /** @deprecated kept for older panels; use `getState` and `getPreviews` */
  public get(): TextureDataState[] {
    return this._collect().map((texture) => ({
      ...texture,
      blob: this._previews.get(`${texture.uid}:256`)?.url ?? null,
    }));
  }

  /**
   * Previews for the given texture uids, scaled to fit `maxSize`. Encoding stops once the time
   * budget is spent so a long list never stalls the page; uids left out should be asked for again.
   * A `pending` entry is being read back asynchronously (WebGPU).
   */
  public getPreviews(uids: number[], maxSize = 256): Record<number, TexturePreview> {
    const size = Math.max(16, Math.min(2048, Math.round(maxSize)));
    const start = performance.now();
    const result: Record<number, TexturePreview> = {};

    for (const uid of uids) {
      const source = this._sources.get(uid);
      if (!source || source.destroyed) {
        // an unloaded texture keeps the preview it had while it was alive
        const kept = this._previews.get(`${uid}:${size}`) ?? this._previews.get(`${uid}:256`);
        result[uid] = kept
          ? { version: kept.version, url: kept.url }
          : { version: -1, url: null, error: 'Texture is gone' };
        continue;
      }

      const version = this._version(source);
      const key = `${uid}:${size}`;
      const cached = this._previews.get(key);

      if (cached && cached.version === version) {
        result[uid] = { version, url: cached.url };
        continue;
      }

      if (this._pending.has(key)) {
        result[uid] = { version, url: cached?.url ?? null, pending: true };
        continue;
      }

      if (performance.now() - start > PREVIEW_BUDGET_MS) break;

      const preview = this._makePreview(source, size, key, version);
      if (preview) result[uid] = preview;
    }

    return result;
  }

  /** Drops every cached preview, for when render textures changed without telling anyone. */
  public refreshPreviews() {
    this._previews.clear();
    this._tracked.forEach((_tracking, source) => this._versions.set(source, this._version(source) + 1));
  }

  /** A preview as a data URL right away, for the rendering capture. WebGPU-only content can't be read synchronously. */
  public getTextureSource(source: TextureSource, maxSize = 256): string | null {
    this._track(source);
    const size = fitSize(source.pixelWidth, source.pixelHeight, maxSize);
    try {
      return this._previewSync(source, size.width, size.height);
    } catch (_) {
      return null;
    }
  }

  public getWebTextures() {
    const renderer = this._devtool.renderer;
    const glTextures: Record<number, GlTexture | GPUTexture> = {};

    this._managedSources().forEach((source) => {
      const gpuData = getGpuData(renderer, source);
      if (gpuData) glTextures[source.uid] = gpuData.gpuTexture ?? gpuData;
    });

    return glTextures;
  }

  public getMemorySize(texture: TextureSource, webTexture?: GlTexture | GPUTexture | null): number | null {
    const gpuData = webTexture ?? getGpuData(this._devtool.renderer, texture);
    if (!gpuData) return null;

    if (Array.isArray(texture.resource) && texture.resource[0] instanceof Uint8Array) {
      return texture.resource.reduce((acc: number, res: Uint8Array) => acc + res.byteLength, 0);
    }

    const bytesPerPixel = gpuTextureFormatSize[texture.format];
    if (!bytesPerPixel) return null;

    const width = gpuData.width > 0 ? gpuData.width : texture.pixelWidth;
    const height = gpuData.height > 0 ? gpuData.height : texture.pixelHeight;
    const levels = Math.max(1, texture.mipLevelCount || 1);
    let total = 0;
    for (let level = 0; level < levels; level++) {
      total += Math.max(1, width >> level) * Math.max(1, height >> level) * bytesPerPixel;
    }

    return total * Math.max(1, (texture as any).depthOrArrayLayers || 1);
  }

  private _managedSources(): TextureSource[] {
    return (this._devtool.renderer.texture.managedTextures as (TextureSource | null)[]).filter(
      (source): source is TextureSource => !!source && !source.destroyed,
    );
  }

  private _collect(): TextureDataState[] {
    const renderer = this._devtool.renderer;
    const sources = this._managedSources();
    const users = this._findUsers();
    const data: TextureDataState[] = [];
    this._watchScratchTextures();

    this._sources.clear();

    for (const source of sources) {
      this._track(source);
      this._noteRenderTargetUse(source);
      this._sources.set(source.uid, source);

      const gpuData = getGpuData(renderer, source);
      let kind = getResourceKind(source);
      const user = users.get(source.uid) ?? (kind === 'render' ? this._scratchUser(source) : undefined);
      if (kind === 'canvas' && user?.startsWith('Text')) kind = 'text';

      data.push({
        uid: source.uid,
        name: source.label ?? '',
        displayName: this._displayName(source, kind, user),
        kind,
        version: this._version(source),
        gpuSize: this.getMemorySize(source, gpuData) ?? 0,
        fileSize: this._fileSize(source.label),
        pixelWidth: source.pixelWidth,
        pixelHeight: source.pixelHeight,
        width: source.width,
        height: source.height,
        mipLevelCount: source.mipLevelCount,
        autoGenerateMipmaps: source.autoGenerateMipmaps,
        format: source.format,
        dimension: source.dimension,
        alphaMode: source.alphaMode,
        antialias: source.antialias,
        destroyed: source.destroyed,
        isPowerOfTwo: source.isPowerOfTwo,
        autoGarbageCollect: source.autoGarbageCollect,
        blob: null,
        isLoaded: !!gpuData,
      });
    }

    // Since 8.15 a garbage collected texture leaves the managed list, so remember what it looked like
    const current = new Set(data.map((texture) => texture.uid));
    // let go of sources Pixi let go of, so an open panel never keeps a dropped texture alive
    this._tracked.forEach((tracking, source) => {
      if (!current.has(source.uid)) this._untrack(source, tracking);
    });
    for (const texture of data) this._unloaded.delete(texture.uid);
    for (const uid of this._scratchUsers.keys()) if (!current.has(uid)) this._scratchUsers.delete(uid);
    for (const [uid, previous] of this._previousLoaded) {
      if (!current.has(uid)) this._unloaded.set(uid, { ...previous, isLoaded: false, gpuSize: 0 });
    }
    while (this._unloaded.size > MAX_UNLOADED) {
      this._unloaded.delete(this._unloaded.keys().next().value!);
    }
    this._previousLoaded = new Map(data.map((texture) => [texture.uid, texture]));
    this._prunePreviews((uid) => current.has(uid) || this._unloaded.has(uid));

    return data.concat(Array.from(this._unloaded.values()));
  }

  private _displayName(source: TextureSource, kind: TextureKind, user: string | undefined) {
    if (source.label) return source.label;
    if (user) return user;

    switch (kind) {
      case 'render':
        return 'Render texture';
      case 'canvas':
        return 'Canvas';
      case 'video':
        return 'Video';
      case 'buffer':
        return 'Buffer';
      case 'compressed':
        return 'Compressed';
      default:
        return '';
    }
  }

  /**
   * Who draws with each unnamed texture. Text textures are pooled and never labelled, so naming them
   * after their string is the only way to tell them apart.
   */
  private _findUsers(): Map<number, string> {
    const users = new Map<number, string>();
    const stage = this._devtool.stage;
    const rendererUid = this._devtool.renderer.uid;
    if (!stage) return users;

    const stack: Container[] = [stage];
    let visited = 0;
    while (stack.length && visited++ < 50000) {
      const node = stack.pop()!;
      if (node.__devtoolIgnore) continue;

      const gpuTexture = (node as any)._gpuData?.[rendererUid]?.texture;
      if (gpuTexture?.source && 'text' in node) {
        const uid = gpuTexture.source.uid;
        if (!users.has(uid)) users.set(uid, `Text "${truncate(String((node as any).text))}"`);
      } else if ('texture' in node && (node as any).texture?.source) {
        const source = (node as any).texture.source as TextureSource;
        if (!source.label && !users.has(source.uid)) {
          const type = getPixiType(node);
          users.set(source.uid, node.label ? `${type} "${truncate(node.label)}"` : type);
        }
      }

      const children = node.children;
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
    }

    return users;
  }

  /**
   * Filters and alpha masks borrow scratch render textures from Pixi's TexturePool and give them back
   * in the same frame, so nothing in the scene points at them. Noting who had each one when its filter
   * ran is the only way to say what it is. The textures keep what was drawn into them last.
   */
  private _watchScratchTextures() {
    const filterSystem = (this._devtool.renderer as any)?.filter;
    if (!filterSystem || filterSystem.__devtoolScratch || typeof filterSystem.pop !== 'function') return;
    filterSystem.__devtoolScratch = true;

    const users = this._scratchUsers;
    // names by container, so a filter that runs every frame doesn't build a string every frame
    const names = new WeakMap<Container, { filters: unknown; name: string }>();
    const pop = filterSystem.pop;
    this._scratchHook = { filterSystem, pop };
    filterSystem.pop = function (this: any, ...args: unknown[]) {
      try {
        const filterData = this._filterStack?.[this._filterStackIndex - 1];
        const source = filterData && !filterData.skip ? filterData.inputTexture?.source : null;
        const container = filterData?.container as Container | undefined;
        if (source && container && Array.isArray(filterData.filters)) {
          let known = names.get(container);
          if (!known || known.filters !== filterData.filters) {
            known = { filters: filterData.filters, name: describeScratchUse(container, filterData.filters) };
            names.set(container, known);
          }
          users.set(source.uid, known.name);
        }
      } catch {
        // other Pixi internals: the texture keeps a generic name
      }

      return pop.apply(this, args);
    };
  }

  /** A render texture no sprite shows: a filter or mask scratch texture, named after its last user if seen. */
  private _scratchUser(source: TextureSource) {
    const seen = this._scratchUsers.get(source.uid);
    if (seen) return seen;
    // the pool hands out power-of-two sizes; seen before the panel was watching
    if (!source.label && isPowerOfTwo(source.pixelWidth) && isPowerOfTwo(source.pixelHeight))
      return 'Scratch texture (pooled)';

    return undefined;
  }

  private _fileSize(label: string | undefined): number | null {
    if (!label || label.startsWith('data:')) return null;
    try {
      const url = new URL(label, location.href).href;
      const entry = performance.getEntriesByName(url)[0] as PerformanceResourceTiming | undefined;
      if (entry && entry.encodedBodySize > 0) return entry.encodedBodySize;
    } catch (_) {
      // not a URL
    }

    return null;
  }

  private _makePreview(source: TextureSource, maxSize: number, key: string, version: number): TexturePreview | null {
    const { width, height } = fitSize(source.pixelWidth, source.pixelHeight, maxSize);
    const renderer = this._devtool.renderer;
    const kind = getResourceKind(source);
    const onGpu = !!getGpuData(renderer, source);

    // WebGPU reads are asynchronous: start one and report it as pending
    if (renderer.type === 0b10 && onGpu && kind !== 'image' && kind !== 'video' && kind !== 'buffer') {
      const fallback = kind === 'canvas' ? this._previewFromResource(source, width, height) : null;
      const job = readGpuTexture(renderer as WebGPURenderer, source)
        .then((pixels) => {
          const url = pixels ? this._encoder.fromPixels(pixels, width, height) : fallback;
          this._store(key, { version, url });
        })
        .catch(() => this._store(key, { version, url: fallback }))
        .finally(() => this._pending.delete(key));
      this._pending.set(key, job);

      return { version, url: null, pending: true };
    }

    try {
      const url = this._previewSync(source, width, height);
      this._store(key, { version, url });

      return { version, url, error: url ? undefined : `No preview for ${kind} textures` };
    } catch (error) {
      this._store(key, { version, url: null });

      return { version, url: null, error: (error as Error).message };
    }
  }

  private _previewSync(source: TextureSource, width: number, height: number): string | null {
    const renderer = this._devtool.renderer;
    const kind = getResourceKind(source);
    const onGpu = !!getGpuData(renderer, source);

    if (kind === 'image' || kind === 'video') return this._previewFromResource(source, width, height);

    if (kind === 'buffer') {
      const pixels = readBufferResource(source);

      return pixels ? this._encoder.fromPixels(pixels, width, height) : null;
    }

    // a canvas resource may have been cleared or reused since upload, so trust what the GPU holds
    if (onGpu && renderer.type !== 0b10) {
      const pixels = readGlTexture(renderer as WebGLRenderer, source, width, height);
      if (pixels) return this._encoder.fromPixels(pixels, width, height);
    }

    return kind === 'canvas' ? this._previewFromResource(source, width, height) : null;
  }

  private _previewFromResource(source: TextureSource, width: number, height: number): string | null {
    const resource = source.resource as CanvasImageSource | null;
    if (!resource) return null;

    return this._encoder.fromImage(resource, width, height);
  }

  private _store(key: string, preview: CachedPreview) {
    this._previews.delete(key);
    this._previews.set(key, preview);
    while (this._previews.size > MAX_CACHED_PREVIEWS) {
      this._previews.delete(this._previews.keys().next().value!);
    }
  }

  private _prunePreviews(keep: (uid: number) => boolean) {
    for (const key of this._previews.keys()) {
      if (!keep(Number(key.split(':')[0]))) this._previews.delete(key);
    }
  }

  private _version(source: TextureSource) {
    return this._versions.get(source) ?? 0;
  }

  /** Render textures change without events; when one has been used since we last looked, assume new pixels. */
  private _noteRenderTargetUse(source: TextureSource) {
    if (source.resource) return;
    const lastUsed = (source as any)._gcLastUsed ?? (source as any)._touched;
    if (typeof lastUsed !== 'number') return;
    const previous = this._lastUsed.get(source);
    this._lastUsed.set(source, lastUsed);
    if (previous !== undefined && previous !== lastUsed) this._versions.set(source, this._version(source) + 1);
  }

  private _track(source: TextureSource) {
    if (this._tracked.has(source)) return;

    const tracking: Tracking = {
      bump: () => this._versions.set(source, this._version(source) + 1),
      forget: () => this._untrack(source, tracking),
    };
    source.on('update', tracking.bump);
    source.on('resize', tracking.bump);
    source.on('unload', tracking.bump);
    source.once('destroy', tracking.forget);
    this._tracked.set(source, tracking);
    if (!this._versions.has(source)) this._versions.set(source, 0);
  }

  private _untrack(source: TextureSource, tracking: Tracking) {
    source.off('update', tracking.bump);
    source.off('resize', tracking.bump);
    source.off('unload', tracking.bump);
    source.off('destroy', tracking.forget);
    this._tracked.delete(source);
  }
}

function isPowerOfTwo(value: number) {
  return value > 0 && (value & (value - 1)) === 0;
}

/** Pixi's own default labels say nothing about which object it is. */
const DEFAULT_LABELS = new Set([
  'Sprite',
  'Container',
  'Graphics',
  'Text',
  'BitmapText',
  'HTMLText',
  'Mesh',
  'TilingSprite',
  'NineSliceSprite',
]);

/** e.g. `Mask scratch · Sprite in "big win › amount"` or `BlurFilter scratch · Sprite "board"`. */
function describeScratchUse(container: Container, filters: unknown[]) {
  // MaskFilter by shape, since minified builds rename classes
  const isMask =
    filters.length > 0 &&
    filters.every((filter: any) => 'sprite' in filter && filter.resources?.uMaskTexture !== undefined);
  const what = isMask ? 'Mask' : filters.map(filterName).join(' + ');

  return `${what} scratch · ${describeNode(container)}`;
}

function filterName(filter: any) {
  const name: string | undefined = filter?.constructor?.name;

  return name && name.length > 2 ? name : 'Filter';
}

function describeNode(node: Container) {
  const type = getPixiType(node);
  const label = (container: Container) =>
    container.label && !DEFAULT_LABELS.has(container.label) ? truncate(container.label, 24) : null;
  const own = label(node);
  if (own) return `${type} "${own}"`;

  const path: string[] = [];
  for (let parent = node.parent, depth = 0; parent && depth < 8 && path.length < 2; parent = parent.parent, depth++) {
    const name = label(parent);
    if (name) path.unshift(name);
  }

  return path.length ? `${type} in "${path.join(' › ')}"` : type;
}

function truncate(text: string, length = 40) {
  const singleLine = text.replace(/\s+/g, ' ');

  return singleLine.length > length ? `${singleLine.slice(0, length - 1)}…` : singleLine;
}
