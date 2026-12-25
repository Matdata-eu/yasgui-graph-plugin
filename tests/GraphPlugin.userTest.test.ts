/**
 * @jest-environment jsdom
 */

/**
 * GraphPlugin fixes from the December 2026 user test: theme switch keeps the layout (#61),
 * readable labels when zoomed out (#62), expansion with labels, marker and settling (#63),
 * expansion in legacy yasgui (#64), keyboard and screen reader access (#65).
 * vis-network is mocked: jsdom has no canvas.
 */

type Handler = (params: any) => void;

const mockNetworks: any[] = [];

jest.mock('vis-network/standalone', () => {
  class DataSet {
    private items = new Map<any, any>();
    constructor(items: any[] = []) {
      this.add(items);
    }
    add(items: any[] | any) {
      (Array.isArray(items) ? items : [items]).forEach((i) => this.items.set(i.id, { ...i }));
    }
    update(items: any[] | any) {
      (Array.isArray(items) ? items : [items]).forEach((i) =>
        this.items.set(i.id, { ...(this.items.get(i.id) || {}), ...i })
      );
    }
    remove(ids: any[] | any) {
      (Array.isArray(ids) ? ids : [ids]).forEach((id) => this.items.delete(id));
    }
    clear() {
      this.items.clear();
    }
    getIds() {
      return Array.from(this.items.keys());
    }
    get(id?: any) {
      return id === undefined ? Array.from(this.items.values()) : this.items.get(id);
    }
  }
  class Network {
    handlers: Record<string, Handler[]> = {};
    body: any;
    scale = 1;
    selected: any[] = [];
    fit = jest.fn();
    setOptions = jest.fn();
    destroy = jest.fn();
    stabilize = jest.fn();
    focus = jest.fn();
    constructor(container: HTMLElement, public data: any, public options: any) {
      this.body = { container };
      const frame = document.createElement('div');
      frame.className = 'vis-network';
      frame.tabIndex = 0;
      container.appendChild(frame);
      mockNetworks.push(this);
    }
    on(event: string, fn: Handler) {
      (this.handlers[event] = this.handlers[event] || []).push(fn);
    }
    emit(event: string, params?: any) {
      (this.handlers[event] || []).forEach((fn) => fn(params));
    }
    getPositions(ids: any[] = []) {
      const result: Record<string, { x: number; y: number }> = {};
      ids.forEach((id) => (result[id] = { x: 100, y: 50 }));
      return result;
    }
    getScale() {
      return this.scale;
    }
    selectNodes(ids: any[]) {
      this.selected = ids;
    }
    getSelectedNodes() {
      return this.selected;
    }
    unselectAll() {
      this.selected = [];
    }
  }
  return { DataSet, Network };
});

import GraphPlugin from '../src/GraphPlugin';
import { getDefaultConfig } from '../src/config';
import { saveSettings, DEFAULT_SETTINGS } from '../src/settings';

class MockResizeObserver {
  observe() {}
  disconnect() {}
}
(global as any).ResizeObserver = MockResizeObserver;

const EX = 'http://example.org/';
const RDFS_LABEL = 'http://www.w3.org/2000/01/rdf-schema#label';
const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';

const bindings = [
  { subject: { value: `${EX}a`, type: 'uri' }, predicate: { value: `${EX}next`, type: 'uri' }, object: { value: `${EX}b`, type: 'uri' } },
  { subject: { value: `${EX}a`, type: 'uri' }, predicate: { value: RDF_TYPE, type: 'uri' }, object: { value: `${EX}Station`, type: 'uri' } },
  { subject: { value: `${EX}a`, type: 'uri' }, predicate: { value: RDFS_LABEL, type: 'uri' }, object: { value: 'Alpha', type: 'literal' } },
];

function makeYasr(extra: Record<string, any> = {}) {
  const resultsEl = document.createElement('div');
  document.body.appendChild(resultsEl);
  return {
    results: { getBindings: () => bindings },
    resultsEl,
    getPrefixes: () => ({ ex: EX }),
    executeQuery: jest.fn().mockResolvedValue({ data: '' }),
    ...extra,
  } as any;
}

function lastNetwork() {
  return mockNetworks[mockNetworks.length - 1];
}

