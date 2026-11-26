import React, { memo, useEffect, useRef, useState } from 'react';
import transparentLight from '../../../assets/transparent-light.svg';
import transparent from '../../../assets/transparent.svg';
import { useDevtoolStore } from '../../../App';
import { useTheme } from '../../../components/theme-provider';
import { cn, formatNumber } from '../../../lib/utils';
import type { TextureDataState } from '../assets';

/** Uids of the cards on screen (plus a margin); only these get thumbnails loaded or refreshed. */
export const visibleTextureUids = new Set<number>();

const cardUids = new WeakMap<Element, number>();
let visibilityObserver: IntersectionObserver | null = null;

function observeCard(element: Element, uid: number) {
  visibilityObserver ??= new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        const id = cardUids.get(entry.target);
        if (id === undefined) continue;
        if (entry.isIntersecting) visibleTextureUids.add(id);
        else visibleTextureUids.delete(id);
      }
    },
    { rootMargin: '300px' },
  );
  cardUids.set(element, uid);
  visibilityObserver.observe(element);

  return () => {
    visibilityObserver?.unobserve(element);
    visibleTextureUids.delete(uid);
  };
}

/** File sizes fetched from the network, shared by every card so a URL is only ever fetched once. */
const fileSizeCache = new Map<string, Promise<number | null>>();

function fetchFileSize(url: string) {
  let size = fileSizeCache.get(url);
  if (!size) {
    size = fetch(url)
      .then((response) => (response.ok ? response.blob() : null))
      .then((blob) => (blob ? blob.size : null))
      .catch(() => null);
    fileSizeCache.set(url, size);
  }

  return size;
}

/** The page's resource timing is used when it knows the size; otherwise fall back to fetching absolute URLs. */
export function useFileSize(name: string, fileSize: number | null) {
  const [fetched, setFetched] = useState<number | null>(null);

  useEffect(() => {
    if (fileSize !== null || !/^https?:\/\//.test(name)) {
      setFetched(null);
      return;
    }
    let live = true;
    fetchFileSize(name).then((size) => live && setFetched(size));
    return () => {
      live = false;
    };
  }, [name, fileSize]);

  return fileSize ?? fetched;
}

export function textureTitle(displayName: string, name: string) {
  // a name made up from what uses the texture (`Text "LOOT"`) is shown as is
  if (displayName && displayName !== name) return displayName;
  // a label is usually a URL, which reads better as its file name
  return name.split('?')[0].split('/').pop() || name || 'Unnamed';
}

interface TextureViewerProps
  extends Pick<TextureDataState, 'pixelWidth' | 'pixelHeight' | 'name' | 'isLoaded' | 'gpuSize'>,
    Partial<Pick<TextureDataState, 'uid' | 'displayName' | 'kind' | 'fileSize'>> {
  /** An image to show directly (the rendering capture); without it the card shows the stored thumbnail for `uid`. */
  blob?: string | null;
  onSelect?: (uid: number) => void;
  selected?: boolean;
}

export const TextureViewer: React.FC<TextureViewerProps> = memo(
  ({
    uid = -1,
    blob,
    pixelWidth,
    pixelHeight,
    name,
    displayName = '',
    kind = 'image',
    isLoaded,
    onSelect,
    selected,
    gpuSize,
    fileSize = null,
  }) => {
    const { theme } = useTheme();
    const stored = useDevtoolStore((state) => state.texturePreviews[uid]);
    const preview = blob !== undefined ? { version: 0, url: blob || null } : stored;
    const size = useFileSize(name, fileSize);
    const cardRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
      if (uid < 0 || blob !== undefined || !cardRef.current) return;
      return observeCard(cardRef.current, uid);
    }, [uid, blob]);

    const title = textureTitle(displayName, name);
    const tiny = pixelWidth <= 32 && pixelHeight <= 32;
    const bg = selected ? 'bg-secondary' : isLoaded ? 'bg-primary' : 'bg-border';
    const border = selected ? 'border-secondary' : 'border-border';

    let placeholder: string | null = null;
    if (!preview?.url) {
      placeholder = !preview || preview.pending ? 'Loading…' : preview.error ? 'No preview' : 'Empty';
    }

    return (
      <div
        ref={cardRef}
        className={cn(
          border,
          `max-h-42 h-42 group-hover:bg-secondary hover:border-secondary flex w-40 cursor-pointer flex-col items-center justify-between rounded-sm border`,
        )}
        style={{ backgroundImage: `url(${theme === 'dark' ? transparent : transparentLight})` }}
        onClick={() => onSelect?.(uid)}
        title={displayName || name || undefined}
      >
        <div className="group flex w-full flex-col">
          <div className="flex h-32 w-40 items-center justify-center overflow-hidden p-1">
            {preview?.url ? (
              <img
                src={preview.url}
                alt={title}
                decoding="async"
                // tiny textures (WHITE, 16px glyph pages) are blown up crisp instead of shown as a dot
                className={tiny ? 'h-full w-full object-contain' : 'max-h-full max-w-full'}
                style={tiny ? { imageRendering: 'pixelated' } : undefined}
              />
            ) : (
              <span className="text-xs text-white/60">{placeholder}</span>
            )}
          </div>
          <div className={cn(bg, `group-hover:bg-secondary rounded-b-sm`)}>
            <div className={`w-full truncate px-1 py-0.5 pb-2 text-center text-xs text-white`}>{title}</div>
            <div className={`h-auto w-full truncate px-1 py-0.5 text-left text-xs text-white`}>
              Size: {formatNumber(pixelWidth, 1)} x {formatNumber(pixelHeight, 1)}
            </div>

            <div className="h-auto w-full truncate px-1 py-0.5 text-left text-xs text-white">
              {size ? `File: ${formatNumber(size / 1024, 3)} KB` : kind === 'image' ? 'File: N/A' : `Type: ${kind}`}
            </div>

            <div className={`h-auto w-full truncate px-1 py-0.5 text-left text-xs text-white`}>
              GPU: {formatNumber(gpuSize / (1024 * 1024), 3)} MB
            </div>
          </div>
        </div>
      </div>
    );
  },
);
