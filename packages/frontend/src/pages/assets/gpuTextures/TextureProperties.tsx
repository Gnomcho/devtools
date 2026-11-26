import { useEffect, useState } from 'react';
import { PropertyEntry } from '../../../components/properties/propertyEntry';
import { useDevtoolStore } from '../../../App';
import type { PropertyPanelData } from '../../../components/properties/propertyTypes';
import { propertyMap } from '../../../components/properties/propertyTypes';
import { formatCamelCase } from '../../../lib/utils';
import type { TexturePreview } from '../assets';
import { textureTitle } from './TextureViewer';

/** The selected texture is shown up to this many pixels on its longest side. */
const DETAIL_SIZE = 1024;

const HIDDEN_KEYS = new Set(['isLoaded', 'blob', 'displayName', 'version']);

interface PanelProps {
  children: React.ReactNode;
}
const Panel: React.FC<PanelProps> = ({ children }) => {
  return (
    <>
      <div className="relative left-0 top-0 w-full overflow-hidden">
        <div className="flex h-full flex-col">
          <div className="border-border flex h-8 max-h-8 items-center border-b"></div>
          <div className="flex-1 overflow-auto p-2">
            <div className="">{children}</div>
          </div>
        </div>
      </div>
    </>
  );
};

/** A bigger preview of one texture, read again whenever its pixels change. */
function useDetailPreview(uid: number | null, version: number | null) {
  const bridge = useDevtoolStore.use.bridge();
  const [preview, setPreview] = useState<TexturePreview | null>(null);

  useEffect(() => {
    if (uid === null || !bridge) {
      setPreview(null);
      return;
    }

    let live = true;
    let attempts = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      attempts++;
      const res = await bridge<Record<number, TexturePreview> | null>(
        `window.__PIXI_DEVTOOLS_WRAPPER__.textures.getPreviews([${uid}], ${DETAIL_SIZE})`,
      ).catch(() => null);
      if (!live) return;
      const next = res?.[uid];
      if (next?.url || !next?.pending) setPreview(next ?? null);
      // WebGPU reads come back on a later call; ask again until the picture is in
      if ((!next || next.pending) && attempts < 40) timer = setTimeout(load, 150);
    };
    load();

    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [bridge, uid, version]);

  return preview;
}

export const TextureProperties = () => {
  const selectedTexture = useDevtoolStore.use.selectedTexture();
  const thumbnail = useDevtoolStore((state) =>
    selectedTexture ? state.texturePreviews[selectedTexture.uid] : undefined,
  );
  const detail = useDetailPreview(selectedTexture?.uid ?? null, selectedTexture?.version ?? null);

  if (!selectedTexture) {
    return (
      <Panel>
        <p className="text-center">Select a texture to view its properties</p>
      </Panel>
    );
  }
  const TextComponent = propertyMap.text;
  const textOptions = { options: { disabled: true } };
  const name = textureTitle(selectedTexture.displayName, selectedTexture.name);
  // the thumbnail stands in until the bigger read lands
  const src = detail?.url ?? thumbnail?.url ?? null;
  const keys = Object.keys(selectedTexture).filter((key) => !HIDDEN_KEYS.has(key));

  return (
    <Panel>
      <div className="flex h-full w-full flex-col items-center justify-center p-1">
        <div className="flex h-64 w-64 items-center justify-center overflow-hidden">
          {src ? (
            <img src={src} alt={name} className="max-h-full max-w-full" />
          ) : (
            <span className="text-xs opacity-60">{detail?.error ?? 'Loading…'}</span>
          )}
        </div>
        {keys.map((key, i) => {
          let value = selectedTexture[key as keyof typeof selectedTexture];

          if (key === 'name') {
            value = name;
          } else if (key === 'gpuSize') {
            value = ((value as number) / (1024 * 1024)).toFixed(3) + ' MB';
          } else if (key === 'fileSize') {
            value = value === null ? 'N/A' : ((value as number) / 1024).toFixed(2) + ' KB';
          }
          return (
            <PropertyEntry
              className="w-full"
              key={key}
              title={formatCamelCase(key)}
              input={
                <TextComponent prop={key} entry={{ ...textOptions } as PropertyPanelData['entry']} value={value} />
              }
              isLast={i === keys.length - 1}
            />
          );
        })}
      </div>
    </Panel>
  );
};