function nodeByValue(plugin: any, value: string) {
  return plugin.nodesDataSet.get().find((n: any) => n.fullValue === value);
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

beforeEach(() => {
  document.body.innerHTML = '';
  document.documentElement.removeAttribute('data-theme');
  localStorage.clear();
  mockNetworks.length = 0;
  GraphPlugin.defaults = getDefaultConfig();
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('theme switch (#61)', () => {
  it('updates colours in place and keeps positions, pinned nodes and the node set', () => {
    const yasr = makeYasr();
    const plugin: any = new GraphPlugin(yasr);
    plugin.draw();
    const a = nodeByValue(plugin, `${EX}a`);
    plugin.nodesDataSet.update({ id: a.id, x: 12, y: 34, fixed: { x: true, y: true } });
    const ids = plugin.nodesDataSet.getIds();
    const clear = jest.spyOn(plugin.nodesDataSet, 'clear');

    plugin.applyTheme('dark');

    expect(clear).not.toHaveBeenCalled();
    expect(plugin.nodesDataSet.getIds()).toEqual(ids);
    const after = plugin.nodesDataSet.get(a.id);
    expect(after).toMatchObject({ x: 12, y: 34, fixed: { x: true, y: true } });
    expect(after.color.background).toBe('#5aa8f2');
    // Only colour options, no physics: the layout is not restarted
    const options = lastNetwork().setOptions.mock.calls.pop()[0];
    expect(options.physics).toBeUndefined();
    expect(options.nodes.font.size).toBeUndefined();
  });
});

describe('labels when zoomed out (#62)', () => {
  it('grows the label font and edge width when zoomed out and shrinks them back', () => {
    const plugin: any = new GraphPlugin(makeYasr());
    plugin.draw();
    const network = lastNetwork();
    network.scale = 0.4;
    network.emit('afterDrawing');
    expect(network.setOptions).toHaveBeenLastCalledWith({ nodes: { font: { size: 25 } }, edges: { width: 3 } });
    network.scale = 0.1;
    network.emit('afterDrawing');
    expect(network.setOptions).toHaveBeenLastCalledWith({ nodes: { font: { size: 42 } }, edges: { width: 6 } });
    network.scale = 2;
    network.emit('afterDrawing');
    expect(network.setOptions).toHaveBeenLastCalledWith({ nodes: { font: { size: 14 } }, edges: { width: 1.5 } });
    const calls = network.setOptions.mock.calls.length;
    network.emit('afterDrawing');
    expect(network.setOptions.mock.calls.length).toBe(calls);
  });

  it('fits only after the first stabilization', () => {
    const plugin: any = new GraphPlugin(makeYasr());
    plugin.draw();
    const network = lastNetwork();
    network.emit('stabilizationIterationsDone');
    network.emit('stabilizationIterationsDone');
    expect(network.fit).toHaveBeenCalledTimes(1);
  });
});

describe('node expansion (#63, #64)', () => {
  const describeTurtle = `<${EX}b> <${EX}next> <${EX}c> . <${EX}b> <${EX}next> <${EX}d> .`;
  const labelTurtle =
    `<${EX}c> <${RDFS_LABEL}> "Charlie" . <${EX}c> <${RDF_TYPE}> <${EX}Station> . <${EX}d> <${RDF_TYPE}> <${EX}Unknown> .`;

  it('fetches labels of new resources, marks the node, settles the layout and announces it', async () => {
    const executeQuery = jest
      .fn()
      .mockResolvedValueOnce({ data: describeTurtle })
      .mockResolvedValueOnce({ data: labelTurtle });
    const yasr = makeYasr({ executeQuery });
    const plugin: any = new GraphPlugin(yasr);
    plugin.draw();
    const b = nodeByValue(plugin, `${EX}b`);

    lastNetwork().emit('doubleClick', { nodes: [b.id], edges: [], event: { srcEvent: {} } });
    expect(yasr.resultsEl.querySelector('.yasgui-graph-loading')?.textContent).toContain('Expanding');
    await flush();
    await flush();

    expect(executeQuery).toHaveBeenCalledTimes(2);
    const labelQuery: string = executeQuery.mock.calls[1][0];
    expect(labelQuery).toContain(`<${EX}c>`);
    expect(labelQuery).toContain(`<${EX}d>`);
    expect(labelQuery).not.toContain(`VALUES ?s { <${EX}a>`);

    expect(nodeByValue(plugin, `${EX}c`).label).toBe('Charlie');
    // The type of a known class is kept, an unknown class is not added
    expect(plugin.triples.some((t: any) => t.subject === `${EX}c` && t.object.value === `${EX}Station`)).toBe(true);
    expect(nodeByValue(plugin, `${EX}Unknown`)).toBeUndefined();

    const marked = plugin.nodesDataSet.get(b.id);
    expect(marked.borderWidth).toBe(3);
    expect(marked.color.border).toBe('#000000');
    expect(lastNetwork().stabilize).toHaveBeenCalled();
    expect(yasr.resultsEl.querySelector('.yasgui-graph-loading')).toBeNull();
    expect(yasr.resultsEl.querySelector('[role="status"]')?.textContent).toMatch(/^Expanded ex:b: 2 new nodes/);

    // The marker survives a theme switch
    plugin.applyTheme('dark');
    expect(plugin.nodesDataSet.get(b.id).borderWidth).toBe(3);
  });

  it('sends the DESCRIBE straight to the endpoint in legacy yasgui (no executeQuery)', async () => {
    const fetchMock = jest.fn().mockResolvedValue({ ok: true, status: 200, text: () => Promise.resolve(describeTurtle) });
    (global as any).fetch = fetchMock;
    const yasr = makeYasr({
      executeQuery: undefined,
      config: { getPlainQueryLinkToEndpoint: () => 'https://example.org/sparql?query=CONSTRUCT' },
    });
    const plugin: any = new GraphPlugin(yasr);
    plugin.draw();
    const b = nodeByValue(plugin, `${EX}b`);
    lastNetwork().emit('doubleClick', { nodes: [b.id], edges: [], event: { srcEvent: {} } });
    await flush();
    await flush();

    expect(fetchMock).toHaveBeenCalled();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://example.org/sparql');
    expect(init.method).toBe('POST');
    expect(decodeURIComponent(String(init.body).replace(/\+/g, ' '))).toContain(`DESCRIBE <${EX}b>`);
    expect(nodeByValue(plugin, `${EX}c`)).toBeDefined();
    delete (global as any).fetch;
  });

  it('does nothing without executeQuery and without an endpoint', async () => {
    const yasr = makeYasr({ executeQuery: undefined });
    const plugin: any = new GraphPlugin(yasr);
    plugin.draw();
    const b = nodeByValue(plugin, `${EX}b`);
    lastNetwork().emit('doubleClick', { nodes: [b.id], edges: [], event: { srcEvent: {} } });
    await flush();
    expect(yasr.resultsEl.querySelector('[role="status"]')?.textContent).toBe('Expanding is not available here');
  });
});

describe('keyboard and screen readers (#65)', () => {
  it('names the canvas and lets the keyboard select and expand nodes', async () => {
    const executeQuery = jest.fn().mockResolvedValue({ data: '' });
    const yasr = makeYasr({ executeQuery });
    const plugin: any = new GraphPlugin(yasr);
    plugin.draw();
    const frame = yasr.resultsEl.querySelector('.vis-network') as HTMLElement;
    expect(frame.getAttribute('role')).toBe('application');
    expect(frame.getAttribute('aria-label')).toBe('Graph of 3 nodes and 2 edges');
    const help = document.getElementById(frame.getAttribute('aria-describedby')!);
    expect(help?.textContent).toContain('Table view');

    frame.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', bubbles: true }));
    const network = lastNetwork();
    expect(network.selected).toEqual([nodeByValue(plugin, `${EX}a`).id]);
    expect(network.focus).toHaveBeenCalled();
    expect(yasr.resultsEl.querySelector('[role="status"]')?.textContent).toBe('Alpha, resource, 2 connections, 1 of 3');

    frame.dispatchEvent(new KeyboardEvent('keydown', { key: 'N', shiftKey: true, bubbles: true }));
    expect(network.selected).toEqual([plugin.nodesDataSet.getIds()[2]]);

    network.selected = [nodeByValue(plugin, `${EX}b`).id];
    frame.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await flush();
    expect(executeQuery).toHaveBeenCalledWith(`DESCRIBE <${EX}b>`, expect.anything());

    frame.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(network.selected).toEqual([]);
  });

  it('turns on vis-network keyboard navigation', () => {
    const plugin: any = new GraphPlugin(makeYasr());
    plugin.draw();
    expect(lastNetwork().options.interaction.keyboard).toMatchObject({ enabled: true, bindToWindow: false });
    expect(lastNetwork().options.clickToUse).toBe(false);
  });

  it('labels the settings selects, moves focus into the panel and back on Escape', () => {
    saveSettings({ ...DEFAULT_SETTINGS });
    const yasr = makeYasr();
    const plugin: any = new GraphPlugin(yasr);
    plugin.draw();
    const button = yasr.resultsEl.querySelector('.yasgui-graph-settings-button') as HTMLButtonElement;
    button.click();
    const panel = yasr.resultsEl.querySelector('.yasgui-graph-settings-panel') as HTMLElement;
    const selects = Array.from(panel.querySelectorAll('select'));
    expect(selects.length).toBe(5);
    selects.forEach((select) => {
      const label = select.closest('label');
      expect(label?.textContent?.replace(select.textContent || '', '').trim()).not.toBe('');
    });
    expect(panel.contains(document.activeElement)).toBe(true);

    // A setting change redraws and keeps focus on the same control
    const size = selects.find((s) => s.dataset.graphSetting === 'Node size')!;
    size.focus();
    size.value = 'large';
    size.dispatchEvent(new Event('change'));
    expect((document.activeElement as HTMLElement).dataset.graphSetting).toBe('Node size');

    const reopened = yasr.resultsEl.querySelector('.yasgui-graph-settings-panel') as HTMLElement;
    reopened.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(yasr.resultsEl.querySelector('.yasgui-graph-settings-panel')).toBeNull();
    expect(document.activeElement).toBe(plugin.settingsButton);
  });
});
