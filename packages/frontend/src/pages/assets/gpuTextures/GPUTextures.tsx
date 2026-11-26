import Fuse from 'fuse.js';
import type { Dispatch, SetStateAction } from 'react';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { useDevtoolStore } from '../../../App';
import { RadioGroup, RadioGroupItem } from '../../../components/ui/radio-group';
import { Separator } from '../../../components/ui/separator';
import { useInterval } from '../../../lib/interval';
import type { TexturePreview, TexturesResponse } from '../assets';
import { TextureViewer, visibleTextureUids } from './TextureViewer';
import {
  FaFilter as FilterIcon,
  FaSort as SortIcon,
  FaSortUp as SortUp,
  FaSortDown as SortDown,
  FaArrowsRotate as RefreshIcon,
} from 'react-icons/fa6';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '../../../components/ui/dropdown-menu';

/** Thumbnail edge in pixels; cards are 160 CSS px wide, so this stays sharp on 2x screens. */
export const THUMBNAIL_SIZE = 256;
/** Thumbnails asked for per round trip; the page also stops early once its time budget is spent. */
const PREVIEW_BATCH = 24;
/** A texture whose pixels keep changing (video, render targets) gets a new thumbnail at most this often. */
const PREVIEW_MIN_REFRESH_MS = 3000;

interface PanelProps {
  children: React.ReactNode;
  onSearch?: (searchTerm: string) => void;
  searchTerm: string;
  onChannelChange: (channel: 'both' | 'loaded' | 'unloaded') => void;
  channel: 'both' | 'loaded' | 'unloaded';
  onSortName: () => void;
  onSortSize: () => void;
  onSortNew: () => void;
  onRefresh: () => void;
  nameSort: 'asc' | 'desc' | null;
  sizeSort: 'asc' | 'desc' | null;
  newSort: 'asc' | 'desc' | null;
}

const Sorter: React.FC<{ onSort: () => void; sort: 'asc' | 'desc' | null; title: string }> = (props) => {
  return (
    <div
      className="hover:border-primary flex h-full cursor-pointer items-center space-x-2 rounded-none px-2 hover:border-b-2"
      onClick={props.onSort}
    >
      {props.sort === 'asc' ? (
        <SortUp className="dark:fill-white" />
      ) : props.sort === 'desc' ? (
        <SortDown className="dark:fill-white" />
      ) : (
        <SortIcon className="dark:fill-white" />
      )}
      <p className="pointer-events-none text-sm">{props.title}</p>
    </div>
  );
};

const Panel: React.FC<PanelProps> = ({
  children,
  onSearch,
  searchTerm,
  onChannelChange,
  channel,
  onSortName,
  onSortSize,
  onSortNew,
  onRefresh,
  nameSort,
  sizeSort,
  newSort,
}) => {
  const handleSearch = (e: React.ChangeEvent<HTMLInputElement>) => {
    onSearch?.(e.target.value);
  };

  return (
    <div className="flex h-full w-full flex-col overflow-hidden">
      <div className="flex h-full flex-col">
        <div className="border-border flex h-8 max-h-8 items-center border-b">
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <div className="hover:border-primary flex h-full cursor-pointer items-center space-x-2 rounded-none px-2 hover:border-b-2">
                <FilterIcon className="dark:fill-white" />
                <p className="pointer-events-none text-sm">Filter</p>
              </div>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <div className="py-2 pl-2">
                <RadioGroup defaultValue="both" value={channel} onValueChange={onChannelChange}>
                  <div className="flex items-center space-x-2">
                    <RadioGroupItem value="both" id="all" />
                    <div>All</div>
                  </div>
                  <div className="flex items-center space-x-2">
                    <RadioGroupItem value="loaded" id="loaded" />
                    <div>GPU Loaded</div>
                  </div>
                  <div className="flex items-center space-x-2">
                    <RadioGroupItem value="unloaded" id="unloaded" />
                    <div>GPU Unloaded</div>
                  </div>
                </RadioGroup>
              </div>
            </DropdownMenuContent>
          </DropdownMenu>
          <Separator orientation="vertical" className="h-4" />
          <Sorter onSort={onSortNew} sort={newSort} title="Latest" />
          <Separator orientation="vertical" className="h-4" />
          <Sorter onSort={onSortName} sort={nameSort} title="Name" />
          <Separator orientation="vertical" className="h-4" />
          <Sorter onSort={onSortSize} sort={sizeSort} title="Size" />
          <Separator orientation="vertical" className="h-4" />
          <div
            className="hover:border-primary flex h-full cursor-pointer items-center space-x-2 rounded-none px-2 hover:border-b-2"
            onClick={onRefresh}
            title="Read every preview again, e.g. after render textures changed"
          >
            <RefreshIcon className="dark:fill-white" />
            <p className="pointer-events-none text-sm">Refresh</p>
          </div>
          <Separator orientation="vertical" className="h-4" />
          <div className="hover:border-b-primary inline-block h-8 w-auto min-w-0 flex-1 cursor-text align-middle hover:border-b-2">
            <input
              type="text"
              placeholder="Search"
              className="h-8 w-full border-none bg-transparent p-2 outline-none"
              value={searchTerm}
              onChange={handleSearch}
            />
          </div>
        </div>
        <div className="flex-1 overflow-auto p-2">
          <div className="">{children}</div>
        </div>
      </div>
    </div>
  );
};

