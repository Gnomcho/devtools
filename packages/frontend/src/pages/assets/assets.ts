import type { ZustSet } from '../../lib/utils';
import type { ALPHA_MODES, TEXTURE_DIMENSIONS, TEXTURE_FORMATS } from 'pixi.js';
import type { RemoveSetters } from '../../types';

export type TextureKind = 'image' | 'video' | 'canvas' | 'text' | 'render' | 'buffer' | 'compressed' | 'unknown';

export interface TextureDataState {
  uid: number;
  gpuSize: number;
  pixelWidth: number;
  pixelHeight: number;
  width: number;
  height: number;
  mipLevelCount: number;
  autoGenerateMipmaps: boolean;
  format: TEXTURE_FORMATS;
  dimension: TEXTURE_DIMENSIONS;
  alphaMode: ALPHA_MODES;
  antialias: boolean;
  destroyed: boolean;
  isPowerOfTwo: boolean;
  autoGarbageCollect: boolean;
  /** Only filled by the deprecated `textures.get()`; previews come from `getPreviews`. */
  blob: string | null;
  isLoaded: boolean;
  /** The source's label, usually the URL it was loaded from. */
  name: string;
  /** The label, or for unlabelled textures what uses them, e.g. `Text "LOOT"`. */
  displayName: string;
  kind: TextureKind;
  /** Changes whenever the texture's pixels may have changed, so previews know to refresh. */
  version: number;
  /** Size of the downloaded file in bytes, when the page's resource timing knows it. */
  fileSize: number | null;
}

export interface TexturesResponse {
  revision: number;
  textures: TextureDataState[];
}

export interface TexturePreview {
  version: number;
  url: string | null;
  pending?: boolean;
  error?: string;
}

export interface TextureState {
  selectedTexture: TextureDataState | null;
  setSelectedTexture: (texture: TextureDataState | null) => void;

  textures: TextureDataState[];
  setTextures: (textures: TextureDataState[]) => void;

  /** Thumbnails by texture uid, kept apart from the list so a new thumbnail only redraws its own card. */
  texturePreviews: Record<number, TexturePreview>;
  /** Merges into the known previews, or replaces them all with `replace`. */
  setTexturePreviews: (previews: Record<number, TexturePreview>, replace?: boolean) => void;
}

export const textureStateSlice = (set: ZustSet<TextureState>) => ({
  setSelectedTexture: (texture: TextureDataState | null) => set((state) => ({ ...state, selectedTexture: texture })),
  setTextures: (textures: TextureDataState[]) => set((state) => ({ ...state, textures })),
  setTexturePreviews: (previews: Record<number, TexturePreview>, replace = false) =>
    set((state) => ({ texturePreviews: replace ? previews : { ...state.texturePreviews, ...previews } })),
});

export const textureStateSelectors: RemoveSetters<TextureState> = {
  selectedTexture: null,
  textures: [],
  texturePreviews: {},
};
