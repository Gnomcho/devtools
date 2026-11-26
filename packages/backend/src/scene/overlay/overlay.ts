import type { Container } from 'pixi.js';
import type { PixiDevtools } from '../../pixi';
import { loop } from '../../utils/loop';
import type { OverlayExtension } from '@pixi/devtools';
import { getExtensionProp } from '../../extensions/getExtension';
import { extensions } from '../../extensions/Extensions';
import { PixiHandler } from '../../handler';
import { DevtoolMessage } from '@devtool/frontend/types';

export class Overlay extends PixiHandler {
  static extensions: OverlayExtension[] = [];
  private _canvas!: HTMLCanvasElement;
  private _overlay!: HTMLDivElement;
  private _selectedHighlight!: HTMLDivElement;
  private _hoverHighlight!: HTMLDivElement;
  private _pickerEnabled = false;
  private _highlightEnabled = false;
  private _hoveredNode: Container | null = null;

  // cache the extension for bounds as this happens on every frame
  private _boundsExt!: Required<OverlayExtension>;

  private _selectedStylesExt!: Required<OverlayExtension>;
  private _hoverStylesExt!: Required<OverlayExtension>;

  private _keydown = false;

  // last values written to the DOM, so a frame that changes nothing writes nothing
  private _overlayKey = '';
  private _overlayShown = true;
  private _highlightKeys: Record<'_selectedHighlight' | '_hoverHighlight', string> = {
    _selectedHighlight: '',
    _hoverHighlight: '',
  };

