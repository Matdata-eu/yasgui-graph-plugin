import type { Yasr, RDFTriple } from './types';
import { extractPrefixes } from './prefixUtils';
import { getDefaultNetworkOptions, NODE_LABEL_FONT_SIZE } from './networkConfig';
import { parseConstructResults, parseBackgroundQueryResponse } from './parsers';
import { triplesToGraph, getLiteralPredicates, RDF_TYPE } from './transformers';
import type { GraphBuildOptions } from './transformers';
import { applyPrefix } from './prefixUtils';
import { getDefaultConfig, mergeConfig } from './config';
import type { GraphPluginConfig } from './config';
import { Network, DataSet } from 'vis-network/standalone';
import { getCurrentTheme, getThemeNodeColors, watchThemeChanges } from './themeUtils';
import { loadSettings, saveSettings } from './settings';
import type { GraphPluginSettings } from './settings';
import { withHighlightColor } from './colorUtils';
import { getHostDescribe, getHostToolbar, DESCRIBE_SOURCE } from './hostApi';
import { icon } from './icons';
import type { IconName } from './icons';
import type { GraphNode, NodeId, ThemeColors } from './types';
import '../styles/index.css';

/** Border width while a DESCRIBE query is in-flight for a node */
const LOADING_BORDER_WIDTH = 4;
/** Border color while a DESCRIBE query is in-flight for a node */
const LOADING_BORDER_COLOR = '#ffa500';
/** Border width after a node has been successfully expanded */
const EXPANDED_BORDER_WIDTH = 3;
/** Default (restored) border width when expansion fails or is aborted */
const DEFAULT_BORDER_WIDTH = 2;
/** Ignore a repeated Ctrl+click describe of the same IRI within this window (the clicks of a double-click) */
const DESCRIBE_DEDUPE_MS = 500;
/** Node labels are drawn at least this large on screen (px) when zoomed out, up to 3x their size */
const MIN_LABEL_SCREEN_PX = 10;
/** Edges are drawn at least this wide on screen (px) when zoomed out, up to 4x their width */
const MIN_EDGE_SCREEN_PX = 1.2;
/** Edge width in graph units (networkConfig) */
const EDGE_WIDTH = 1.5;
/** Most resources whose labels are fetched after an expansion, in one request */
const MAX_LABEL_LOOKUPS = 200;
/** Physics iterations run, hidden, after an expansion so the new nodes settle at once */
const EXPANSION_STABILIZE_ITERATIONS = 150;

/** True when the click carried Ctrl (Windows/Linux) or Cmd (macOS) */
function hasDescribeModifier(params: any): boolean {
  const e = params?.event?.srcEvent ?? params?.event;
  return !!(e && (e.ctrlKey || e.metaKey));
}

function isMacPlatform(): boolean {
  return typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || '');
}

/**
 * YASR plugin for visualizing SPARQL CONSTRUCT results as graphs
 */
class GraphPlugin {
  private yasr: Yasr;
  private network: any | null;
  private currentTheme: string;
  private themeObserver: MutationObserver | null;
  private resizeObserver: ResizeObserver | null;
  private nodesDataSet: any;
  private edgesDataSet: any;
  private triples: RDFTriple[] | null;
  private prefixMap: Map<string, string> | null;
  private settings: GraphPluginSettings;
  private settingsPanelOpen: boolean = false;
  private clickOutsideHandler: ((e: MouseEvent) => void) | null = null;
  private expansionAbortController: AbortController | null = null;
  private uriToNodeId: Map<string, NodeId> = new Map();
  /** Groups ("<subject>|<predicate>") the user expanded; kept on settings redraws, reset for new results */
  private expandedGroups: Set<string> = new Set();
  /** Set by redraws that show the same results (settings changes), so expanded groups are kept */
  private keepViewState: boolean = false;
  /** Integrator configuration, resolved on every draw */
  private config: GraphPluginConfig = getDefaultConfig();

  /**
   * Configuration for every graph view. Assign or mutate before yasr draws, for example
   * `GraphPlugin.defaults.predicateIcons['http://example.org/p'] = '→'`.
   */
  static defaults: GraphPluginConfig = getDefaultConfig();
  /** Elements this plugin put into the host toolbar slot (host API only) */
  private toolbarItems: HTMLElement[] = [];
  /** The button that opens the settings panel (floating or toolbar) */
  private settingsButton: HTMLButtonElement | null = null;
  /** Key of the toolbar control to focus again after a settings redraw */
  private pendingFocus: string | null = null;
  private lastDescribe: { iri: string; at: number } | null = null;
  /** Resources the user expanded with a DESCRIBE (marked with a ring); reset by every draw */
  private expandedUris: Set<string> = new Set();
  /** Node label font size currently set on the network (grows when zoomed out) */
  private labelFontSize: number = NODE_LABEL_FONT_SIZE;
  /** Edge width currently set on the network (grows when zoomed out) */
  private edgeWidth: number = EDGE_WIDTH;
  /** The first layout has been fitted into view; later stabilizations (expansions) keep the view */
  private initialFitDone: boolean = false;
  /** Screen reader announcements (role=status) */
  private statusEl: HTMLElement | null = null;

  constructor(yasr: Yasr) {
    this.yasr = yasr;
    this.network = null;
    this.currentTheme = getCurrentTheme();
    this.themeObserver = null;
    this.resizeObserver = null;
    this.nodesDataSet = null;
    this.edgesDataSet = null;
    this.triples = null;
    this.prefixMap = null;
    this.settings = loadSettings();
  }

  /**
   * Plugin priority (higher = shown first in tabs)
   */
  static get priority(): number {
    return 20;
  }

  /**
   * Plugin label for tab display
   */
  static get label(): string {
    return 'Graph';
  }

  /**
   * Help/documentation URL
   */
  static get helpReference(): string {
    return 'https://yasgui-doc.matdata.eu/docs/user-guide#graph-plugin';
  }

  /**
   * Check if plugin can handle the current results
   * @returns True if results are from CONSTRUCT or DESCRIBE query
   */
  canHandleResults(): boolean {
    if (!this.yasr || !this.yasr.results) return false;

    const results = this.yasr.results;
    
    // Check if results have RDF triple structure (subject/predicate/object)
    if (results.getBindings && typeof results.getBindings === 'function') {
      const bindings = results.getBindings();
      if (bindings && bindings.length > 0) {
        const firstBinding = bindings[0];
        // CONSTRUCT and DESCRIBE results have subject, predicate, object variables
        return (
          firstBinding.subject !== undefined &&
          firstBinding.predicate !== undefined &&
          firstBinding.object !== undefined
        );
      }
    }
    
    return false;
  }