export const GPUTextures: React.FC = () => {
  const bridge = useDevtoolStore.use.bridge()!;
  const textures = useDevtoolStore.use.textures();
  const setTextures = useDevtoolStore.use.setTextures();
  const setTexturePreviews = useDevtoolStore.use.setTexturePreviews();
  const selectedTexture = useDevtoolStore.use.selectedTexture();
  const setSelectedTexture = useDevtoolStore.use.setSelectedTexture();
  const [currentSearch, setCurrentSearch] = useState('');
  const [channel, setChannel] = useState<'both' | 'loaded' | 'unloaded'>('both');
  const [nameSort, setNameSort] = useState<'asc' | 'desc' | null>(null);
  const [sizeSort, setSizeSort] = useState<'asc' | 'desc' | null>(null);
  const [newSort, setNewSort] = useState<'asc' | 'desc' | null>('desc');

  const revision = useRef<number | null>(null);
  /** When each uid's thumbnail was last asked for, to rate-limit textures that change all the time. */
  const requestedAt = useRef<Map<number, number>>(new Map());

  const fuse = useMemo(
    () => new Fuse(textures, { keys: ['displayName', 'name'], includeScore: true, findAllMatches: true }),
    [textures],
  );

  const filteredTextures = useMemo(() => {
    const filtered = currentSearch === '' ? textures.slice() : fuse.search(currentSearch).map((item) => item.item);
    const filteredLoaded = filtered.filter((texture) => {
      if (channel === 'both') return true;
      return channel === 'loaded' ? texture.isLoaded : !texture.isLoaded;
    });

    if (nameSort) {
      filteredLoaded.sort((a, b) =>
        nameSort === 'asc'
          ? (a.displayName || a.name).localeCompare(b.displayName || b.name)
          : (b.displayName || b.name).localeCompare(a.displayName || a.name),
      );
    }

    if (sizeSort) {
      filteredLoaded.sort((a, b) => (sizeSort === 'asc' ? a.gpuSize - b.gpuSize : b.gpuSize - a.gpuSize));
    }

    if (newSort === 'asc') {
      filteredLoaded.reverse();
    }

    return filteredLoaded;
  }, [textures, fuse, currentSearch, channel, nameSort, sizeSort, newSort]);

  const onSearch = (searchTerm: string) => {
    setCurrentSearch(searchTerm);
  };

  const onChannelChange = (channel: 'both' | 'loaded' | 'unloaded') => {
    setChannel(channel);
  };

  const onSort = (value: 'asc' | 'desc' | null, setValue: Dispatch<SetStateAction<'asc' | 'desc' | null>>) => {
    // we need to set the others to null
    const list = [setNameSort, setSizeSort, setNewSort];
    return () => {
      if (value === 'desc') {
        setValue('asc');
      } else if (value === 'asc') {
        setValue(null);
      } else {
        setValue('desc');
      }

      list.forEach((set) => {
        if (set !== setValue) {
          set(null);
        }
      });
    };
  };

  const onRefresh = useCallback(() => {
    requestedAt.current.clear();
    setTexturePreviews({}, true);
    bridge(`window.__PIXI_DEVTOOLS_WRAPPER__.textures.refreshPreviews()`);
  }, [bridge, setTexturePreviews]);

  const selectedUid = selectedTexture?.uid ?? null;
  const onSelect = useCallback(
    (uid: number) => {
      const current = useDevtoolStore.getState().selectedTexture;
      if (current?.uid === uid) {
        setSelectedTexture(null);
      } else {
        setSelectedTexture(useDevtoolStore.getState().textures.find((texture) => texture.uid === uid) ?? null);
      }
    },
    [setSelectedTexture],
  );

  // The list itself: metadata only, and nothing at all while it is unchanged.
  useInterval(async () => {
    const res = await bridge<TexturesResponse | null>(
      `window.__PIXI_DEVTOOLS_WRAPPER__.textures.getState(${JSON.stringify(revision.current)})`,
    );
    if (!res) return;

    revision.current = res.revision;
    setTextures(res.textures);

    // keep the properties panel on the live copy of the selected texture
    const selected = useDevtoolStore.getState().selectedTexture;
    if (selected) {
      setSelectedTexture(res.textures.find((texture) => texture.uid === selected.uid) ?? selected);
    }
  }, 1000);

  // Thumbnails: a batch at a time, in the order they are shown, and only those that are missing or stale.
  const shown = useRef(filteredTextures);
  shown.current = filteredTextures;
  useInterval(async () => {
    const previews = useDevtoolStore.getState().texturePreviews;
    const now = performance.now();
    const wanted: number[] = [];

    for (const texture of shown.current) {
      if (!visibleTextureUids.has(texture.uid)) continue;
      const preview = previews[texture.uid];
      const fresh = preview && !preview.pending && (preview.version === texture.version || preview.version === -1);
      if (fresh) continue;

      const last = requestedAt.current.get(texture.uid);
      if (preview && !preview.pending && last !== undefined && now - last < PREVIEW_MIN_REFRESH_MS) continue;

      wanted.push(texture.uid);
      if (wanted.length >= PREVIEW_BATCH) break;
    }

    if (!wanted.length) return;

    const res = await bridge<Record<number, TexturePreview> | null>(
      `window.__PIXI_DEVTOOLS_WRAPPER__.textures.getPreviews(${JSON.stringify(wanted)}, ${THUMBNAIL_SIZE})`,
    );
    if (!res) return;

    const stamp = performance.now();
    const current = useDevtoolStore.getState().texturePreviews;
    const changed: Record<number, TexturePreview> = {};
    for (const key in res) {
      const uid = Number(key);
      const next = res[uid];
      const prev = current[uid];
      if (!next.pending) requestedAt.current.set(uid, stamp);
      // a pending read keeps showing the old picture until the new one lands
      if (next.pending && prev?.url) continue;
      if (prev && prev.url === next.url && prev.version === next.version && prev.pending === next.pending) continue;
      changed[uid] = next;
    }
    if (Object.keys(changed).length) setTexturePreviews(changed);
  }, 150);

  return (
    <Panel
      onSearch={onSearch}
      searchTerm={currentSearch}
      onChannelChange={onChannelChange}
      channel={channel}
      onSortName={onSort(nameSort, setNameSort)}
      nameSort={nameSort}
      onSortSize={onSort(sizeSort, setSizeSort)}
      sizeSort={sizeSort}
      onSortNew={onSort(newSort, setNewSort)}
      newSort={newSort}
      onRefresh={onRefresh}
    >
      <div className="flex h-full w-full flex-wrap content-start justify-start gap-1 overflow-auto p-2">
        {filteredTextures.map((texture) => (
          <TextureViewer
            key={texture.uid}
            uid={texture.uid}
            name={texture.name}
            displayName={texture.displayName}
            kind={texture.kind}
            pixelWidth={texture.pixelWidth}
            pixelHeight={texture.pixelHeight}
            isLoaded={texture.isLoaded}
            gpuSize={texture.gpuSize}
            fileSize={texture.fileSize}
            onSelect={onSelect}
            selected={selectedUid === texture.uid}
          />
        ))}
      </div>
    </Panel>
  );
};