  constructor(devtool: typeof PixiDevtools) {
    super(devtool);
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.altKey) {
        window.postMessage({ method: DevtoolMessage.overlayStateUpdate, data: { overlayPickerEnabled: true } }, '*');
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (!e.altKey) {
        window.postMessage({ method: DevtoolMessage.overlayStateUpdate, data: { overlayPickerEnabled: false } }, '*');
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    window.addEventListener('keyup', handleKeyUp);
  }

  public override init() {
    this._boundsExt = getExtensionProp(Overlay.extensions, 'getGlobalBounds');

    const newCanvas = this._devtool.canvas!;

    this._highlightEnabled = false;
    this._pickerEnabled = false;

    if (newCanvas === this._canvas) {
      return;
    }

    this._canvas = newCanvas;
    this._buildOverlay();
    this._selectedStylesExt = getExtensionProp(Overlay.extensions, 'getSelectedStyle');
    this._hoverStylesExt = getExtensionProp(Overlay.extensions, 'getHoverStyle');
    this._buildHighlight('_selectedHighlight', {});
    this._buildHighlight('_hoverHighlight', {});
  }

  public override update() {
    if (!this._overlay) return;

    // This runs every frame, so do nothing at all unless there is a box to draw or a pick to catch.
    const selectedNode = this._devtool.scene.tree.selectedNode;
    const needed = this._pickerEnabled || (this._highlightEnabled && !!(selectedNode || this._hoveredNode));

    if (!needed) {
      this._showOverlay(false);
      return;
    }

    this._showOverlay(true);
    this._updateOverlay();
    this.enableHighlight(this._highlightEnabled);
  }

  private _showOverlay(show: boolean) {
    if (this._overlayShown === show) return;
    this._overlayShown = show;
    this._overlay.style.display = show ? '' : 'none';
    if (!show) {
      this._overlayKey = '';
      this._highlightKeys._selectedHighlight = '';
      this._highlightKeys._hoverHighlight = '';
    }
  }

  public enablePicker(value: boolean) {
    this._pickerEnabled = this._keydown ? true : value;

    if (this._pickerEnabled) {
      this.activatePick();
    } else {
      this.disablePick();
    }
  }

  public activatePick() {
    if (!this._overlay) return;
    this._overlay.style.pointerEvents = 'auto';
  }

  public disablePick() {
    if (!this._overlay) return;
    this._overlay.style.pointerEvents = 'none';
  }

  public enableHighlight(value: boolean) {
    this._highlightEnabled = value;

    const selectedNode = this._devtool.scene.tree.selectedNode;

    if (!selectedNode || !this._highlightEnabled) {
      this.disableHighlight('_selectedHighlight');
    } else {
      this.activateHighlight('_selectedHighlight', selectedNode);
      this._updateHighlight(
        '_selectedHighlight',
        this._selectedStylesExt.getSelectedStyle(this._devtool.scene.tree.selectedNode),
      );
    }

    if (!this._hoveredNode || !this._highlightEnabled || this._hoveredNode === selectedNode) {
      this.disableHighlight('_hoverHighlight');
    } else {
      this.activateHighlight('_hoverHighlight', this._hoveredNode!);
      this._updateHighlight('_hoverHighlight', this._hoverStylesExt.getHoverStyle(this._hoveredNode));
    }
  }

  private activateHighlight(type: '_selectedHighlight' | '_hoverHighlight', node: Container) {
    const bounds = this._boundsExt.getGlobalBounds(node);
    const key = `${bounds.x},${bounds.y},${bounds.width},${bounds.height}`;
    if (this._highlightKeys[type] === key) return;
    this._highlightKeys[type] = key;
    Object.assign(this[type].style, {
      transform: `translate(${bounds.x}px, ${bounds.y}px)`,
      width: `${bounds.width}px`,
      height: `${bounds.height}px`,
    });
  }

  private disableHighlight(type: '_selectedHighlight' | '_hoverHighlight') {
    if (!this[type] || this._highlightKeys[type] === 'off') {
      return;
    }
    this._highlightKeys[type] = 'off';
    this[type].style.transform = 'scale(0)';
  }

  public highlight(id: string) {
    const node = this._devtool.scene.tree['_idMap'].get(id);

    if (node === this._devtool.scene.tree.selectedNode) {
      this._hoveredNode = null;
      this.disableHighlight('_hoverHighlight');
      return;
    }

    this._hoveredNode = node || null;
    if (!node) {
      this.disableHighlight('_hoverHighlight');
      return;
    }

    if (this._highlightEnabled) this.activateHighlight('_hoverHighlight', node);
  }

  private _buildOverlay() {
    this._overlay = document.createElement('div');
    this._overlayShown = true;
    this._overlayKey = '';
    Object.assign(this._overlay.style, {
      // fixed, so the canvas's client rect can be used as is without measuring the overlay too
      position: 'fixed',
      top: '0',
      left: '0',
      width: '0',
      height: '0',
      pointerEvents: 'none',
      transformOrigin: 'top left',
    });

    // find the top most element
    let parent: HTMLElement | null = this._canvas;
    while (parent) {
      parent = parent?.parentElement;
      if (parent?.tagName === 'BODY') {
        parent.appendChild(this._overlay);
        break;
      }
    }

    this._overlay.addEventListener('click', (e: MouseEvent) => {
      this._hitTest(e);
    });
  }

  private _buildHighlight(type: '_selectedHighlight' | '_hoverHighlight', styles: Partial<CSSStyleDeclaration>) {
    const box = document.createElement('div');
    Object.assign(box.style, {
      position: 'absolute',
      top: '0',
      left: '0',
      width: '0',
      height: '0',
      pointerEvents: 'none',
      transformOrigin: 'top left',
      ...styles,
    });
    this._overlay.appendChild(box);
    this[type] = box;
  }

  private _updateHighlight(type: '_selectedHighlight' | '_hoverHighlight', styles: Partial<CSSStyleDeclaration>) {
    const style = this[type].style as unknown as Record<string, string>;
    for (const name in styles) {
      const value = (styles as Record<string, string>)[name];
      if (style[name] !== value) style[name] = value;
    }
  }

  private _updateOverlay() {
    const canvas = this._devtool.canvas!;
    const renderer = this._devtool.renderer!;
    const version = this._devtool.majorVersion;

    const res = version === '8' ? 1 : renderer.resolution;
    const width = renderer.width / res;
    const height = renderer.height / res;

    // One layout read and no writes in between: the old reset-transform-then-measure forced two
    // synchronous layouts on the inspected page every single frame.
    const cBounds = canvas.getBoundingClientRect();
    const key = `${cBounds.x},${cBounds.y},${cBounds.width},${cBounds.height},${width},${height}`;
    if (key === this._overlayKey) return;
    this._overlayKey = key;

    Object.assign(this._overlay!.style, {
      width: `${width}px`,
      height: `${height}px`,
      transform: `translate(${cBounds.x}px, ${cBounds.y}px) scale(${cBounds.width / width}, ${cBounds.height / height})`,
    });
  }

  private _hitTest(e: MouseEvent) {
    if (!this._pickerEnabled) return;
    const render = this._devtool.renderer!;

    // loop through the entire scene graph and set interactive to true
    // then hit test
    // then set it back to original value
    const originalInteractiveValues = new Map();
    loop({
      container: this._devtool.stage,
      loop: (node) => {
        // check if the node has an eventMode property, in earlier v7 versions it didn't exist
        originalInteractiveValues.set(node, node.eventMode === undefined ? node.interactive : node.eventMode);
        node.interactive = node.__devtoolLocked ? false : true;
      },
    });

    const point = { x: 0, y: 0 };
    render.events.mapPositionToPoint(point, e.clientX, e.clientY);
    const hit = render.events.rootBoundary.hitTest(point.x, point.y);

    // Set interactive back to its original value
    loop({
      container: this._devtool.stage,
      loop: (node) => {
        if (node.eventMode === undefined) {
          node.interactive = originalInteractiveValues.get(node);
        } else {
          node.eventMode = originalInteractiveValues.get(node);
        }
      },
    });

    if (hit) {
      this._devtool.scene.tree.setSelectedFromNode(hit);
      this.enablePicker(false);
    }
  }
}

extensions.handleByList('overlay', Overlay.extensions);