  /**
   * Render the graph visualization
   */
  draw(): void {
    // Save settings panel state, and the panel control that has focus (restored after the redraw)
    const wasPanelOpen = this.settingsPanelOpen;
    const active = typeof document !== 'undefined' ? (document.activeElement as HTMLElement | null) : null;
    const panelFocus =
      wasPanelOpen && active?.closest?.('.yasgui-graph-settings-panel')
        ? active.dataset?.graphSetting ?? null
        : undefined;

    // New results collapse expanded groups again; settings redraws keep them
    if (!this.keepViewState) this.expandedGroups = new Set();
    this.keepViewState = false;
    this.config = this.resolveConfig();
    
    // Abort any ongoing expansion when redrawing
    if (this.expansionAbortController) {
      this.expansionAbortController.abort();
      this.expansionAbortController = null;
    }
    
    // Reset URI to node ID mapping on full redraw
    this.uriToNodeId = new Map();
    // Expanded resources are not kept: draw() starts again from the results
    this.expandedUris = new Set();
    this.labelFontSize = NODE_LABEL_FONT_SIZE;
    this.edgeWidth = EDGE_WIDTH;
    this.initialFitDone = false;
    this.statusEl = null;
    
    // Clear previous content
    this.yasr.resultsEl.innerHTML = '';
    this.clearToolbar();
    this.settingsButton = null;
    
    try {
      // Parse RDF triples from results
      this.triples = parseConstructResults(this.yasr.results);
      
      // Handle empty results
      if (!this.triples || this.triples.length === 0) {
        const emptyDiv = document.createElement('div');
        emptyDiv.className = 'yasgui-graph-plugin-empty-state';
        emptyDiv.textContent = 'No graph data to visualize';
        this.yasr.resultsEl.appendChild(emptyDiv);
        return;
      }
      // Add performance warning for large graphs
      if (this.triples.length > 1000) {
        console.warn('Large graph detected (>1000 triples). Rendering may be slow.');
      }
      
      // Extract prefixes
      this.prefixMap = extractPrefixes(this.yasr);
      
      // Get current theme colors
      this.currentTheme = getCurrentTheme();
      const themeColors = getThemeNodeColors(this.currentTheme);
      
      // Transform triples to graph data
      const { nodes, edges } = this.buildGraph(themeColors);
      
      // Create container
      const container = document.createElement('div');
      container.className = 'yasgui-graph-plugin-container';
      container.id = 'yasgui-graph-plugin-container';
      this.yasr.resultsEl.appendChild(container);
      
      // Create vis-network DataSets
      this.nodesDataSet = new DataSet(this.prepareNodes(nodes, themeColors));
      this.edgesDataSet = new DataSet(edges);
      
      // Initialize network
      const options = getDefaultNetworkOptions(themeColors, this.settings);
      
      this.network = new Network(
        container,
        { nodes: this.nodesDataSet, edges: this.edgesDataSet },
        options
      );
      
      // Setup custom HTML tooltip rendering
      this.setupHtmlTooltips(container);
      
      // Apply background color to canvas
      this.applyCanvasBackground(themeColors.background);
      
      // Setup ResizeObserver to adjust container height based on parent
      // This must be done immediately, not in stabilization callback
      // Workaround for viz-network bug: must use fixed pixel height
      this.setupContainerResize(container);
      
      // Handle stabilization and initial view
      if (this.settings.physicsEnabled) {
        // If physics is enabled, wait for stabilization before fitting
        this.network.on('stabilizationIterationsDone', () => {
          // Fit the graph to view after the first layout; later stabilizations (expansions) keep the view
          if (this.initialFitDone) return;
          this.initialFitDone = true;
          this.network.setOptions({ physics: { enabled: true } });
          this.network.fit({ maxZoomLevel: 3.0 });
        });
      } else {
        // If physics is disabled, fit immediately
        // Use setTimeout to ensure the network is fully initialized
        setTimeout(() => {
          if (this.network) {
            this.initialFitDone = true;
            this.network.fit({ maxZoomLevel: 3.0 });
          }
        }, 100);
      }

      // Keep node labels readable and edges visible when zoomed out
      this.network.on('afterDrawing', () => this.updateZoomStyles());
      
      // Fix nodes in place after the user manually drags them
      this.network.on('dragEnd', (params: { nodes: (string | number)[] }) => {
        if (params.nodes.length > 0) {
          const positions = this.network.getPositions(params.nodes);
          const updates = params.nodes.map((id: string | number) => ({
            id,
            x: positions[id].x,
            y: positions[id].y,
            fixed: { x: true, y: true },
          }));
          this.nodesDataSet.update(updates);
        }
      });
      
      // Setup double-click to expand nodes
      this.setupNodeExpansion();

      // Setup Ctrl/Cmd+click to open the host describe panel (host API only)
      this.setupNodeDescribe();

      // Keyboard and screen reader access to the canvas
      this.setupAccessibility(container, nodes.length, edges.length);
      
      // Build URI→node-ID map for incremental expansion merges (URI nodes only)
      this.uriToNodeId = new Map();
      this.nodesDataSet.get().forEach((node: any) => {
        if (node.uri) {
          this.uriToNodeId.set(node.uri, node.id);
        }
      });
      
      // Setup theme change observer
      if (!this.themeObserver) {
        this.themeObserver = watchThemeChanges((newTheme) => {
          this.applyTheme(newTheme);
        });
      }
      
      // Add controls AFTER network is created: host toolbar slot when available, floating buttons otherwise
      this.renderControls(container);

      // Re-open settings panel if it was open before redraw
      if (wasPanelOpen) {
        this.toggleSettingsPanel(container, panelFocus);
      }

    } catch (error) {
      console.error('Error rendering graph:', error);
      const errorDiv = document.createElement('div');
      errorDiv.className = 'yasgui-graph-plugin-error';
      errorDiv.textContent = 'Error rendering graph. See console for details.';
      this.yasr.resultsEl.appendChild(errorDiv);
    }
  }

  /**
   * Setup custom HTML tooltip rendering for vis-network
   * @param container - The graph container element
   */
  private setupHtmlTooltips(container: HTMLElement): void {
    if (!this.network) return;
    
    let hideTimeout: number | null = null;
    
    // Create tooltip on hover start
    this.network.on('hoverNode', (params: any) => {
      if (hideTimeout) {
        clearTimeout(hideTimeout);
        hideTimeout = null;
      }
      
      const nodeId = params.node;
      const node = this.nodesDataSet.get(nodeId);
      
      if (node && node.title) {
        this.showHtmlTooltip(container, node.title, params.pointer.DOM);
      }
    });
    
    this.network.on('hoverEdge', (params: any) => {
      if (hideTimeout) {
        clearTimeout(hideTimeout);
        hideTimeout = null;
      }
      
      const edgeId = params.edge;
      const edge = this.edgesDataSet.get(edgeId);
      
      if (edge && edge.title) {
        this.showHtmlTooltip(container, edge.title, params.pointer.DOM);
      }
    });
    
    // Hide tooltip on blur with delay to allow mouse to move into tooltip
    this.network.on('blurNode', () => {
      hideTimeout = window.setTimeout(() => {
        this.hideHtmlTooltipIfNotHovered(container);
      }, 200);
    });
    
    this.network.on('blurEdge', () => {
      hideTimeout = window.setTimeout(() => {
        this.hideHtmlTooltipIfNotHovered(container);
      }, 200);
    });
    
    // Hide tooltip when dragging or zooming
    this.network.on('dragStart', () => {
      if (hideTimeout) {
        clearTimeout(hideTimeout);
        hideTimeout = null;
      }
      this.hideHtmlTooltip(container);
    });
    
    this.network.on('zoom', () => {
      if (hideTimeout) {
        clearTimeout(hideTimeout);
        hideTimeout = null;
      }
      this.hideHtmlTooltip(container);
    });
  }

