import { useEffect, useRef } from 'react';
import { useDevtoolStore } from '../../App';
import { CollapsibleSplit } from '../../components/collapsible/collapsible-split';
import { useInterval } from '../../lib/interval';
import { isDifferent } from '../../lib/utils';
import type { DevtoolState } from '../../types';
import { SceneTree } from './graph/SceneTree';
import { SceneStats } from './SceneStats';
import { SceneProperties } from './graph/SceneProperties';

type SceneGraphResponse = { revision: number; json: string | null } | null;
type ScenePollResponse = { selectedNode: string | null; activeProps: DevtoolState['activeProps'] | null } | null;

// The polls read the store with getState() instead of subscribing, so a new value from one poll
// doesn't re-render the whole panel (and the tree under it).
export const ScenePanel = () => {
  const bridge = useDevtoolStore.use.bridge()!;
  const overlayHighlightEnabled = useDevtoolStore.use.overlayHighlightEnabled();
  const overlayPickerEnabled = useDevtoolStore.use.overlayPickerEnabled();
  const graphRevision = useRef<number | null>(null);

  useInterval(async () => {
    const res = await bridge<Record<string, number>>(`window.__PIXI_DEVTOOLS_WRAPPER__?.scene.getStats()`);
    const { stats, setStats } = useDevtoolStore.getState();

    if (isDifferent(res, stats)) {
      setStats(res);
    }
  }, 1000);

  useInterval(async () => {
    const res = await bridge<SceneGraphResponse>(
      `window.__PIXI_DEVTOOLS_WRAPPER__?.scene.tree.getSceneGraphJson(${JSON.stringify(graphRevision.current)})`,
    );

    if (!res || res.json === null) return;
    graphRevision.current = res.revision;

    const { sceneGraph, selectedNode, sceneTreeData } = JSON.parse(res.json) as {
      sceneGraph: DevtoolState['sceneGraph'];
      selectedNode: DevtoolState['selectedNode'];
      sceneTreeData: DevtoolState['sceneTreeData'];
    };
    const state = useDevtoolStore.getState();

    if (sceneGraph !== null) {
      state.setSceneGraph(sceneGraph);
    }

    if (selectedNode !== state.selectedNode) {
      state.setSelectedNode(selectedNode);
    }

    if (isDifferent(sceneTreeData, state.sceneTreeData)) {
      state.setSceneTreeData(sceneTreeData);
    }
  }, 1000);

  // One round trip for the selection, the overlay switches and the selected node's properties.
  useInterval(async () => {
    const { overlayHighlightEnabled: highlight, overlayPickerEnabled: picker } = useDevtoolStore.getState();
    const res = await bridge<ScenePollResponse>(
      `window.__PIXI_DEVTOOLS_WRAPPER__?.scene.poll(${highlight}, ${picker})`,
    );
    if (!res) return;

    const state = useDevtoolStore.getState();
    if (res.selectedNode !== state.selectedNode) {
      state.setSelectedNode(res.selectedNode);
    }
    if (res.activeProps && isDifferent(res.activeProps, state.activeProps)) {
      state.setActiveProps(res.activeProps);
    }
  }, 100);

  // apply the overlay switches right away rather than on the next poll
  useEffect(() => {
    bridge(`window.__PIXI_DEVTOOLS_WRAPPER__?.scene.overlay.enableHighlight(${overlayHighlightEnabled})`);
    bridge(`window.__PIXI_DEVTOOLS_WRAPPER__?.scene.overlay.enablePicker(${overlayPickerEnabled})`);
  }, [bridge, overlayHighlightEnabled, overlayPickerEnabled]);

  useEffect(() => {
    return () => {
      bridge(`window.__PIXI_DEVTOOLS_WRAPPER__?.scene.overlay.enableHighlight(false)`);
      bridge(`window.__PIXI_DEVTOOLS_WRAPPER__?.scene.overlay.enablePicker(false)`);
    };
  }, [bridge]);

  return (
    <div className="flex flex-grow flex-col overflow-hidden">
      <SceneStats />
      <CollapsibleSplit left={<SceneTree />} right={<SceneProperties />} rightOptions={{ minSize: 30 }} title="Scene" />
    </div>
  );
};
