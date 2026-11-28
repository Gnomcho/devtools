import { useEffect } from 'react';
import { Prism as SyntaxHighlighter } from 'react-syntax-highlighter';
import { dracula } from 'react-syntax-highlighter/dist/esm/styles/prism';

import { create } from 'zustand';
import { Navbar } from './components/navbar/navbar';
import { ThemeProvider } from './components/theme-provider';
import { CopyToClipboardButton } from './components/ui/clipboard';
import './globals.css';
import type { BridgeFn, NonNullableFields } from './lib/utils';
import { createSelectors, isDifferent } from './lib/utils';
import { textureStateSelectors, textureStateSlice } from './pages/assets/assets';
import { AssetsPanel } from './pages/assets/AssetsPanel';
import { renderingStateSelectors, renderingStateSlice } from './pages/rendering/rendering';
import { RenderingPanel } from './pages/rendering/RenderingPanel';
import { ScenePanel } from './pages/scene/ScenePanel';
import { sceneStateSelectors, sceneStateSlice } from './pages/scene/scene';
import type { DevtoolMessage, DevtoolState, DevtoolStateSelectors } from './types';

const tabComponents = {
  Scene: <ScenePanel />,
  Assets: <AssetsPanel />,
  Rendering: <RenderingPanel />,
} as const;

const initialState: DevtoolStateSelectors = {
  active: false,
  version: null,
  sceneGraph: {
    id: 'root',
    name: 'root',
    children: [],
    metadata: {
      type: 'Container',
    },
  },
  sceneTreeData: {
    buttons: [],
  },
  ...sceneStateSelectors,
  ...textureStateSelectors,
  ...renderingStateSelectors,
};

export const useDevtoolStore = createSelectors(
  create<DevtoolState>((set) => ({
    ...initialState,
    setActive: (active: boolean) => set({ active }),
    chromeProxy: null,
    setChromeProxy: (chromeProxy: DevtoolState['chromeProxy']) => set({ chromeProxy }),
    setVersion: (version: DevtoolState['version']) => set({ version }),
    setSceneGraph: (sceneGraph: DevtoolState['sceneGraph']) => set({ sceneGraph }),
    bridge: null,
    setBridge: (bridge: DevtoolState['bridge']) => set({ bridge }),
    setSceneTreeData: (data: DevtoolState['sceneTreeData']) => set({ sceneTreeData: data }),

    ...sceneStateSlice(set),
    ...textureStateSlice(set),
    ...renderingStateSlice(set),

    reset: () => {
      set(initialState);
    },
  })),
);