  /**
   * Show HTML tooltip at specified position
   * @param container - Container element
   * @param htmlContent - HTML content to display
   * @param position - Mouse position {x, y}
   */
  private showHtmlTooltip(container: HTMLElement, htmlContent: string, position: { x: number; y: number }): void {
    // Remove existing tooltip if any
    this.hideHtmlTooltip(container);
    
    // Create new tooltip
    const tooltip = document.createElement('div');
    tooltip.className = 'yasgui-graph-tooltip-container';
    tooltip.innerHTML = htmlContent;
    
    // Position tooltip near mouse cursor
    tooltip.style.position = 'absolute';
    tooltip.style.left = `${position.x + 10}px`;
    tooltip.style.top = `${position.y + 10}px`;
    tooltip.style.zIndex = '1000';
    
    // Add mouse leave handler to hide tooltip when mouse leaves it
    tooltip.addEventListener('mouseleave', () => {
      this.hideHtmlTooltip(container);
    });
    
    container.appendChild(tooltip);
    
    // Adjust position if tooltip goes off-screen
    const rect = tooltip.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    
    if (rect.right > containerRect.right) {
      tooltip.style.left = `${position.x - rect.width - 10}px`;
    }
    if (rect.bottom > containerRect.bottom) {
      tooltip.style.top = `${position.y - rect.height - 10}px`;
    }
  }

  /**
   * Hide HTML tooltip
   * @param container - Container element
   */
  private hideHtmlTooltip(container: HTMLElement): void {
    const existingTooltip = container.querySelector('.yasgui-graph-tooltip-container');
    if (existingTooltip) {
      existingTooltip.remove();
    }
  }

  /**
   * Hide HTML tooltip only if mouse is not hovering over it
   * @param container - Container element
   */
  private hideHtmlTooltipIfNotHovered(container: HTMLElement): void {
    const existingTooltip = container.querySelector('.yasgui-graph-tooltip-container');
    if (existingTooltip) {
      // Check if mouse is currently over the tooltip
      const isHovered = existingTooltip.matches(':hover');
      if (!isHovered) {
        existingTooltip.remove();
      }
    }
  }

  /**
   * Apply theme to existing network. Only the colours change: nodes are updated in place, so
   * the layout, pinned (dragged) nodes, expanded groups and expanded resources stay as they are.
   * @param newTheme - 'light' or 'dark'
   */
  private applyTheme(newTheme: string): void {
    if (!this.network || !this.nodesDataSet || !this.triples || !this.prefixMap) {
      return;
    }

    this.currentTheme = newTheme;
    const themeColors = getThemeNodeColors(newTheme);

    const { nodes } = this.buildGraph(themeColors);
    const existing = new Set<NodeId>(this.nodesDataSet.getIds());
    const updates = this.prepareNodes(
      nodes.filter((n) => existing.has(n.id)),
      themeColors
    ).map((n) => {
      const update: any = { id: n.id, color: n.color };
      if (n.font) update.font = n.font;
      if (n.borderWidth !== undefined) {
        update.borderWidth = n.borderWidth;
        update.borderWidthSelected = n.borderWidthSelected;
      }
      return update;
    });
    if (updates.length > 0) this.nodesDataSet.update(updates);

    // Colour options only: the full option set would also reset physics and the label size
    this.network.setOptions({
      nodes: { font: { color: themeColors.text } },
      edges: {
        font: { color: themeColors.edgeLabel, background: themeColors.edgeLabelBackground },
        color: {
          color: themeColors.edge,
          ...(themeColors.highlight ? { highlight: themeColors.highlight } : {}),
        },
      },
    });

    // Update canvas background
    this.applyCanvasBackground(themeColors.background);
  }

  /**
   * When zoomed out, grow the node label font so labels stay at least MIN_LABEL_SCREEN_PX on
   * screen (up to three times their size), and the edge width so edges and arrowheads stay at
   * least MIN_EDGE_SCREEN_PX wide (up to four times). Back to normal when zoomed in.
   */
  private updateZoomStyles(): void {
    if (!this.network || typeof this.network.getScale !== 'function') return;
    const scale = this.network.getScale();
    if (!(scale > 0)) return;
    const options: any = {};
    if (this.settings.showNodeLabels) {
      const size = Math.min(
        NODE_LABEL_FONT_SIZE * 3,
        Math.max(NODE_LABEL_FONT_SIZE, Math.ceil(MIN_LABEL_SCREEN_PX / scale))
      );
      if (size !== this.labelFontSize) {
        this.labelFontSize = size;
        options.nodes = { font: { size } };
      }
    }
    // In steps of 0.5 so small zoom changes don't reset options
    const width = Math.min(EDGE_WIDTH * 4, Math.max(EDGE_WIDTH, Math.ceil((MIN_EDGE_SCREEN_PX / scale) * 2) / 2));
    if (width !== this.edgeWidth) {
      this.edgeWidth = width;
      options.edges = { width };
    }
    if (options.nodes || options.edges) this.network.setOptions(options);
  }

  /**
   * Apply background color to vis-network canvas using CSS custom property
   * @param color - Background color
   */
  private applyCanvasBackground(color: string): void {
    if (this.network && this.network.body && this.network.body.container) {
      // Set CSS custom property on container instead of inline style
      (this.network.body.container as HTMLElement).style.setProperty('--yasgui-graph-canvas-bg', color);
    }
  }
  
  /**
   * Setup ResizeObserver to adjust container height based on parent
   * Workaround for viz-network bug: container must have fixed pixel height
   * @param container - The graph container element
   */
  private setupContainerResize(container: HTMLElement): void {
    const parent = container.parentElement;
    if (!parent) return;
    
    // Function to update container height to match parent
    const updateHeight = () => {
      const parentHeight = parent.clientHeight;
      if (parentHeight > 0) {
        container.style.height = `${parentHeight}px`;
        // Trigger network redraw after resize
        if (this.network) {
          this.network.fit({ maxZoomLevel: 1000.0 });
        }
      }
    };
    
    // Initial height adjustment
    updateHeight();
    
    // Watch for parent size changes
    this.resizeObserver = new ResizeObserver(() => {
      updateHeight();
    });
    
    this.resizeObserver.observe(parent);
  }

  /**
   * Toggle the settings panel open/closed
   * @param container - The graph container element
   */
  private toggleSettingsPanel(container: HTMLElement, focusKey?: string | null): void {
    const existing = container.querySelector('.yasgui-graph-settings-panel');
    if (existing) {
      const hadFocus = existing.contains(document.activeElement);
      existing.remove();
      this.settingsPanelOpen = false;
      this.removeClickOutsideHandler();
      // Focus goes back to the button when it was in the panel
      if (hadFocus) this.settingsButton?.focus();
    } else {
      const panel = this.createSettingsPanel(container);
      if (this.toolbarItems.length > 0) {
        // Docked under the host toolbar instead of under the floating buttons
        panel.classList.add('yasgui-graph-settings-panel--docked');
      }
      panel.addEventListener('keydown', (event: KeyboardEvent) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          this.toggleSettingsPanel(container);
        }
      });
      container.appendChild(panel);
      this.settingsPanelOpen = true;
      this.setupClickOutsideHandler(container, panel);
      // Focus moves into the panel: the control that had it before a redraw, or the first one.
      // A redraw from a toolbar control (focusKey undefined) keeps focus in the toolbar.
      if (focusKey !== undefined) {
        const target =
          (focusKey && panel.querySelector<HTMLElement>(`[data-graph-setting="${focusKey}"]`)) ||
          panel.querySelector<HTMLElement>('select, input, button');
        target?.focus();
      }
    }
    this.syncSettingsButton();
  }

  /** Reflect the settings panel state on its button */
  private syncSettingsButton(): void {
    if (!this.settingsButton) return;
    this.settingsButton.setAttribute('aria-expanded', String(this.settingsPanelOpen));
    this.settingsButton.classList.toggle('is-active', this.settingsPanelOpen);
  }

  /**
   * Setup click-outside-to-close handler for settings panel
   * @param container - The graph container element
   * @param panel - The settings panel element
   */
  private setupClickOutsideHandler(container: HTMLElement, panel: HTMLElement): void {
    // Remove any existing handler
    this.removeClickOutsideHandler();
    
    // Create new handler
    this.clickOutsideHandler = (event: MouseEvent) => {
      const target = event.target as Node;
      
      // Check if click is outside the panel and not on the settings button
      if (!panel.contains(target) && !this.isSettingsButton(target)) {
        this.toggleSettingsPanel(container);
      }
    };
    
    // Add handler with a small delay to avoid immediate closing
    setTimeout(() => {
      document.addEventListener('click', this.clickOutsideHandler!);
    }, 100);
  }

  /**
   * Remove the click-outside handler
   */
  private removeClickOutsideHandler(): void {
    if (this.clickOutsideHandler) {
      document.removeEventListener('click', this.clickOutsideHandler);
      this.clickOutsideHandler = null;
    }
  }

  /**
   * Check if a node is the settings button or inside it
   * @param node - The node to check
   */
  private isSettingsButton(node: Node): boolean {
    let current: Node | null = node;
    while (current) {
      if (current instanceof Element && current.classList.contains('yasgui-graph-settings-button')) {
        return true;
      }
      current = current.parentNode;
    }
    return false;
  }

  /**
   * Build and return the settings panel element
   * @param container - The graph container element (used to re-draw on change)
   */
  private createSettingsPanel(_container: HTMLElement): HTMLElement {
    const panel = document.createElement('div');
    panel.className = 'yasgui-graph-settings-panel';
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-label', 'Graph settings');

    const title = document.createElement('div');
    title.className = 'yasgui-graph-settings-title';
    title.textContent = 'Graph settings';
    panel.appendChild(title);

    // Helper: create a section header
    const addSection = (label: string) => {
      const h = document.createElement('div');
      h.className = 'yasgui-graph-settings-section';
      h.textContent = label;
      panel.appendChild(h);
    };

    // Helper: create a labeled toggle row
    const addToggle = (
      label: string,
      checked: boolean,
      onChange: (v: boolean) => void
    ) => {
      const row = document.createElement('label');
      row.className = 'yasgui-graph-settings-row';
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = checked;
      input.dataset.graphSetting = label;
      input.addEventListener('change', () => onChange(input.checked));
      const span = document.createElement('span');
      span.textContent = label;
      row.appendChild(input);
      row.appendChild(span);
      panel.appendChild(row);
    };

    // Helper: create a labeled select row
    const addSelect = <T extends string>(
      label: string,
      options: { value: T; label: string }[],
      current: T,
      onChange: (v: T) => void
    ) => {
      // A <label> around the text and the select gives the select its accessible name
      const row = document.createElement('label');
      row.className = 'yasgui-graph-settings-row';
      const lbl = document.createElement('span');
      lbl.textContent = label;
      const sel = document.createElement('select');
      sel.className = 'yasgui-graph-settings-select';
      sel.dataset.graphSetting = label;
      options.forEach((o) => {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.label;
        if (o.value === current) opt.selected = true;
        sel.appendChild(opt);
      });
      sel.addEventListener('change', () => onChange(sel.value as T));
      row.appendChild(lbl);
      row.appendChild(sel);
      panel.appendChild(row);
    };

    // Re-draw graph after a setting change (keeping panel open)
    const applyAndRedraw = () => {
      saveSettings(this.settings);
      // Re-draw entire graph to reflect new settings
      // The draw() method will restore the settings panel since settingsPanelOpen = true
      this.keepViewState = true;
      this.draw();
    };

    // ── Arrows ──────────────────────────────────────────────
    addSection('Arrows');
    addSelect(
      'Style',
      [
        { value: 'curved', label: 'Curved' },
        { value: 'straight', label: 'Straight' },
      ],
      this.settings.edgeStyle,
      (v) => { this.settings.edgeStyle = v; applyAndRedraw(); }
    );

    // ── Predicate labels ─────────────────────────────────────
    addSection('Predicate display');
    addSelect(
      'Display',
      [
        { value: 'label', label: 'Label (prefixed URI)' },
        { value: 'icon',  label: 'Icon / symbol' },
        { value: 'none',  label: 'Hidden' },
      ],
      this.settings.predicateDisplay,
      (v) => { this.settings.predicateDisplay = v; applyAndRedraw(); }
    );

    // ── Compact mode ─────────────────────────────────────────
    addSection('Compact mode');
    addToggle('Compact mode', this.settings.compactMode, (v) => {
      this.settings.compactMode = v; applyAndRedraw();
    });

    // ── Node labels ──────────────────────────────────────────
    addSection('Node labels');
    const labelOptions = this.getLabelPropertyOptions();
    addSelect(
      'Label from',
      labelOptions,
      this.settings.labelProperty,
      (v) => { this.settings.labelProperty = v; applyAndRedraw(); }
    );

    // ── Grouping ─────────────────────────────────────────────
    addSection('Grouping');
    const thresholds = [0, 3, 5, 10, 20, 50];
    if (!thresholds.includes(this.settings.groupThreshold)) thresholds.push(this.settings.groupThreshold);
    addSelect(
      'Group objects',
      thresholds
        .sort((a, b) => a - b)
        .map((n) => ({ value: String(n), label: n === 0 ? 'Off' : `${n} or more` })),
      String(this.settings.groupThreshold),
      (v) => { this.settings.groupThreshold = Number(v) || 0; applyAndRedraw(); }
    );

    // ── Additional settings ──────────────────────────────────
    addSection('Display');
    addToggle('Show node labels', this.settings.showNodeLabels, (v) => {
      this.settings.showNodeLabels = v; applyAndRedraw();
    });
    addToggle('Enable physics', this.settings.physicsEnabled, (v) => {
      this.settings.physicsEnabled = v; applyAndRedraw();
    });
    addSelect(
      'Node size',
      [
        { value: 'small',  label: 'Small' },
        { value: 'medium', label: 'Medium' },
        { value: 'large',  label: 'Large' },
      ],
      this.settings.nodeSize,
      (v) => { this.settings.nodeSize = v; applyAndRedraw(); }
    );

    return panel;
  }

  /**
   * Setup double-click handler for node expansion
   */
  private setupNodeExpansion(): void {
    if (!this.network) return;

    this.network.on('doubleClick', (params: any) => {
      if (params.nodes.length === 0) return;

      // Ctrl/Cmd+double-click opens the host describe panel (via 'click'); don't also expand.
      // Without the host API, Ctrl/Cmd+double-click still expands as before.
      if (hasDescribeModifier(params) && getHostDescribe(this.yasr)) return;

      this.expandNodeById(params.nodes[0]);
    });
  }

  /**
   * Expand a node: a group node shows its members, a resource node is described (DESCRIBE)
   * and the result merged. Literals and blank nodes are left alone.
   */
  private expandNodeById(nodeId: NodeId): void {
    const node = this.nodesDataSet?.get(nodeId);
    if (!node) return;

    // A group node shows its members; no describe query
    if (node.type === 'group' && node.groupKey) {
      this.expandGroup(node.groupKey, nodeId);
      this.announce(`Showing ${node.memberCount ?? ''} grouped objects`.replace('  ', ' '));
      return;
    }

    // Only expand URI nodes (not literals or blank nodes)
    if (node.uri && !node.uri.startsWith('_:')) {
      this.expandNode(node.uri);
    }
  }

  /** Open the host describe panel for a node (host API only) */
  private describeNode(node: any): void {
    const describe = getHostDescribe(this.yasr);
    const iri = this.getResourceIri(node);
    if (!describe || !iri) return;
    try {
      Promise.resolve(describe(iri, { source: DESCRIBE_SOURCE })).catch((error) => {
        console.error('yasgui-graph-plugin: describe failed', iri, error);
      });
    } catch (error) {
      console.error('yasgui-graph-plugin: describe failed', iri, error);
    }
  }

  /**
   * Keyboard and screen reader access: the canvas gets a role, a name and a description,
   * N / Shift+N select the next / previous node, Enter expands it, Ctrl/Cmd+Enter describes it,
   * Escape clears the selection. vis-network itself pans with the arrow keys and zooms with + and -.
   */
  private setupAccessibility(container: HTMLElement, nodeCount: number, edgeCount: number): void {
    const frame = (container.querySelector('.vis-network') as HTMLElement | null) ?? container;
    const helpId = `yasgui-graph-help-${Math.random().toString(36).slice(2, 10)}`;

    const help = document.createElement('div');
    help.id = helpId;
    help.className = 'yasgui-graph-sr-only';
    const canDescribe = !!getHostDescribe(this.yasr);
    help.textContent =
      'Arrow keys pan, plus and minus zoom. N and Shift+N select the next and previous node, ' +
      'Enter expands the selected node' +
      (canDescribe ? `, ${isMacPlatform() ? 'Cmd' : 'Ctrl'}+Enter describes it` : '') +
      ', Escape clears the selection. The Table view lists the same triples as text.';
    container.appendChild(help);

    const status = document.createElement('div');
    status.className = 'yasgui-graph-sr-only';
    status.setAttribute('role', 'status');
    status.setAttribute('aria-live', 'polite');
    container.appendChild(status);
    this.statusEl = status;

    if (frame.tabIndex < 0) frame.tabIndex = 0;
    frame.setAttribute('role', 'application');
    frame.setAttribute('aria-roledescription', 'graph');
    frame.setAttribute(
      'aria-label',
      `Graph of ${nodeCount} ${nodeCount === 1 ? 'node' : 'nodes'} and ${edgeCount} ${edgeCount === 1 ? 'edge' : 'edges'}`
    );
    frame.setAttribute('aria-describedby', helpId);

    frame.addEventListener('keydown', (event: KeyboardEvent) => {
      if (!this.network || !this.nodesDataSet) return;
      const key = event.key;
      if ((key === 'n' || key === 'N') && !event.ctrlKey && !event.metaKey && !event.altKey) {
        event.preventDefault();
        this.selectNextNode(event.shiftKey ? -1 : 1);
      } else if (key === 'Enter') {
        const selected: NodeId[] =
          typeof this.network.getSelectedNodes === 'function' ? this.network.getSelectedNodes() : [];
        if (selected.length === 0) return;
        event.preventDefault();
        if (event.ctrlKey || event.metaKey) {
          this.describeNode(this.nodesDataSet.get(selected[0]));
        } else {
          this.expandNodeById(selected[0]);
        }
      } else if (key === 'Escape') {
        if (typeof this.network.unselectAll === 'function') this.network.unselectAll();
      }
    });
  }

  /** Select the next (+1) or previous (-1) node, bring it into view and announce it */
  private selectNextNode(step: 1 | -1): void {
    if (!this.network || !this.nodesDataSet) return;
    const ids: NodeId[] = this.nodesDataSet.getIds();
    if (ids.length === 0) return;
    const selected: NodeId[] =
      typeof this.network.getSelectedNodes === 'function' ? this.network.getSelectedNodes() : [];
    const current = selected.length > 0 ? ids.indexOf(selected[0]) : -1;
    const next = current < 0 ? (step > 0 ? 0 : ids.length - 1) : (current + step + ids.length) % ids.length;
    const id = ids[next];
    if (typeof this.network.selectNodes === 'function') this.network.selectNodes([id]);
    if (typeof this.network.focus === 'function') {
      const scale = typeof this.network.getScale === 'function' ? Math.max(this.network.getScale(), 1) : 1;
      this.network.focus(id, { scale, animation: { duration: 200, easingFunction: 'easeInOutQuad' } });
    }
    this.announce(this.describeForScreenReader(id, next + 1, ids.length));
  }

  /** Text read for a node: label, kind, number of connections and position in the list */
  private describeForScreenReader(id: NodeId, position: number, total: number): string {
    const node = this.nodesDataSet.get(id);
    if (!node) return '';
    const label = String(node.label ?? node.fullValue ?? '').replace(/\s+/g, ' ').trim();
    const kind =
      node.type === 'group'
        ? `group of ${node.memberCount} objects`
        : node.type === 'literal'
          ? 'literal'
          : node.uri && String(node.uri).startsWith('_:')
            ? 'blank node'
            : node.uri && this.expandedUris.has(node.uri)
              ? 'resource, expanded'
              : 'resource';
    const connections = this.edgesDataSet
      ? this.edgesDataSet.get().filter((e: any) => e.from === id || e.to === id).length
      : 0;
    return `${label}, ${kind}, ${connections} ${connections === 1 ? 'connection' : 'connections'}, ${position} of ${total}`;
  }

  /** Say something to screen reader users through the status region */
  private announce(text: string): void {
    if (!this.statusEl) return;
    this.statusEl.textContent = '';
    this.statusEl.textContent = text;
  }

  /**
   * Setup Ctrl+click (Cmd+click on macOS) on a resource node to open the host's
   * shared describe panel. Only active when yasr exposes the host API; otherwise
   * clicks behave exactly as before.
   */
  private setupNodeDescribe(): void {
    if (!this.network) return;

    this.network.on('click', (params: any) => {
      if (!params || !params.nodes || params.nodes.length === 0) return;
      if (!hasDescribeModifier(params)) return;
      const describe = getHostDescribe(this.yasr);
      if (!describe) return;

      const node = this.nodesDataSet.get(params.nodes[0]);
      const iri = this.getResourceIri(node);
      if (!iri) return;

      // The two clicks of a Ctrl+double-click must not open the panel twice
      const now = Date.now();
      if (this.lastDescribe && this.lastDescribe.iri === iri && now - this.lastDescribe.at < DESCRIBE_DEDUPE_MS) {
        return;
      }
      this.lastDescribe = { iri, at: now };

      this.describeNode(node);
    });
  }

  /**
   * IRI of a resource node, or null for literals and blank nodes
   */
  private getResourceIri(node: any): string | null {
    if (!node || node.type === 'literal' || typeof node.uri !== 'string') return null;
    if (node.uri.startsWith('_:')) return null;
    return node.uri;
  }

  /**
   * Convert transformer nodes into vis-network nodes: apply the highlight colour
   * for the selected state and, when the host describe panel is available, add
   * the Ctrl/Cmd+click hint to resource tooltips.
   */
  private prepareNodes(nodes: GraphNode[], themeColors: ThemeColors): any[] {
    const canDescribe = !!getHostDescribe(this.yasr);
    const hint = `<div class="yasgui-tooltip-hint">${isMacPlatform() ? 'Cmd' : 'Ctrl'}+click to describe</div>`;
    return nodes.map((node) => {
      const prepared: any = { ...node, color: withHighlightColor(node.color, themeColors.highlight) };
      if (node.uri && this.expandedUris.has(node.uri)) {
        // Expanded resources get a ring in the text colour
        const base = typeof prepared.color === 'string' ? prepared.color : prepared.color.background;
        prepared.borderWidth = EXPANDED_BORDER_WIDTH;
        prepared.borderWidthSelected = EXPANDED_BORDER_WIDTH;
        prepared.color = {
          background: base,
          border: themeColors.text,
          highlight: { background: themeColors.highlight || base, border: themeColors.text },
          hover: { background: base, border: themeColors.text },
        };
      }
      if (canDescribe && this.getResourceIri(node) && typeof node.title === 'string') {
        prepared.title = node.title.replace(/<\/div>\s*$/, `${hint}</div>`);
        if (prepared.title === node.title) prepared.title = node.title + hint;
      }
      return prepared;
    });
  }

  /**
   * Render the graph controls: into the host toolbar slot when yasr provides one,
   * otherwise as the floating buttons over the graph.
   * @param container - The graph container element
   */
  private renderControls(container: HTMLElement): void {
    const bar = getHostToolbar(this.yasr);
    if (bar) {
      this.renderHostToolbar(bar, container);
    } else {
      this.renderFloatingControls(container);
    }
    this.syncSettingsButton();
  }

  /**
   * Floating buttons in the top-right corner of the graph (yasr without host toolbar).
   * @deprecated Kept as the fallback for yasr builds without `getPluginToolbar`; to be removed in the next major.
   */
  private renderFloatingControls(container: HTMLElement): void {
    const controls = document.createElement('div');
    controls.className = 'yasgui-graph-controls';
    container.appendChild(controls);

    const fitButton = document.createElement('button');
    fitButton.type = 'button';
    fitButton.className = 'yasgui-graph-button';
    fitButton.innerHTML = `${icon('maximize', 14)}<span>Zoom to fit</span>`;
    fitButton.onclick = () => this.zoomToFit();
    controls.appendChild(fitButton);

    const settingsButton = document.createElement('button');
    settingsButton.type = 'button';
    settingsButton.className = 'yasgui-graph-button yasgui-graph-settings-button';
    settingsButton.setAttribute('aria-label', 'Graph settings');
    settingsButton.setAttribute('aria-haspopup', 'dialog');
    settingsButton.innerHTML = `${icon('slidersHorizontal', 14)}<span>Settings</span>`;
    settingsButton.onclick = () => this.toggleSettingsPanel(container, null);
    controls.appendChild(settingsButton);
    this.settingsButton = settingsButton;
  }

  /**
   * Controls in the shared yasr plugin toolbar (host API), styled by yasr's
   * .yasr_toolbar* classes. View settings sits at the far right.
   */
  private renderHostToolbar(bar: HTMLDivElement, container: HTMLElement): void {
    const add = (el: HTMLElement) => {
      bar.appendChild(el);
      this.toolbarItems.push(el);
    };

    const group = document.createElement('div');
    group.className = 'yasr_toolbarGroup yasgui-graph-toolbar';

    const changeSetting = <K extends keyof GraphPluginSettings>(key: K, value: GraphPluginSettings[K]) => {
      this.settings[key] = value;
      saveSettings(this.settings);
      this.pendingFocus = String(key);
      this.keepViewState = true;
      this.draw();
    };

    const addSelect = <K extends 'edgeStyle' | 'predicateDisplay'>(
      key: K,
      label: string,
      options: { value: GraphPluginSettings[K]; label: string }[]
    ) => {
      const wrapper = document.createElement('label');
      wrapper.className = 'yasr_toolbarSelect';
      const span = document.createElement('span');
      span.textContent = label;
      const select = document.createElement('select');
      select.dataset.graphControl = key;
      options.forEach((o) => {
        const opt = document.createElement('option');
        opt.value = o.value;
        opt.textContent = o.label;
        if (o.value === this.settings[key]) opt.selected = true;
        select.appendChild(opt);
      });
      select.addEventListener('change', () => changeSetting(key, select.value as GraphPluginSettings[K]));
      wrapper.appendChild(span);
      wrapper.appendChild(select);
      group.appendChild(wrapper);
    };

    const makeButton = (key: string, label: string, iconName?: IconName) => {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'yasr_toolbarButton';
      button.dataset.graphControl = key;
      button.innerHTML = `${iconName ? icon(iconName) : ''}<span>${label}</span>`;
      return button;
    };

    addSelect('edgeStyle', 'Edges', [
      { value: 'curved', label: 'Curved' },
      { value: 'straight', label: 'Straight' },
    ]);
    addSelect('predicateDisplay', 'Edge labels', [
      { value: 'label', label: 'Prefixed IRI' },
      { value: 'icon', label: 'Icon' },
      { value: 'none', label: 'Hidden' },
    ]);

    const compact = makeButton('compactMode', 'Compact', 'minimize2');
    compact.setAttribute('aria-pressed', String(this.settings.compactMode));
    compact.title = 'Hide literal and class nodes; show them in tooltips';
    compact.addEventListener('click', () => changeSetting('compactMode', !this.settings.compactMode));
    group.appendChild(compact);

    const fit = makeButton('zoomToFit', 'Zoom to fit', 'maximize');
    fit.addEventListener('click', () => this.zoomToFit());
    group.appendChild(fit);

    add(group);

    const spacer = document.createElement('div');
    spacer.className = 'yasr_toolbarSpacer';
    add(spacer);

    const settingsButton = makeButton('viewSettings', 'View settings', 'slidersHorizontal');
    settingsButton.classList.add('yasgui-graph-settings-button');
    settingsButton.setAttribute('aria-haspopup', 'dialog');
    settingsButton.addEventListener('click', () => this.toggleSettingsPanel(container, null));
    add(settingsButton);
    this.settingsButton = settingsButton;

    if (this.pendingFocus) {
      const target = bar.querySelector<HTMLElement>(`[data-graph-control="${this.pendingFocus}"]`);
      this.pendingFocus = null;
      target?.focus();
    }
  }

  /** Remove the elements this plugin added to the host toolbar slot */
  private clearToolbar(): void {
    this.toolbarItems.forEach((el) => el.remove());
    this.toolbarItems = [];
  }

  /** Fit the whole graph into view */
  private zoomToFit(): void {
    if (this.network) {
      this.network.fit({ maxZoomLevel: 1000.0, animation: { duration: 300, easingFunction: 'easeInOutQuad' } });
    }
  }

  /**
   * Endpoint of the current tab, for hosts without `yasr.executeQuery` (legacy yasgui):
   * read from the tab's query link.
   */
  private getEndpoint(): string | undefined {
    const getLink = this.yasr.config?.getPlainQueryLinkToEndpoint;
    if (typeof getLink !== 'function') return undefined;
    try {
      const link = getLink();
      if (!link) return undefined;
      const queryIndex = link.indexOf('?');
      return queryIndex < 0 ? link : link.slice(0, queryIndex);
    } catch {
      return undefined;
    }
  }

  /** True when a node can be expanded with a DESCRIBE query */
  private canRunQueries(): boolean {
    return typeof this.yasr.executeQuery === 'function' || !!this.getEndpoint();
  }

  /**
   * Run a CONSTRUCT or DESCRIBE query in the background and return its triples.
   * Through the host (`yasr.executeQuery`, with the tab's authentication and settings) when it
   * offers that; otherwise (legacy yasgui) as a plain POST to the tab's endpoint.
   */
  private async runGraphQuery(query: string, signal: AbortSignal): Promise<RDFTriple[]> {
    const accept = 'text/turtle, application/n-triples;q=0.9';
    if (typeof this.yasr.executeQuery === 'function') {
      const response = await this.yasr.executeQuery(query, { acceptHeader: 'text/turtle', signal });
      return parseBackgroundQueryResponse(response);
    }
    const endpoint = this.getEndpoint();
    if (!endpoint) throw new Error('No endpoint to send the query to');
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: { Accept: accept, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ query }).toString(),
      signal,
      mode: 'cors',
    });
    if (!response.ok) throw new Error(`HTTP ${response.status} from ${endpoint}`);
    return parseBackgroundQueryResponse(response);
  }

  /**
   * Labels (and rdf:type) of resources that arrived without them, so expanded neighbours show a
   * name and, in compact mode, their class icon. Only types of classes already in the graph are
   * kept, so this adds no new class nodes.
   */
  private async fetchLabels(uris: string[], signal: AbortSignal): Promise<RDFTriple[]> {
    if (uris.length === 0) return [];
    const labelPredicates = this.settings.labelProperty
      ? [this.settings.labelProperty]
      : this.config.labelPredicates;
    const predicates = [...labelPredicates, RDF_TYPE].map((p) => `<${p}>`).join(' ');
    const subjects = uris.slice(0, MAX_LABEL_LOOKUPS).map((u) => `<${u}>`).join(' ');
    const query = `CONSTRUCT { ?s ?p ?o } WHERE { VALUES ?s { ${subjects} } VALUES ?p { ${predicates} } ?s ?p ?o }`;
    const triples = await this.runGraphQuery(query, signal);
    const knownClasses = new Set(
      (this.triples || []).filter((t) => t.predicate === RDF_TYPE).map((t) => t.object.value)
    );
    return triples.filter((t) =>
      t.predicate === RDF_TYPE ? knownClasses.has(t.object.value) : t.object.type === 'literal'
    );
  }

  /** Add triples that are not in the graph yet; returns how many were new */
  private addTriples(triples: RDFTriple[]): number {
    if (!this.triples) return 0;
    const key = (t: RDFTriple) => `${t.subject}|${t.predicate}|${t.object.value}`;
    const existingKeys = new Set(this.triples.map(key));
    const uniqueNew = triples.filter((t) => {
      const k = key(t);
      if (existingKeys.has(k)) return false;
      existingKeys.add(k);
      return true;
    });
    if (uniqueNew.length > 0) this.triples = [...this.triples, ...uniqueNew];
    return uniqueNew.length;
  }

  /** Label of a resource node for announcements */
  private nodeLabel(uri: string): string {
    const id = this.uriToNodeId.get(uri);
    const node = id !== undefined ? this.nodesDataSet?.get(id) : undefined;
    return String(node?.label ?? applyPrefix(uri, this.prefixMap || new Map())).replace(/\s+/g, ' ').trim();
  }

  /**
   * Expand a node by executing a DESCRIBE query for the given URI and
   * merging the returned triples into the existing graph.
   * @param uri - URI of the node to expand
   */
  private async expandNode(uri: string): Promise<void> {
    if (!this.canRunQueries()) {
      console.warn('yasgui-graph-plugin: cannot expand nodes: no yasr.executeQuery and no endpoint');
      this.announce('Expanding is not available here');
      return;
    }
    if (!this.triples || !this.prefixMap) return;

    // Abort any ongoing expansion
    if (this.expansionAbortController) {
      this.expansionAbortController.abort();
    }
    const controller = new AbortController();
    this.expansionAbortController = controller;

    // Capture original node appearance so we can restore it precisely
    const nodeId = this.uriToNodeId.get(uri);
    const label = this.nodeLabel(uri);
    let originalColor: any = undefined;
    let originalBorderWidth: number | undefined = undefined;
    if (nodeId !== undefined) {
      const node = this.nodesDataSet.get(nodeId);
      if (node) {
        originalColor = node.color;
        originalBorderWidth = node.borderWidth;
      }
      // Apply loading indicator: orange border, visible in all node states (normal, selected, hover)
      const loadingBackground =
        typeof originalColor === 'string' ? originalColor : originalColor?.background;
      this.nodesDataSet.update({
        id: nodeId,
        borderWidth: LOADING_BORDER_WIDTH,
        borderWidthSelected: LOADING_BORDER_WIDTH,
        color: {
          border: LOADING_BORDER_COLOR,
          background: loadingBackground,
          highlight: { border: LOADING_BORDER_COLOR, background: loadingBackground },
          hover: { border: LOADING_BORDER_COLOR, background: loadingBackground },
        },
      });
    }
    this.showLoading(`Expanding ${label}…`);

    const restoreNode = (borderWidth: number) => {
      if (nodeId !== undefined && this.nodesDataSet?.get(nodeId)) {
        this.nodesDataSet.update({ id: nodeId, borderWidth, borderWidthSelected: borderWidth, color: originalColor });
      }
    };

    try {
      const newTriples = await this.runGraphQuery(`DESCRIBE <${uri}>`, controller.signal);
      if (controller.signal.aborted) {
        restoreNode(originalBorderWidth ?? DEFAULT_BORDER_WIDTH);
        return;
      }

      const before = new Set<string>(this.uriToNodeId.keys());
      let added = this.addTriples(newTriples);

      // Fetch the names of resources that came in without one
      if (added > 0) {
        const labelPredicates = new Set([
          ...(this.settings.labelProperty ? [this.settings.labelProperty] : this.config.labelPredicates),
        ]);
        const labelled = new Set(
          this.triples.filter((t) => labelPredicates.has(t.predicate) && t.object.type === 'literal').map((t) => t.subject)
        );
        const resources = new Set<string>();
        for (const t of newTriples) {
          for (const value of [t.subject, t.object.type === 'uri' ? t.object.value : '']) {
            if (value && !value.startsWith('_:') && !before.has(value) && !labelled.has(value)) resources.add(value);
          }
        }
        try {
          added += this.addTriples(await this.fetchLabels(Array.from(resources), controller.signal));
        } catch (error: any) {
          if (error?.name === 'AbortError') throw error;
          console.warn('yasgui-graph-plugin: could not fetch labels of expanded nodes', error);
        }
        if (controller.signal.aborted) {
          restoreNode(originalBorderWidth ?? DEFAULT_BORDER_WIDTH);
          return;
        }
      }

      // Mark as expanded (a ring in the text colour), also after later redraws of the nodes
      this.expandedUris.add(uri);
      const nodesBefore = this.nodesDataSet.getIds().length;
      if (added > 0) {
        // New nodes start on a ring around the expanded node, then the layout settles out of sight
        this.mergeNewTriples(nodeId);
        if (this.settings.physicsEnabled && typeof this.network?.stabilize === 'function') {
          this.network.stabilize(EXPANSION_STABILIZE_ITERATIONS);
        }
      }
      if (nodeId !== undefined && this.nodesDataSet.get(nodeId)) {
        const themeColors = getThemeNodeColors(this.currentTheme);
        const [prepared] = this.prepareNodes([this.nodesDataSet.get(nodeId)], themeColors);
        this.nodesDataSet.update({
          id: nodeId,
          borderWidth: prepared.borderWidth,
          borderWidthSelected: prepared.borderWidthSelected,
          color: prepared.color,
        });
      }
      const newNodes = this.nodesDataSet.getIds().length - nodesBefore;
      this.hideLoading();
      this.announce(
        newNodes > 0
          ? `Expanded ${label}: ${newNodes} new ${newNodes === 1 ? 'node' : 'nodes'}`
          : `Expanded ${label}: nothing new`
      );
    } catch (error: any) {
      if (error?.name === 'AbortError') {
        restoreNode(originalBorderWidth ?? DEFAULT_BORDER_WIDTH);
        return;
      }
      console.error('yasgui-graph-plugin: error expanding node', uri, error);
      // Restore original node appearance on error
      restoreNode(originalBorderWidth ?? DEFAULT_BORDER_WIDTH);
      this.hideLoading();
      this.announce(`Could not expand ${label}`);
    } finally {
      if (this.expansionAbortController === controller) {
        this.expansionAbortController = null;
        if (controller.signal.aborted) this.hideLoading();
      }
    }
  }

  /** Small "Expanding …" badge over the graph while an expansion runs */
  private showLoading(text: string): void {
    const container = this.yasr.resultsEl.querySelector('.yasgui-graph-plugin-container');
    if (!container) return;
    let badge = container.querySelector<HTMLElement>('.yasgui-graph-loading');
    if (!badge) {
      badge = document.createElement('div');
      badge.className = 'yasgui-graph-loading';
      badge.setAttribute('aria-hidden', 'true');
      container.appendChild(badge);
    }
    badge.textContent = text;
    this.announce(text);
  }

  private hideLoading(): void {
    this.yasr.resultsEl.querySelector('.yasgui-graph-loading')?.remove();
  }

  /**
   * Incrementally bring the vis-network DataSets in line with `this.triples` without a full redraw.
   * New nodes and edges are added, nodes and edges that are now grouped (or no longer grouped)
   * are removed, group counts are updated; other existing nodes are left untouched so their
   * position and expansion state stay.
   * @param anchorId - Optional node whose position new nodes start from (an expanded group)
   */
  private mergeNewTriples(anchorId?: NodeId): void {
    if (!this.triples || !this.prefixMap || !this.nodesDataSet || !this.edgesDataSet) return;

    const themeColors = getThemeNodeColors(this.currentTheme);

    // Regenerate the full graph from all triples (ids are stable for existing nodes and edges)
    const { nodes, edges } = this.buildGraph(themeColors);

    let anchor: { x: number; y: number } | undefined;
    if (anchorId !== undefined && this.network) {
      anchor = this.network.getPositions([anchorId])[anchorId as any];
    }

    const newNodeIds = new Set<NodeId>(nodes.map((n) => n.id));
    const existingNodeIds = new Set<NodeId>(this.nodesDataSet.getIds());
    const nodesToRemove = Array.from(existingNodeIds).filter((id) => !newNodeIds.has(id));
    const nodesToAdd = nodes.filter((n) => !existingNodeIds.has(n.id));
    const groupsToUpdate = nodes.filter((n) => n.type === 'group' && existingNodeIds.has(n.id));

    const newEdgeIds = new Set<string>(edges.map((e) => e.id));
    const existingEdgeIds = new Set<string>(this.edgesDataSet.getIds());
    const edgesToRemove = Array.from(existingEdgeIds).filter((id) => !newEdgeIds.has(id));
    const edgesToAdd = edges.filter((e) => !existingEdgeIds.has(e.id));

    if (edgesToRemove.length > 0) this.edgesDataSet.remove(edgesToRemove);
    if (nodesToRemove.length > 0) {
      this.nodesDataSet.remove(nodesToRemove);
      nodesToRemove.forEach((id) => {
        this.uriToNodeId.forEach((value, key) => {
          if (value === id) this.uriToNodeId.delete(key);
        });
      });
    }
    if (groupsToUpdate.length > 0) {
      this.nodesDataSet.update(
        this.prepareNodes(groupsToUpdate, themeColors).map((n) => ({ id: n.id, label: n.label, title: n.title, memberCount: n.memberCount }))
      );
    }
    if (nodesToAdd.length > 0) {
      const prepared = this.prepareNodes(nodesToAdd, themeColors);
      if (anchor) {
        // Spread the members on a ring around the group they came from
        const radius = Math.max(60, prepared.length * 10);
        prepared.forEach((n, i) => {
          const angle = (2 * Math.PI * i) / prepared.length;
          n.x = anchor!.x + radius * Math.cos(angle);
          n.y = anchor!.y + radius * Math.sin(angle);
        });
      }
      this.nodesDataSet.add(prepared);
      // Update uriToNodeId map with newly added URI nodes only
      nodesToAdd.forEach((n) => {
        if (n.uri != null) {
          this.uriToNodeId.set(n.uri, n.id);
        }
      });
    }
    if (edgesToAdd.length > 0) {
      this.edgesDataSet.add(edgesToAdd);
    }
  }

  /**
   * Show the members of a group node instead of the group
   * @param groupKey - "<subject>|<predicate>" of the group
   * @param groupNodeId - Id of the group node, used as the start position of its members
   */
  private expandGroup(groupKey: string, groupNodeId: NodeId): void {
    this.expandedGroups.add(groupKey);
    this.mergeNewTriples(groupNodeId);
  }

  /** Transform the current triples into nodes and edges with the current settings and configuration */
  private buildGraph(themeColors: ThemeColors) {
    const options: GraphBuildOptions = {
      predicateIcons: this.config.predicateIcons,
      labelPredicates: this.config.labelPredicates,
      expandedGroups: this.expandedGroups,
    };
    return triplesToGraph(this.triples || [], this.prefixMap || new Map(), themeColors, this.settings, options);
  }

  /**
   * Configuration: GraphPlugin.defaults, then the staticConfig of this plugin in the yasr config
   * (under the name the plugin was registered with).
   */
  private resolveConfig(): GraphPluginConfig {
    let own: Partial<GraphPluginConfig> | undefined;
    try {
      const plugins = this.yasr.plugins;
      const name = plugins ? Object.keys(plugins).find((key) => plugins[key] === this) : undefined;
      const entry = name ? this.yasr.config?.plugins?.[name] : undefined;
      if (entry && entry.staticConfig && typeof entry.staticConfig === 'object') {
        own = entry.staticConfig as Partial<GraphPluginConfig>;
      }
    } catch {
      // no per-yasr configuration
    }
    return mergeConfig(GraphPlugin.defaults, own);
  }

  /**
   * Options of the "Label from" setting: Automatic and every predicate with literal values in
   * the data (plus the chosen one, so a choice made on other data stays visible).
   */
  private getLabelPropertyOptions(): { value: string; label: string }[] {
    const prefixMap = this.prefixMap || new Map<string, string>();
    const predicates = getLiteralPredicates(this.triples || []);
    if (this.settings.labelProperty && !predicates.includes(this.settings.labelProperty)) {
      predicates.push(this.settings.labelProperty);
    }
    const options = predicates
      .map((p) => ({ value: p, label: applyPrefix(p, prefixMap) }))
      .sort((a, b) => a.label.localeCompare(b.label));
    return [{ value: '', label: 'Automatic' }, ...options];
  }

  /**
   * @returns Icon element
   */
  getIcon(): HTMLElement {
    const iconEl = document.createElement('div');
    iconEl.className = 'yasgui-graph-icon';
    iconEl.setAttribute('aria-label', 'Graph visualization');
    iconEl.innerHTML = icon('share2');
    return iconEl;
  }
  
  /**
   * Cleanup when plugin is destroyed
   */
  destroy(): void {
    this.removeClickOutsideHandler();
    this.clearToolbar();
    this.settingsButton = null;
    if (this.expansionAbortController) {
      this.expansionAbortController.abort();
      this.expansionAbortController = null;
    }
    if (this.themeObserver) {
      this.themeObserver.disconnect();
      this.themeObserver = null;
    }
    if (this.resizeObserver) {
      this.resizeObserver.disconnect();
      this.resizeObserver = null;
    }
    if (this.network) {
      this.network.destroy();
      this.network = null;
    }
  }
}

export default GraphPlugin;