interface AppProps {
  bridge: BridgeFn;
  chromeProxy: typeof chrome;
}
const App: React.FC<AppProps> = ({ bridge, chromeProxy }) => {
  const setActive = useDevtoolStore.use.setActive();
  const setChromeProxy = useDevtoolStore.use.setChromeProxy();
  const setVersion = useDevtoolStore.use.setVersion();
  const setStats = useDevtoolStore.use.setStats();
  const setBridge = useDevtoolStore.use.setBridge();
  const active = useDevtoolStore.use.active();
  const setOverlayPickerEnabled = useDevtoolStore.use.setOverlayPickerEnabled();
  const reset = useDevtoolStore.use.reset();
  const setOverlayHighlightEnabled = useDevtoolStore.use.setOverlayHighlightEnabled();

  useEffect(() => {
    setBridge(bridge);
    setChromeProxy(chromeProxy);

    bridge('window.__PIXI_DEVTOOLS_WRAPPER__.inject()');
    bridge(`window.__PIXI_DEVTOOLS_WRAPPER__?.scene.overlay.enableHighlight(true)`);

    const onMessage = (message: { method: string; data: string }) => {
      switch (message.method as DevtoolMessage) {
        case 'devtool:panelShown':
          {
            // TODO: consider re-enabling the overlay picker when the panel is shown
          }
          break;
        case 'devtool:panelHidden':
          {
            // disable the overlay picker when the panel is hidden
            // set previous highlight state
            bridge(`window.__PIXI_DEVTOOLS_WRAPPER__?.scene.overlay.enablePicker(false)`);
            bridge(`window.__PIXI_DEVTOOLS_WRAPPER__?.scene.overlay.enableHighlight(false)`);
          }
          break;
        case 'devtool:pageReload':
          {
            reset();
            bridge('window.__PIXI_DEVTOOLS_WRAPPER__.inject()');
          }
          break;
        case 'pixi-active':
          {
            setActive(true);
            console.log('PixiJS detected');
          }
          break;
        case 'pixi-pulse': {
          bridge('window.__PIXI_DEVTOOLS_WRAPPER__.inject()');
          console.log('Pulsing');
          break;
        }
        case 'pixi-inactive':
          {
            setActive(false);
            console.log('PixiJS not detected');
          }
          break;
        case 'pixi-state-update':
          {
            setActive(true);

            const data = JSON.parse(message.data) as NonNullableFields<DevtoolState>;
            const currentState = useDevtoolStore.getState();

            isDifferent(currentState.version, data.version) && setVersion(data.version);
            // the page's state message carries no stats; treating that as "no stats" made the store
            // flip between undefined and the polled stats ten times a second
            data.stats !== undefined && isDifferent(currentState.stats, data.stats) && setStats(data.stats);
          }
          break;
        case 'pixi-overlay-state-update': {
          const data = JSON.parse(message.data) as NonNullableFields<DevtoolState>;
          const currentState = useDevtoolStore.getState();

          isDifferent(currentState.overlayPickerEnabled, data.overlayPickerEnabled) &&
            setOverlayPickerEnabled(data.overlayPickerEnabled);
        }
      }
    };

    // The page's notices (reloaded, new Pixi app) reach the panel through the extension's service
    // worker, and Chrome stops that worker after half a minute without messages, say while the page
    // isn't drawing. Its connections die with it, so the panel connects again...
    let disposed = false;
    let retry: number | undefined;
    let port: chrome.runtime.Port | undefined;
    const connect = () => {
      try {
        port = chromeProxy.runtime.connect({ name: 'devtools-connection' });
      } catch (_) {
        // the extension was reloaded or removed: this panel is orphaned until DevTools is reopened
        return;
      }
      port.postMessage({ name: 'init', tabId: chromeProxy.devtools.inspectedWindow.tabId });
      port.onMessage.addListener(onMessage);
      port.onDisconnect?.addListener(() => {
        if (!disposed) retry = window.setTimeout(connect, 1000);
      });
    };
    connect();

    // ...and doesn't wait for the notices: it hooks the page itself once a second, which picks up a
    // reload or a new app even while the connection is down. inject() does nothing once hooked.
    const heartbeat = window.setInterval(async () => {
      const attached = await bridge<boolean | undefined>('window.__PIXI_DEVTOOLS_WRAPPER__?.inject() ?? false').catch(
        () => undefined,
      );
      if (typeof attached === 'boolean' && attached !== useDevtoolStore.getState().active) setActive(attached);
    }, 1000);

    // a new page: forget the old one's state
    const onNavigated = () => reset();
    chromeProxy.devtools.network?.onNavigated.addListener(onNavigated);

    return () => {
      disposed = true;
      window.clearTimeout(retry);
      window.clearInterval(heartbeat);
      chromeProxy.devtools.network?.onNavigated.removeListener(onNavigated);
      port?.disconnect?.();
    };
  }, [
    bridge,
    chromeProxy,
    setChromeProxy,
    setActive,
    setBridge,
    setStats,
    setVersion,
    setOverlayPickerEnabled,
    reset,
    setOverlayHighlightEnabled,
  ]);

  const windowString = `window.__PIXI_DEVTOOLS__ = {
  app: app,
  // If you are not using a pixi app, you can pass the renderer and stage directly
  // renderer: myRenderer,
  // stage: myStage,
};`;

  const npmInstallString = `npm install @pixi/devtools`;
  const npmString = `import { initDevtools } from '@pixi/devtools';

initDevtools({
  app,
  // If you are not using a pixi app, you can pass the renderer and stage directly
  // renderer: myRenderer,
  // stage: myStage,
});`;

  return (
    <ThemeProvider defaultTheme="dark" storageKey="pixi-ui-theme">
      <div className="app size-screen bg-background h-screen">
        <div className="app relative flex size-full flex-col text-sm outline-none">
          {active ? (
            <Navbar defaultTab="Scene" tabs={tabComponents} />
          ) : (
            <div className="p-4 dark:text-white">
              <h1 className="pb-4 text-2xl">PixiJS not detected</h1>
              <p>
                This page doesn’t appear to be using PixiJS. If this seems wrong, follow the project setup guide below
              </p>
              <br />
              <div
                style={{
                  borderLeft: '6px solid #38bdf8', // Blue left border
                }}
                className="shadow-[0 2px 4px rgba(0, 0, 0.1)] m-4 mt-0 rounded-md border-l-4 border-[#38bdf8] bg-[#193c47] p-4 shadow-md"
              >
                <h2 className="mb-2 text-lg font-bold">PixiJS Support</h2>
                <div>This extension is designed to work with PixiJS v7/v8 applications.</div>
                <br />
                <p>
                  If using PixiJS v8.2.0 or later simply try refreshing the page. Global hooks were exposed that allow
                  the devtool to work without any additional setup.
                </p>
              </div>
              <br />
              <p>There are two ways to set up the devtool:</p>
              <div className="p-4">
                <p>1. Using the window.__PIXI_DEVTOOLS__ global variable</p>
                <div className="relative p-4">
                  <SyntaxHighlighter language="javascript" style={dracula}>
                    {windowString}
                  </SyntaxHighlighter>
                  <CopyToClipboardButton data={windowString} />
                </div>
              </div>
              <div className="p-4 pt-0">
                <p>
                  2. Using the <code>@pixi/devtools</code> package, which will handle the pixi import for you
                </p>
                <div className="relative p-4 pb-0">
                  <SyntaxHighlighter language="" style={dracula}>
                    {npmInstallString}
                  </SyntaxHighlighter>
                  <CopyToClipboardButton data={npmInstallString} />
                </div>
                <div className="relative p-4 pt-0">
                  <SyntaxHighlighter language="javascript" style={dracula}>
                    {npmString}
                  </SyntaxHighlighter>
                  <CopyToClipboardButton data={npmString} />
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </ThemeProvider>
  );
};

export default App;
