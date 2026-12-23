import { useEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import Editor, { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import EditorWorker from '../node_modules/monaco-editor/esm/vs/editor/editor.worker.js?worker';
import { Activity, Braces, Check, ChevronDown, ChevronUp, Gauge, GitBranch, Network, Settings, PanelBottom, PanelsTopLeft, Play, RotateCw, SquareTerminal, Trash2, X } from 'lucide-react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { open } from '@tauri-apps/plugin-dialog';
import { create } from 'zustand';
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import { appendSnapshot, callTree, changedCollectionIndices, changedGraphEdges, changedMatrixCells, changedNames, changedSequenceIndices, displayScalar, executionActivity, isSequence, visualizationCandidates, type CallTreeNode, type InferredGraph, type Snapshot, type Variable } from './trace';
import { analyzeRuntimePatterns } from './patterns';
import { DEFAULT_CUSTOM_COLORS, THEME_PRESETS, deriveTheme, loadAppearance, saveAppearance, type ThemeBase } from './themes';
import './style.css';
import '@xterm/xterm/css/xterm.css';

(self as Window & { MonacoEnvironment?: { getWorker: () => Worker } }).MonacoEnvironment = { getWorker: () => new EditorWorker() };
loader.config({ monaco });
const windowsBuild = navigator.userAgent.includes('Windows');

type Language = 'python' | 'cpp' | 'rust';
type DebugLanguage = 'cpp' | 'rust';
type State = {
  source: string; language: Language; sources: Record<Language, string>; breakpoints: Record<Language, Breakpoint[]>; adapter: string; current: Snapshot | null; history: Snapshot[];
  cursor: number; output: string; error: string; busy: boolean;
  setSource: (source: string) => void; setLanguage: (language: Language) => void; toggleBreakpoint: (line: number) => void; updateBreakpoint: (line: number, patch: Partial<Breakpoint>) => void; removeBreakpoint: (line: number) => void; verifyBreakpoints: (language: DebugLanguage, verified: Snapshot['breakpoints']) => void; setAdapter: (adapter: string) => void;
  beginRun: () => void; setResult: (snapshot: Snapshot) => void; setTrace: (snapshots: Snapshot[]) => void; setCursor: (cursor: number) => void;
  setError: (error: string) => void; setBusy: (busy: boolean) => void;
};
type Breakpoint = { line: number; condition: string; enabled: boolean; verified?: boolean; verificationMessage?: string };
type WorkspaceTab = 'overview' | 'structures' | 'variables' | 'calls';
type DockTab = 'output' | 'terminal';
type AiModel = { id: string; name: string; size: string; license: string; source: string; installed: boolean; resumable_bytes: number };
type AiDownloadState = { id:string; done:number; total:number; cancelled:boolean; finished:boolean; error?:string };
type AiRecognition = { origin?: string; algorithm: string; variant: string; data_structure: string; visualization: string; alternatives: string[] };
type Flowchart = { nodes:Array<{id:number;line:number;label:string;kind:string}>; edges:Array<{from:number;to:number;label?:string|null}> };
type ApiProvider = 'openai' | 'anthropic' | 'deepseek' | 'qwen';
const API_DEFAULTS: Record<ApiProvider,{label:string;model:string}> = {
  openai:{label:'OpenAI',model:'gpt-6-luna'}, anthropic:{label:'Anthropic · Claude',model:'claude-haiku-5-5'},
  deepseek:{label:'DeepSeek',model:'deepseek-flash'}, qwen:{label:'Qwen · Alibaba Cloud',model:'qwen-plus-latest'},
};
const QWEN_ENDPOINT_DEFAULT = 'https://dashscope.aliyuncs.com/compatible-mode/v1';
function DownloadProgressBar({ done, total, label }: { done:number; total:number; label:string }) {
  const percent=total?Math.min(100,Math.floor(done/total*100)):undefined;
  return <div className="ai-progress-track" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}><span className={total?'':'indeterminate'} style={total?{width:`${Math.min(100,done/total*100)}%`}:undefined}/></div>;
}
function DownloadStatus({ download, name }: { download:AiDownloadState; name:string }) {
  const loaded=(download.done/1024/1024).toFixed(1);
  const total=(download.total/1024/1024).toFixed(1);
  return <div className="ai-download" role="status"><span>{download.cancelled?'Приостановка…':`Загрузка ${name} · ${download.total?`${Math.floor(download.done/download.total*100)}% · ${loaded} / ${total} MiB`:`${loaded} MiB`}`}</span><DownloadProgressBar done={download.done} total={download.total} label={`Загрузка ${name}`}/></div>;
}
const PLAYBACK_SPEEDS = [
  { label: '×1', milliseconds: 1000, detail: '1 шаг в секунду' },
  { label: '×2', milliseconds: 500, detail: '2 шага в секунду' },
  { label: '×4', milliseconds: 250, detail: '4 шага в секунду' },
  { label: '×6', milliseconds: 167, detail: '6 шагов в секунду' },
  { label: '×10', milliseconds: 100, detail: '10 шагов в секунду' },
  { label: '×15', milliseconds: 67, detail: '15 шагов в секунду' },
];
type WorkspaceLayout = {
  editorRatio: number;
  dockHeight: number;
  dockVisible: boolean;
  dockCollapsed: boolean;
  dockTab: DockTab;
  workspaceTab: WorkspaceTab;
  openWorkspaceTabs: WorkspaceTab[];
};

const WORKSPACE_LAYOUT_KEY = 'algo-view.workspace-layout.v1';
const DEFAULT_WORKSPACE_LAYOUT: WorkspaceLayout = {
  editorRatio: 0.7,
  dockHeight: 160,
  dockVisible: true,
  dockCollapsed: false,
  dockTab: 'output',
  workspaceTab: 'overview',
  openWorkspaceTabs: ['overview', 'structures', 'variables', 'calls'],
};

function loadWorkspaceLayout(): WorkspaceLayout {
  try {
    const saved = JSON.parse(localStorage.getItem(WORKSPACE_LAYOUT_KEY) ?? 'null') as Partial<WorkspaceLayout> | null;
    if (!saved) return DEFAULT_WORKSPACE_LAYOUT;
    return {
      editorRatio: typeof saved.editorRatio === 'number' ? Math.min(0.8, Math.max(0.4, saved.editorRatio)) : DEFAULT_WORKSPACE_LAYOUT.editorRatio,
      dockHeight: typeof saved.dockHeight === 'number' ? Math.min(500, Math.max(112, saved.dockHeight)) : DEFAULT_WORKSPACE_LAYOUT.dockHeight,
      dockVisible: typeof saved.dockVisible === 'boolean' ? saved.dockVisible : DEFAULT_WORKSPACE_LAYOUT.dockVisible,
      dockCollapsed: typeof saved.dockCollapsed === 'boolean' ? saved.dockCollapsed : DEFAULT_WORKSPACE_LAYOUT.dockCollapsed,
      dockTab: saved.dockTab === 'terminal' ? 'terminal' : 'output',
      workspaceTab: ['overview', 'structures', 'variables', 'calls'].includes(saved.workspaceTab ?? '') ? saved.workspaceTab as WorkspaceTab : DEFAULT_WORKSPACE_LAYOUT.workspaceTab,
      openWorkspaceTabs: Array.isArray(saved.openWorkspaceTabs)
        ? saved.openWorkspaceTabs.filter((tab): tab is WorkspaceTab => ['overview', 'structures', 'variables', 'calls'].includes(tab))
        : DEFAULT_WORKSPACE_LAYOUT.openWorkspaceTabs,
    };
  } catch {
    return DEFAULT_WORKSPACE_LAYOUT;
  }
}

function remapBreakpointsForEdit(previous: string, next: string, breakpoints: Breakpoint[]): Breakpoint[] {
  const before = previous.split('\n');
  const after = next.split('\n');
  if (before.length === after.length) return breakpoints;
  let prefix = 0;
  while (prefix < before.length && prefix < after.length && before[prefix] === after[prefix]) prefix++;
  let suffix = 0;
  while (suffix < before.length - prefix && suffix < after.length - prefix && before[before.length - 1 - suffix] === after[after.length - 1 - suffix]) suffix++;
  const oldChangedEnd = before.length - suffix;
  const delta = after.length - before.length;
  return breakpoints.flatMap((breakpoint) => {
    if (breakpoint.line <= prefix) return [breakpoint];
    if (breakpoint.line > oldChangedEnd) return [{ ...breakpoint, line: breakpoint.line + delta }];
    return [];
  }).sort((a, b) => a.line - b.line);
}
const useApp = create<State>((set) => ({
  source: '',
  language: 'python',
  sources: { python: '', cpp: '', rust: '' },
  breakpoints: { python: [], cpp: [], rust: [] }, adapter: 'Проверка среды…', current: null, history: [], cursor: 0, output: '', error: '', busy: false,
  setSource: (source) => set((state) => ({ source, sources: { ...state.sources, [state.language]: source }, breakpoints: { ...state.breakpoints, [state.language]: remapBreakpointsForEdit(state.source, source, state.breakpoints[state.language]) } })),
  setLanguage: (language) => set((state) => ({ language, source: state.sources[language], current: null, history: [], cursor: 0, output: '', error: '', adapter: 'Проверка среды…' })),
  toggleBreakpoint: (line) => set((state) => ({ breakpoints: { ...state.breakpoints, [state.language]: state.breakpoints[state.language].some((bp) => bp.line === line) ? state.breakpoints[state.language].filter((bp) => bp.line !== line) : [...state.breakpoints[state.language], { line, condition: '', enabled: true }].sort((a, b) => a.line - b.line) } })),
  updateBreakpoint: (line, patch) => set((state) => ({ breakpoints: { ...state.breakpoints, [state.language]: state.breakpoints[state.language].map((bp) => bp.line === line ? { ...bp, ...patch, verified: undefined, verificationMessage: undefined } : bp) } })),
  removeBreakpoint: (line) => set((state) => ({ breakpoints: { ...state.breakpoints, [state.language]: state.breakpoints[state.language].filter((bp) => bp.line !== line) } })),
  verifyBreakpoints: (language, verified) => set((state) => ({ breakpoints: { ...state.breakpoints, [language]: state.breakpoints[language].map((bp) => { const result = verified?.find((item) => item.line === bp.line); return result ? { ...bp, verified: result.verified, verificationMessage: result.message } : { ...bp, verified: undefined, verificationMessage: undefined }; }) } })),
  setAdapter: (adapter) => set({ adapter }),
  beginRun: () => set({ current: null, history: [], cursor: 0, output: '', error: '' }),
  setResult: (snapshot) => set((state) => {
    const history = appendSnapshot(state.history, snapshot);
    return { current: snapshot, history, cursor: Math.max(0, history.length - 1), output: state.output + (snapshot.output ?? ''), error: '' };
  }),
  setTrace: (snapshots) => set({ current: snapshots.at(-1) ?? null, history: snapshots, cursor: Math.max(0, snapshots.length - (snapshots.at(-1)?.status === 'terminated' ? 2 : 1)), output: snapshots.map((snapshot) => snapshot.output ?? '').join(''), error: '' }),
  setCursor: (cursor) => set((state) => ({ cursor: Math.min(Math.max(0, cursor), Math.max(0, state.history.length - 1)) })),
  setError: (error) => set({ error }), setBusy: (busy) => set({ busy }),
}));

function VariableView({ variable, changed, depth = 0 }: { variable: Variable; changed: boolean; depth?: number }) {
  const children = variable.children ?? [];
  const sequence = isSequence(variable);
  return <article className={`variable-card ${changed ? 'changed' : ''}`}>
    <div className="variable-head"><strong>{variable.name}</strong><span>{variable.type ?? ''}</span><code>{children.length ? `${children.length} элементов` : variable.value}</code></div>
    {sequence && <div className="sequence-summary">{children.slice(0, 12).map((child) => <code key={child.name}>{child.value}</code>)}{children.length > 12 && <small>+{children.length - 12}</small>}</div>}
    {!sequence && children.length > 0 && depth < 5 && <div className="children">{children.map((child) => <VariableView key={child.name} variable={child} changed={false} depth={depth + 1}/>)}</div>}
    {variable.referenceTo && <div className="truncation-note">Повторная ссылка на тот же объект в этом снимке.</div>}
    {variable.childrenTruncated && <div className="truncation-note">Снимок ограничен{variable.childrenOmitted ? `: ещё ${variable.childrenOmitted} элементов` : ''}.</div>}
    {!sequence && children.length > 0 && depth >= 5 && <div className="truncation-note">Вложенное содержимое свёрнуто.</div>}
  </article>;
}

function ArrayVisualization({ variable, values, changed, positions = [] }: { variable: Variable; values: number[]; changed: Set<number>; positions?: Array<{ name: string; index: number }> }) {
  const max = Math.max(1, ...values.map(Math.abs));
  const signed = values.some((value) => value < 0);
  return <article className="viz-card array-viz">
    <div className="viz-title"><div><strong>{variable.name}</strong><span>Числовая последовательность</span></div><small>{values.length} знач.</small></div>
    <div className="viz-bars" role="img" aria-label={`Столбчатая диаграмма ${variable.name}`}>
      {values.map((value, index) => <div className={`viz-bar-item ${changed.has(index) ? 'touched' : ''}`} key={index}>
        <div className={`viz-bar-track ${signed ? 'signed' : ''}`}><div className={`viz-bar ${value < 0 ? 'negative' : ''}`} style={{ height: value === 0 ? '0%' : `${Math.max(1, Math.abs(value) / max * (signed ? 48 : 100))}%` }}/></div>
        <code>{Number.isInteger(value) ? value : value.toPrecision(3)}</code><small>{index}{positions.filter((position) => position.index === index).map((position) => <em key={position.name}>{position.name}</em>)}</small>
      </div>)}
    </div>
    <div className="viz-caption">{variable.childrenTruncated ? `Снимок содержит только часть массива${variable.childrenOmitted ? `; скрыто элементов: ${variable.childrenOmitted}` : ''}. ` : ''}{positions.length > 0 ? `Возможные индексы по именам переменных: ${positions.map((position) => `${position.name}=${position.index}`).join(', ')}. ` : ''}{changed.size > 0 ? `Изменились позиции: ${[...changed].map((index) => index + 1).join(', ')}` : 'Выберите соседний шаг на шкале, чтобы сравнить изменения.'}</div>
  </article>;
}

function collectionLabels(variable: Variable | undefined): string[] {
  if (!variable) return [];
  return (variable.children ?? []).map(displayScalar).filter((value): value is string => value !== undefined);
}

function graphTraversalState(snapshot: Snapshot | null, graph: InferredGraph, previous?: Snapshot): {visited:Set<string>;frontier:Set<string>; newlyVisited:Set<string>;active?:string;traversalLabel?:string;matchedBy?:string} {
  const variables = snapshot?.variables ?? [];
  const visitedVariable = variables.find((variable) => /^(visited|seen|explored|discovered)$/i.test(variable.name.replace(/^['"]|['"]$/g, '')));
  const frontierVariable = variables.find((variable) => /^(queue|stack|frontier|worklist|pending)$/i.test(variable.name.replace(/^['"]|['"]$/g, '')));
  const validNodes = new Set(graph.nodes);
  const flags = visitedVariable?.children ?? [];
  const labels = flags.length && flags.every(item => /^(true|false)$/i.test(item.value))
    ? flags.flatMap((item,i) => /^true$/i.test(item.value) ? [visitedVariable?.type==='dict' ? item.name.replace(/^['"]|['"]$/g,'') : String(i)] : [])
    : collectionLabels(visitedVariable);
  const visited = new Set(labels.filter(value => validNodes.has(value)));
  const scalar = (pattern:RegExp) => {
    const variable=variables.find(v=>pattern.test(v.name));
    return variable && displayScalar(variable);
  };
  const from=scalar(/^(current|node|vertex|v|u)$/i);
  const to=scalar(/^(neighbor|neighbour|n|next_vertex)$/i);
  const frontier = new Set(collectionLabels(frontierVariable).filter((value) => validNodes.has(value)));
  const prior: {visited:Set<string>;frontier:Set<string>}|undefined = previous && graphTraversalState(previous, graph);
  const newlyVisited:Set<string>=new Set(prior ? [...visited].filter(node=>!prior.visited.has(node)) : []);
  const active:string|undefined=from && to && visitedVariable && (newlyVisited.has(to) || (!!prior && frontier.has(to) && !prior.frontier.has(to))) ? JSON.stringify([from,to]) : undefined;

  const frontierName = frontierVariable?.name.toLowerCase() ?? '';
  const traversalLabel = /stack/.test(frontierName) ? 'DFS-подобный обход' : /queue/.test(frontierName) ? 'BFS-подобный обход' : undefined;
  return { newlyVisited, active, visited, frontier, traversalLabel, matchedBy: visitedVariable?.name };
}

function GraphVisualization({ graph, index, newlyVisited, activeEdge, changedEdges = new Set<string>(), matchingNodes = new Set<string>(), matchedBy = [], nodeDetails = new Map<string, string>(), visitedNodes = new Set<string>(), frontierNodes = new Set<string>(), traversalLabel }: { graph: InferredGraph; index: number; newlyVisited?:Set<string>; activeEdge?:string; changedEdges?: Set<string>; matchingNodes?: Set<string>; matchedBy?: string[]; nodeDetails?: Map<string, string>; visitedNodes?: Set<string>; frontierNodes?: Set<string>; traversalLabel?: string }) {
  const visibleNodes = graph.nodes.slice(0, 64);
  const allEdges = graph.directed ? graph.edges : graph.edges.filter((edge, edgeIndex, edges) => {
    const reverse = edges.findIndex((candidate, candidateIndex) => candidateIndex !== edgeIndex && candidate.from === edge.to && candidate.to === edge.from && candidate.weight === edge.weight);
    return reverse < 0 || edge.from.localeCompare(edge.to) <= 0;
  });
  const visibleEdges = allEdges.filter((edge) => visibleNodes.includes(edge.from) && visibleNodes.includes(edge.to)).slice(0, 100);
  const edgeGroups = new Map<string, number[]>();
  visibleEdges.forEach((edge, edgeIndex) => {
    const pair = graph.directed ? `${edge.from}\0${edge.to}` : [edge.from, edge.to].sort().join('\0');
    const key = `${pair}\0${edge.weight ?? ''}`;
    edgeGroups.set(key, [...(edgeGroups.get(key) ?? []), edgeIndex]);
  });
  const grid = visibleNodes.length > 16 && !graph.layout;
  const columns = Math.ceil(Math.sqrt(visibleNodes.length));
  let width = grid ? Math.max(460, columns * 76) : 460;
  let height = grid ? Math.max(300, Math.ceil(visibleNodes.length / columns) * 76) : 300;
  const centerX = width / 2;
  const centerY = height / 2;
  const radius = Math.max(62, Math.min(100, 34 + visibleNodes.length * 4));
  const positions = new Map<string, { x: number; y: number }>(visibleNodes.map((node, i): [string, { x: number; y: number }] => {
    if (grid) return [node, { x: (i % columns) * 76 + 38, y: Math.floor(i / columns) * 76 + 38 }];
    const angle = -Math.PI / 2 + i * Math.PI * 2 / visibleNodes.length;
    return [node, { x: centerX + radius * Math.cos(angle), y: centerY + radius * Math.sin(angle) }];
  }));
  if (graph.layout === 'list') {
    width = Math.max(460, visibleNodes.length * 96 + 50);
    const incoming = new Set(visibleEdges.map((edge) => edge.to));
    const start = visibleNodes.find((node) => !incoming.has(node)) ?? visibleNodes[0];
    const ordered = [start];
    while (ordered.length < visibleNodes.length) {
      const next = visibleEdges.find((edge) => edge.from === ordered.at(-1) && !ordered.includes(edge.to))?.to;
      if (!next) break;
      ordered.push(next);
    }
    ordered.forEach((node, i) => positions.set(node, { x: 45 + i * 96, y: 145 }));
  } else if (graph.layout === 'tree') {
    const incoming = new Set(visibleEdges.map((edge) => edge.to));
    const root = visibleNodes.find((node) => !incoming.has(node)) ?? visibleNodes[0];
    const levels = new Map<string, number>([[root, 0]]);
    const queue = [root];
    for (const node of queue) for (const edge of visibleEdges.filter((item) => item.from === node)) {
      if (!levels.has(edge.to)) { levels.set(edge.to, (levels.get(node) ?? 0) + 1); queue.push(edge.to); }
    }
    const maxDepth = Math.max(0, ...levels.values());
    height = Math.max(300, (maxDepth + 1) * 92 + 35);
    for (let depth = 0; depth <= maxDepth; depth++) {
      const row = visibleNodes.filter((node) => levels.get(node) === depth);
      row.forEach((node, i) => positions.set(node, { x: (i + 1) * width / (row.length + 1), y: 42 + depth * 92 }));
    }
  }
  const markerId = `arrow-${index}`;
  const sourceLabel = graph.source === 'object-references' ? (graph.layout === 'tree' ? 'дерево ссылок объектов' : graph.layout === 'list' ? 'связанный список объектов' : 'ссылки между объектами') : graph.source === 'adjacency' ? 'список смежности' : graph.source === 'matrix' ? 'матрица смежности' : graph.source === 'records' ? 'связи из полей объектов' : 'список рёбер';
  return <article className="viz-card graph-viz">
    <div className="viz-title"><div><strong>{graph.name}</strong><span>Граф · {sourceLabel}</span></div><small>{visibleNodes.length}{visibleNodes.length < graph.nodes.length ? `/${graph.nodes.length}` : ''} вершин · {visibleEdges.length}{visibleEdges.length < graph.edges.length ? `/${graph.edges.length}` : ''} рёбер</small></div>
    <div className="graph-scroll"><svg className="graph-canvas" style={{ minWidth: width }} viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Граф ${graph.name}`}>
      <defs><marker id={markerId} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#78badf"/></marker></defs>
      {visibleEdges.map((edge, edgeIndex) => {
        const from = positions.get(edge.from)!;
        const to = positions.get(edge.to)!;
        const groupKey = `${graph.directed ? `${edge.from}\0${edge.to}` : [edge.from, edge.to].sort().join('\0')}\0${edge.weight ?? ''}`;
        const group = edgeGroups.get(groupKey) ?? [edgeIndex];
        const parallelIndex = group.indexOf(edgeIndex);
        const curveOffset = group.length > 1 ? (parallelIndex - (group.length - 1) / 2) * 24 : 0;
        const selfEdge = edge.from === edge.to;
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const distance = Math.hypot(dx, dy) || 1;
        const normalX = -dy / distance;
        const normalY = dx / distance;
        const canonicalForward = edge.from.localeCompare(edge.to) <= 0;
        const controlOffset = graph.directed && group.length === 1 && visibleEdges.some((candidate) => candidate.from === edge.to && candidate.to === edge.from)
          ? (canonicalForward ? 15 : -15)
          : curveOffset;
        const controlX = (from.x + to.x) / 2 + normalX * controlOffset;
        const controlY = (from.y + to.y) / 2 + normalY * controlOffset;
        const startLength = Math.hypot(controlX - from.x, controlY - from.y) || 1;
        const endLength = Math.hypot(to.x - controlX, to.y - controlY) || 1;
        const startX = from.x + (controlX - from.x) / startLength * 21;
        const startY = from.y + (controlY - from.y) / startLength * 21;
        const endX = to.x - (to.x - controlX) / endLength * 23;
        const endY = to.y - (to.y - controlY) / endLength * 23;
        const middleX = (startX + 2 * controlX + endX) / 4;
        const middleY = (startY + 2 * controlY + endY) / 4;
        const active = activeEdge === JSON.stringify([edge.from,edge.to]);
        const isChanged = changedEdges.has(JSON.stringify([edge.from, edge.to, edge.weight ?? '']));
        return <g key={`${edge.from}-${edge.to}-${edgeIndex}`}>
          {selfEdge
            ? <path className={`graph-edge ${active ? "edge-current" : ""} ${isChanged ? 'graph-edge-changed' : ''}`} d={`M ${from.x - 8} ${from.y - 17} C ${from.x - 42} ${from.y - 60}, ${from.x + 42} ${from.y - 60}, ${from.x + 8} ${from.y - 17}`} markerEnd={graph.directed ? `url(#${markerId})` : undefined}/>
            : group.length > 1 || controlOffset !== 0
              ? <path className={`graph-edge ${active ? "edge-current" : ""} ${isChanged ? 'graph-edge-changed' : ''}`} d={`M ${startX} ${startY} Q ${controlX} ${controlY} ${endX} ${endY}`} markerEnd={graph.directed ? `url(#${markerId})` : undefined}/>
              : <line className={`graph-edge ${active ? "edge-current" : ""} ${isChanged ? 'graph-edge-changed' : ''}`} x1={startX} y1={startY} x2={endX} y2={endY} markerEnd={graph.directed ? `url(#${markerId})` : undefined}/>}
          {edge.weight !== undefined && <text className="graph-weight" x={middleX} y={middleY - 5}>{edge.weight}</text>}
        </g>;
      })}
      {visibleNodes.map((node) => {
        const point = positions.get(node)!;
        const visited = visitedNodes.has(node);
        const frontier = frontierNodes.has(node);
        return <g key={node} className={`graph-node ${matchingNodes.has(node) ? 'graph-node-matched' : ''} ${visited ? 'graph-node-visited' : ''} ${frontier ? 'graph-node-frontier' : ''}`}>
          <circle cx={point.x} cy={point.y} r="19"/>
          <text x={point.x} y={point.y + 4}>{node.length > 13 ? `${node.slice(0, 12)}…` : node}</text>
          {nodeDetails.has(node) && <text className="graph-node-detail" x={point.x} y={point.y + 33}>{nodeDetails.get(node)}</text>}
          {visited && <text className="graph-node-state" x={point.x} y={point.y - 26}>{newlyVisited?.has(node)?'только что посещена':'посещена'}</text>}
          {frontier && <text className="graph-node-frontier-label" x={point.x} y={point.y + 31}>в очереди</text>}
        </g>;
      })}
    </svg></div>
    <div className="viz-caption">{graph.truncated || visibleNodes.length < graph.nodes.length || visibleEdges.length < allEdges.length ? 'Показана ограниченная часть графа из-за лимита снимка или масштаба. ' : ''}{changedEdges.size > 0 ? 'Новые рёбра на этом шаге выделены. ' : ''}{visitedNodes.size > 0 ? `Посещённые вершины взяты из ${matchedBy[0] ?? 'снимка'}; значения очереди подсвечены отдельно. ` : ''}{traversalLabel ? `${traversalLabel} определяется по именам структур и остаётся подсказкой. ` : ''}{matchedBy.length > 0 ? `Совпадающие вершины взяты из ${matchedBy.join(', ')}; имена переменных — только подсказка. ` : ''}{nodeDetails.size > 0 ? 'Числа на узлах скопированы из словарей расстояний. ' : ''}Схема выведена из реальных значений снимка; структура может иметь другой смысл.</div>
  </article>;
}

function MatrixVisualization({ variable, values, changed = new Set<string>() }: { variable: Variable; values: number[][]; changed?: Set<string> }) {
  const columns = values[0]?.length ?? 0;
  return <article className="viz-card matrix-viz">
    <div className="viz-title"><div><strong>{variable.name}</strong><span>Числовая матрица</span></div><small>{values.length} × {columns}</small></div>
    <div className="matrix-scroll"><table><tbody>{values.map((row, i) => <tr key={i}><th>{i}</th>{row.map((value, j) => <td className={`${value ? 'matrix-active' : ''} ${changed.has(`${i}:${j}`) ? 'matrix-changed' : ''}`} key={j}>{value}</td>)}</tr>)}</tbody></table></div>
    <div className="viz-caption">Показаны исходные числовые значения; изменившиеся ячейки подсвечены. Квадратную бинарную матрицу можно также читать как граф смежности.</div>
  </article>;
}

function CategoricalVisualization({ variable, values, changed }: { variable: Variable; values: string[]; changed: Set<number> }) {
  return <article className="viz-card categorical-viz"><div className="viz-title"><div><strong>{variable.name}</strong><span>Элементы последовательности</span></div><small>{values.length} шт.</small></div>
    <div className="category-list">{values.slice(0, 64).map((value, index) => <span className={changed.has(index) ? 'category-changed' : ''} key={index}><small>{index}</small>{value}</span>)}</div>
    <div className="viz-caption">Порядок и подписи взяты из текущего снимка исполнения.{variable.childrenTruncated ? ' Показана только захваченная часть.' : ''}</div>
  </article>;
}

function MappingVisualization({ variable, entries }: { variable: Variable; entries: Array<[string, string]> }) {
  return <article className="viz-card mapping-viz"><div className="viz-title"><div><strong>{variable.name}</strong><span>Ключи и значения словаря</span></div><small>{entries.length} пар</small></div>
    <div className="mapping-list">{entries.slice(0, 48).map(([key, value]) => <div key={key}><code>{key}</code><span>→</span><code>{value}</code></div>)}</div>
    <div className="viz-caption">Содержимое показано как пары словаря, без предположений об алгоритмической роли.{variable.childrenTruncated ? ` Снимок ограничен${variable.childrenOmitted ? `; скрыто пар: ${variable.childrenOmitted}` : ''}.` : ''}</div>
  </article>;
}

function HeapVisualization({ variable, values }: { variable: Variable; values: number[] }) {
  const shown = values.slice(0, 31);
  const depth = Math.ceil(Math.log2(shown.length + 1));
  const width = Math.max(460, 2 ** Math.max(0, depth - 1) * 64);
  const height = Math.max(180, depth * 76);
  const point = (index: number) => {
    const level = Math.floor(Math.log2(index + 1));
    const slot = index - (2 ** level - 1);
    const count = 2 ** level;
    return { x: (slot + 0.5) * width / count, y: 36 + level * 70 };
  };
  return <article className="viz-card heap-viz"><div className="viz-title"><div><strong>{variable.name}</strong><span>Массив в форме двоичного дерева</span></div><small>{values.length} знач.</small></div>
    <div className="heap-scroll"><svg className="heap-canvas" viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`Дерево по индексам массива ${variable.name}`}>
      {shown.map((_, index) => index > 0 && <line className="heap-edge" key={`edge-${index}`} x1={point(Math.floor((index - 1) / 2)).x} y1={point(Math.floor((index - 1) / 2)).y + 17} x2={point(index).x} y2={point(index).y - 17}/>)}
      {shown.map((value, index) => <g className="heap-node" key={index}><circle cx={point(index).x} cy={point(index).y} r="16"/><text x={point(index).x} y={point(index).y + 4}>{value}</text><text className="heap-index" x={point(index).x} y={point(index).y + 29}>[{index}]</text></g>)}
    </svg></div><div className="viz-caption">Положение дочерних узлов соответствует индексам 2i+1 и 2i+2. Имя переменной похоже на дерево или кучу; это отображение структуры массива, а не проверка свойства кучи.{values.length > shown.length ? ` Показаны первые ${shown.length} значений.` : ''}{variable.childrenTruncated ? ' В снимке захвачена только часть массива.' : ''}</div>
  </article>;
}

function CallTreeBranch({ node }: { node: CallTreeNode }) {
  return <li><div><strong>{node.name}</strong><span>строка {node.line} · {node.steps} шагов</span></div>{node.children.length > 0 && <ul>{node.children.map((child) => <CallTreeBranch key={child.id} node={child}/>)}</ul>}</li>;
}

function CallTreeVisualization({ history }: { history: Snapshot[] }) {
  const roots = callTree(history);
  if (roots.length === 0) return null;
  return <><h2>КАРТА ВЫЗОВОВ</h2><section className="call-tree-card"><ul>{roots.map((root) => <CallTreeBranch key={root.id} node={root}/>)}</ul><p>Дерево построено по стеку вызовов в записанных строковых событиях.</p></section></>;
}

function FlowchartVisualization({ flow, onLine }: { flow:Flowchart; onLine:(line:number)=>void }) {
  const width=520, row=76, height=Math.max(150,flow.nodes.length*row);
  return <article className="viz-card flowchart-viz"><div className="viz-title"><div><strong>Структура кода</strong><span>Блок-схема из синтаксиса · без значений выполнения</span></div><small>{flow.nodes.length} блоков</small></div><svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label="Блок-схема структуры исходного кода"><defs><marker id="flow-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto"><path d="M 0 0 L 10 5 L 0 10 z" fill="var(--theme-accent)"/></marker></defs>{flow.edges.map((edge,i)=><g key={i}><line x1={width/2} y1={edge.from*row+49} x2={width/2} y2={edge.to*row+5} className="flow-edge" markerEnd="url(#flow-arrow)"/>{edge.label&&<text className="flow-branch-label" x={width/2+10} y={(edge.from+edge.to)*row/2+24}>{edge.label}</text>}</g>)}{flow.nodes.map((node)=><g key={node.id} className={`flow-node ${node.kind}`} role="button" tabIndex={0} aria-label={`Перейти к строке ${node.line}: ${node.label}`} onClick={()=>onLine(node.line)} onKeyDown={(e)=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();onLine(node.line);}}}>{node.kind==='decision'?<polygon points={`260,${node.id*row+2} 415,${node.id*row+29} 260,${node.id*row+56} 105,${node.id*row+29}`}/>:<rect x={105} y={node.id*row+8} width={310} height={42} rx={node.kind==='start'?19:5}/>}<text x={260} y={node.id*row+26}>{node.label.length>48?`${node.label.slice(0,47)}…`:node.label}</text><text className="flow-line" x={260} y={node.id*row+42}>строка {node.line}</text></g>)}</svg><div className="viz-caption">Блоки и переходы вычислены по управляющим конструкциям исходного текста. Для фактического хода используйте запись исполнения.</div></article>;
}

function SnapshotCallStack({snapshot}:{snapshot:Snapshot|null}) {
  return <article className="viz-card snapshot-stack"><div className="viz-title"><div><strong>Стек вызовов</strong><span>Кадры из выбранного снимка отладчика</span></div><small>{snapshot?.frames?.length??0} кадров</small></div>{snapshot?.frames?.length?<ol>{snapshot.frames.map((frame,index)=><li key={`${frame.id}-${index}`}><strong>{frame.name}{snapshot.frames?.slice(0,index).some(f=>f.name===frame.name) && " · рекурсия"}</strong><span>строка {frame.line}</span></li>)}</ol>:<p className="viz-caption">В выбранном снимке отладчик не передал кадры стека.</p>}</article>;
}

function Visualizations({ snapshot, previous, flowchart, recognition, onLine }: { snapshot: Snapshot | null; previous: Snapshot | undefined; flowchart:Flowchart; recognition:AiRecognition|null; onLine:(line:number)=>void }) {
  const candidates = visualizationCandidates(snapshot);
  const indexNames = /^(i|j|k|left|right|low|high|mid|lo|hi|start|end|pivot_index)$/i;
  const positions = (snapshot?.variables ?? []).flatMap((variable) => {
    if (!indexNames.test(variable.name) || variable.children?.length) return [];
    const index = Number(variable.value);
    return Number.isInteger(index) ? [{ name: variable.name, index }] : [];
  });
  const visualizations = candidates.flatMap(({ variable, path, graph, matrix, sequence, categories, mapping, heap }, index) => {
    const name = path.join(' › ');
    const traversal = graph ? graphTraversalState(snapshot, graph, previous) : undefined;
    const graphMatchNames = new Set(['visited', 'seen', 'path', 'frontier', 'queue', 'stack', 'current', 'node', 'vertex', 'target', 'start', 'goal', 'neighbor', 'neighbour', 'source', 'destination', 'u', 'v']);
    const matchingValues = graph ? (snapshot?.variables ?? []).flatMap((item) => {
      const itemName = item.name.replace(/^['"]|['"]$/g, '').toLowerCase();
      if (!graphMatchNames.has(itemName)) return [];
      const values = [displayScalar(item), ...(item.children ?? []).map(displayScalar)].filter((value): value is string => value !== undefined);
      return values.map((value) => ({ value, name: item.name }));
    }) : [];
    const matchingNodes = new Set(matchingValues.filter((item) => graph?.nodes.includes(item.value)).map((item) => item.value));
    const matchedBy = [...new Set(matchingValues.filter((item) => matchingNodes.has(item.value)).map((item) => item.name))];
    const nodeDetails = new Map<string, string>();
    if (graph) for (const item of snapshot?.variables ?? []) {
      if (!/^(dist|distance|distances|cost|costs)$/i.test(item.name) || (item.type ?? '').toLowerCase() !== 'dict') continue;
      for (const entry of item.children ?? []) {
        const node = displayScalar({ ...entry, value: entry.name, children: undefined });
        const value = displayScalar(entry);
        if (node !== undefined && value !== undefined && graph.nodes.includes(node)) nodeDetails.set(node, `${item.name}: ${value}`);
      }
    }
    return [
      graph && <GraphVisualization key={`graph-${name}`} graph={{ ...graph, name }} index={index} newlyVisited={traversal?.newlyVisited} activeEdge={traversal?.active} changedEdges={changedGraphEdges(previous, snapshot!, path)} matchingNodes={matchingNodes} matchedBy={[...new Set([...matchedBy, ...(traversal?.matchedBy ? [traversal.matchedBy] : [])])]} visitedNodes={traversal?.visited} frontierNodes={traversal?.frontier} traversalLabel={traversal?.traversalLabel} nodeDetails={nodeDetails}/> ,
      matrix && <MatrixVisualization key={`matrix-${name}`} variable={{ ...variable, name }} values={matrix} changed={changedMatrixCells(previous, snapshot!, path)}/> ,
      sequence && <ArrayVisualization key={`array-${name}`} variable={{ ...variable, name }} values={sequence} changed={changedSequenceIndices(previous, snapshot!, path)} positions={positions.filter((position) => position.index >= 0 && position.index < sequence.length)}/> ,
      heap && <HeapVisualization key={`heap-${name}`} variable={{ ...variable, name }} values={heap}/> ,
      categories && <CategoricalVisualization key={`categories-${name}`} variable={{ ...variable, name }} values={categories} changed={changedCollectionIndices(previous, snapshot!, path)}/> ,
      mapping && <MappingVisualization key={`mapping-${name}`} variable={{ ...variable, name }} entries={mapping}/> ,
    ].filter(Boolean);
  });
  const autoFallback=candidates.some((item)=>item.graph?.layout==='tree'||item.heap)?'tree':candidates.some(item=>item.graph?.layout==='list')?'list':candidates.some((item)=>item.graph)?'graph':candidates.some((item)=>item.matrix||item.mapping)?'table':candidates.some((item)=>item.sequence)?'array':candidates.some((item)=>item.categories)?'list':snapshot?.frames?.some((f,i,a)=>a.findIndex(x=>x.name===f.name)!==i)?'call_stack':'flowchart';
  const supports=(view:string)=>view==='flowchart'||(view==='call_stack'&&(snapshot?.frames?.length??0)>0)||(view==='graph'&&candidates.some((item)=>item.graph))||(view==='tree'&&candidates.some((item)=>item.graph?.layout==='tree'||item.heap))||(view==='list'&&candidates.some((item)=>item.categories||item.sequence||item.graph?.layout==='list'))||(view==='array'&&candidates.some((item)=>item.sequence))||(view==='table'&&candidates.some((item)=>item.matrix||item.mapping));
  const rankedViews = [...new Set(recognition ? [recognition.visualization, ...recognition.alternatives] : [])].filter(supports);
  const automatic = rankedViews[0] ?? autoFallback;
  const viewLabels: Record<string, string> = {graph:'Граф',tree:'Дерево',list:'Список',array:'Массив',table:'Таблица',flowchart:'Блок-схема',call_stack:'Стек вызовов'};
  const chosen = automatic;
  const filtered=visualizations.filter((card)=>{
    const key=String((card as React.ReactElement<{key?:string}>).key??'');
    if(chosen==='graph')return key.includes('graph-'); if(chosen==='tree')return (key.includes('graph-')&&(card as React.ReactElement<{graph?:InferredGraph}>).props.graph?.layout==='tree')||key.includes('heap-'); if(chosen==='list')return key.includes('categories-')||key.includes('array-')||(key.includes('graph-')&&(card as React.ReactElement<{graph?:InferredGraph}>).props.graph?.layout==='list'); if(chosen==='array')return key.includes('array-'); if(chosen==='table')return key.includes('matrix-')||key.includes('mapping-'); return false;
  });
  return <section className="visualizations">
    <h2>ВИЗУАЛИЗАЦИИ ДАННЫХ</h2>
    <p className="viz-caption">{viewLabels[chosen]} · {recognition?.origin ?? 'Снимок отладчика'}</p>
    <div className="visualization-grid">
      {chosen==='flowchart'&&<FlowchartVisualization flow={flowchart} onLine={onLine}/>}
      {chosen==='call_stack'?<SnapshotCallStack snapshot={snapshot}/>:filtered.length > 0 ? filtered : chosen==='flowchart'?null:<p className="viz-empty">В снимке нет данных для этого представления. Реальные значения доступны в инспекторе.</p>}
    </div>
  </section>;
}

function ExecutionMap({ history, language, onSelect }: { history: Snapshot[]; language: Language; onSelect: (activity: ReturnType<typeof executionActivity>[number]) => void }) {
  const activity = executionActivity(history).slice(0, 12);
  if (!activity.length) return null;
  const peak = Math.max(...activity.map((line) => line.visits));
  return <section className="execution-map">
    <div className="execution-map-heading"><div><strong>КАРТА ВЫПОЛНЕНИЯ</strong><span>Частота строк в реальных снимках и изменения значений</span></div><small>{history.length} снимков</small></div>
    <div className="execution-map-lines">{activity.map((line) => <button key={line.line} onClick={() => onSelect(line)} title={`Перейти к последнему снимку строки ${line.line}`}>
      <code>{line.line}</code><span className="execution-map-track"><span style={{ width: `${Math.max(4, line.visits / peak * 100)}%` }}/></span>
      <small>{line.visits}× · {line.changedValues} изм.</small>
    </button>)}</div>
      <div className="execution-map-caption">{language === 'python' ? 'Учитываются записанные line-события Python.' : 'Учитываются остановки, полученные через GDB.'} Нажмите строку, чтобы открыть соответствующий снимок. Это профиль трассы, а не предположение об алгоритме.</div>
  </section>;
}


function RecognitionOverview({ recognition, analysisError }: { recognition:AiRecognition|null; analysisError:string }) {
  const viewLabels: Record<string,string> = {graph:"Граф",tree:"Дерево",list:"Список",array:"Массив",table:"Таблица",flowchart:"Блок-схема",call_stack:"Стек вызовов"};
  if (!recognition && !analysisError) return null;
  return <section className="recognition-overview" aria-label="Результат распознавания">
    {recognition && !recognition.origin?.endsWith(' · AI') && <div className="ai-recognition">
      <strong>{recognition.algorithm}</strong><span>{recognition.variant} · {recognition.data_structure}</span>
    </div>}
    {recognition?.origin?.endsWith(' · AI') && <details className="ai-response">
      <summary>Ответ ИИ</summary>
      <dl>
        <dt>Источник</dt><dd>{recognition.origin}</dd>
        <dt>Алгоритм</dt><dd>{recognition.algorithm}</dd>
        <dt>Вариант</dt><dd>{recognition.variant}</dd>
        <dt>Структура данных</dt><dd>{recognition.data_structure}</dd>
        <dt>Предложенное представление</dt><dd>{viewLabels[recognition.visualization]}</dd>
        {recognition.alternatives.length > 0 && <><dt>Альтернативы</dt><dd>{recognition.alternatives.map(view => viewLabels[view]).join(', ')}</dd></>}
      </dl>
    </details>}
    {analysisError && <p className="ai-analysis-error" role="status">{analysisError}</p>}
  </section>;
}
function RuntimePatterns({ history }: { history: Snapshot[] }) {
  if (!history.length) return null;
  const patterns = analyzeRuntimePatterns(history);
  return <section className="pattern-insights" aria-label="Паттерны выполнения">
    <div className="pattern-insights-heading"><strong>ПАТТЕРНЫ ИЗ ТРАССЫ</strong><span>Выводы по изменениям состояния и стеку вызовов</span></div>
    {patterns.length ? <div className="pattern-insights-grid">{patterns.map((pattern) => <article className="pattern-insight" key={pattern.id}>
      <header><strong>{pattern.title}</strong><span className={pattern.confidence}>{pattern.confidence === 'strong' ? 'есть подтверждения' : 'возможная интерпретация'}</span></header>
      <ul>{pattern.evidence.map((fact) => <li key={fact}>{fact}</li>)}</ul>
    </article>)}</div> : <p className="pattern-insights-empty">В текущей записи пока недостаточно признаков для уверенного вывода.</p>}
  </section>;
}

function App() {
  const state = useApp();
  const [appearance, setAppearance] = useState(loadAppearance);
  const [themeDialogOpen, setThemeDialogOpen] = useState(false);
  const [aiModels, setAiModels] = useState<AiModel[]>([]);
  const [aiModelDirectory, setAiModelDirectory] = useState('');
  const [aiSelected, setAiSelected] = useState<string>(() => localStorage.getItem('algo-view.ai-model') ?? '');
  const [aiMode, setAiMode] = useState<'off'|'local'|'api'>(() => {
    const saved=localStorage.getItem('algo-view.ai-mode');
    return saved==='off'||saved==='local'||saved==='api'?saved:(localStorage.getItem('algo-view.ai-model')?'local':'off');
  });
  const [apiProvider, setApiProvider] = useState<ApiProvider>(() => {
    const saved = localStorage.getItem('algo-view.ai-api-provider');
    return saved && Object.hasOwn(API_DEFAULTS, saved) ? saved as ApiProvider : 'openai';
  });
  const [apiMode,setApiMode]=useState(()=>localStorage.getItem("algo-view.api-mode")??"balanced");
  const [apiModel, setApiModel] = useState(() => localStorage.getItem(`algo-view.ai-api-model.${apiProvider}`) ?? API_DEFAULTS[apiProvider].model);
  const [apiEndpoint, setApiEndpoint] = useState(() => localStorage.getItem('algo-view.ai-api-endpoint') ?? QWEN_ENDPOINT_DEFAULT);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [apiHasKey, setApiHasKey] = useState(false);
  const [aiDownload, setAiDownload] = useState<AiDownloadState | null>(null);
  const [aiRecognition, setAiRecognition] = useState<AiRecognition | null>(null);
  const [flowchart, setFlowchart] = useState<Flowchart>({nodes:[],edges:[]});
  const [aiError, setAiError] = useState('');
  const [editor, setEditor] = useState<monaco.editor.IStandaloneCodeEditor | null>(null);
  const cancelPlay = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [playbackMs, setPlaybackMs] = useState(500);
  const [stdinData, setStdinData] = useState('');
  const [workingDirectory, setWorkingDirectory] = useState<string | null>(null);
  const [layout, setLayout] = useState(loadWorkspaceLayout);
  const [windowMenuOpen, setWindowMenuOpen] = useState(false);
  const [windowMenuPosition, setWindowMenuPosition] = useState({ top: 0, left: 0 });
  const windowPickerRef = useRef<HTMLDivElement | null>(null);
  const [languageMenuOpen, setLanguageMenuOpen] = useState(false);
  const [languageMenuPosition, setLanguageMenuPosition] = useState({ top: 0, left: 0 });
  const languagePickerRef = useRef<HTMLDivElement | null>(null);
  const [speedMenuOpen, setSpeedMenuOpen] = useState(false);
  const [speedMenuPosition, setSpeedMenuPosition] = useState({ top: 0, left: 0 });
  const speedPickerRef = useRef<HTMLDivElement | null>(null);
  const [terminalStatus, setTerminalStatus] = useState<'idle' | 'starting' | 'running' | 'exited'>('idle');
  const workspaceRef = useRef<HTMLDivElement | null>(null);
  const terminalHostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const terminalFitRef = useRef<FitAddon | null>(null);
  const terminalSessionRef = useRef<number | null>(null);
  const terminalPendingRef = useRef(false);
  const pendingTerminalOutputRef = useRef<Array<{ sessionId: number; bytes: number[] }>>([]);
  const activeTheme = useMemo(() => appearance.themeId === 'custom'
    ? appearance.customColors
    : THEME_PRESETS.find((theme) => theme.id === appearance.themeId)?.colors ?? DEFAULT_CUSTOM_COLORS,
  [appearance]);
  const themeVariables = useMemo(() => deriveTheme(activeTheme), [activeTheme]);
  const backgroundLuma = (Number.parseInt(activeTheme.background.slice(1, 3), 16) * 299 + Number.parseInt(activeTheme.background.slice(3, 5), 16) * 587 + Number.parseInt(activeTheme.background.slice(5, 7), 16) * 114) / 1000;
  const themeStyle = { ...themeVariables, colorScheme: backgroundLuma > 145 ? 'light' : 'dark' } as CSSProperties;
  const activeThemeName = appearance.themeId === 'custom'
    ? 'Своя тема'
    : THEME_PRESETS.find((theme) => theme.id === appearance.themeId)?.name ?? 'Полночь';
  const editorThemeName = `algo-view-${activeTheme.background.slice(1)}-${activeTheme.panel.slice(1)}-${activeTheme.accent.slice(1)}-${activeTheme.text.slice(1)}`;
  const viewed = state.history[state.cursor] ?? state.current;
  const viewedOutput = state.output;
  const viewedError = state.language === 'python' ? viewed?.error : state.error;
  const live = state.current?.status === 'stopped';
  const breakpoints = state.breakpoints[state.language];
  const languageOptions: Array<{ id: Language; name: string; detail: string; badge: string }> = [
    { id: 'python', name: 'Python', detail: 'Встроенная трассировка', badge: 'Py' },
    ...(!windowsBuild ? [
      { id: 'cpp' as const, name: 'C++', detail: 'clang++ · GDB DAP', badge: 'C++' },
      { id: 'rust' as const, name: 'Rust', detail: 'rustc · rust-gdb', badge: 'Rs' },
    ] : []),
  ];
  const selectedLanguage = languageOptions.find((language) => language.id === state.language) ?? languageOptions[0];
  const selectedSpeed = PLAYBACK_SPEEDS.find((speed) => speed.milliseconds === playbackMs) ?? PLAYBACK_SPEEDS[1];
  const changed = viewed ? changedNames(state.history[state.cursor - 1], viewed) : new Set<string>();

  function updateLayout(patch: Partial<WorkspaceLayout>) {
    setLayout((current) => ({ ...current, ...patch }));
  }

  async function startTerminal() {
    if (terminalSessionRef.current !== null || terminalPendingRef.current) return;
    terminalPendingRef.current = true;
    setTerminalStatus('starting');
    try {
      const sessionId = await invoke<number>('terminal_start', {
        workingDirectory,
        columns: terminalRef.current?.cols ?? 80,
        rows: terminalRef.current?.rows ?? 24,
      });
      terminalSessionRef.current = sessionId;
      setTerminalStatus('running');
      const pending = pendingTerminalOutputRef.current.splice(0);
      for (const output of pending) {
        if (output.sessionId === sessionId) terminalRef.current?.write(Uint8Array.from(output.bytes));
      }
    } catch (error) {
      setTerminalStatus('exited');
      terminalRef.current?.writeln(`\r\nНе удалось запустить терминал: ${String(error)}`);
    } finally {
      terminalPendingRef.current = false;
      requestAnimationFrame(() => terminalFitRef.current?.fit());
    }
  }

  async function stopTerminal() {
    const sessionId = terminalSessionRef.current;
    if (sessionId === null) return;
    terminalSessionRef.current = null;
    setTerminalStatus('exited');
    await invoke('terminal_stop', { sessionId }).catch(() => undefined);
  }

  function selectDockTab(dockTab: DockTab) {
    updateLayout({ dockTab, dockVisible: true, dockCollapsed: false });
  }

  function selectWorkspaceTab(workspaceTab: WorkspaceTab) {
    updateLayout({ workspaceTab, openWorkspaceTabs: [...new Set([...layout.openWorkspaceTabs, workspaceTab])] });
  }

  function closeWorkspaceTab(workspaceTab: WorkspaceTab) {
    const openWorkspaceTabs = layout.openWorkspaceTabs.filter((tab) => tab !== workspaceTab);
    updateLayout({
      openWorkspaceTabs,
      workspaceTab: layout.workspaceTab === workspaceTab ? (openWorkspaceTabs[0] ?? workspaceTab) : layout.workspaceTab,
    });
  }

  function toggleWorkspaceTab(workspaceTab: WorkspaceTab) {
    const open = layout.openWorkspaceTabs.includes(workspaceTab);
    if (open) closeWorkspaceTab(workspaceTab);
    else selectWorkspaceTab(workspaceTab);
  }

  function toggleWindowMenu() {
    if (windowMenuOpen) {
      setWindowMenuOpen(false);
      return;
    }
    const bounds = windowPickerRef.current?.querySelector("button")?.getBoundingClientRect();
    if (bounds) {
      const menuWidth = 286;
      setWindowMenuPosition({
        top: bounds.bottom + 6,
        left: Math.max(8, Math.min(bounds.right - menuWidth, window.innerWidth - menuWidth - 8)),
      });
    }
    setWindowMenuOpen(true);
  }

  function toggleLanguageMenu() {
    if (languageMenuOpen) {
      setLanguageMenuOpen(false);
      return;
    }
    const bounds = languagePickerRef.current?.getBoundingClientRect();
    if (bounds) setLanguageMenuPosition({ top: bounds.bottom + 6, left: bounds.left });
    setLanguageMenuOpen(true);
  }

  function chooseLanguage(language: Language) {
    setReplaying(false);
    state.setLanguage(language);
    setLanguageMenuOpen(false);
    requestAnimationFrame(() => languagePickerRef.current?.querySelector('button')?.focus());
  }

  function toggleSpeedMenu() {
    if (speedMenuOpen) {
      setSpeedMenuOpen(false);
      return;
    }
    const bounds = speedPickerRef.current?.getBoundingClientRect();
    if (bounds) {
      const menuHeight = PLAYBACK_SPEEDS.length * 47 + 12;
      const top = window.innerHeight - bounds.bottom < menuHeight + 12
        ? Math.max(8, bounds.top - menuHeight - 6)
        : bounds.bottom + 6;
      setSpeedMenuPosition({ top, left: bounds.left });
    }
    setSpeedMenuOpen(true);
  }

  function choosePlaybackSpeed(milliseconds: number) {
    setPlaybackMs(milliseconds);
    setSpeedMenuOpen(false);
    requestAnimationFrame(() => speedPickerRef.current?.querySelector('button')?.focus());
  }

  function startSplitterDrag(event: ReactPointerEvent<HTMLDivElement>, mode: 'columns' | 'dock') {
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    event.currentTarget.dataset.dragMode = mode;
  }

  function moveSplitter(event: ReactPointerEvent<HTMLDivElement>, mode: 'columns' | 'dock') {
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
    if (mode === 'columns') {
      const bounds = workspaceRef.current?.getBoundingClientRect();
      if (!bounds || bounds.width <= 0) return;
      updateLayout({ editorRatio: Math.min(0.8, Math.max(0.4, (event.clientX - bounds.left) / bounds.width)) });
      return;
    }
    const bounds = document.querySelector('.app')?.getBoundingClientRect();
    if (!bounds) return;
    updateLayout({ dockHeight: Math.min(500, Math.max(112, bounds.bottom - event.clientY)) });
  }

  function stopSplitterDrag(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }

  function resizeWithKeyboard(event: ReactKeyboardEvent<HTMLDivElement>, mode: 'columns' | 'dock') {
    const step = event.shiftKey ? 0.06 : 0.025;
    if (mode === 'columns') {
      if (event.key === 'ArrowLeft') updateLayout({ editorRatio: Math.max(0.4, layout.editorRatio - step) });
      else if (event.key === 'ArrowRight') updateLayout({ editorRatio: Math.min(0.8, layout.editorRatio + step) });
      else return;
    } else {
      if (event.key === 'ArrowUp') updateLayout({ dockHeight: Math.min(500, layout.dockHeight + (event.shiftKey ? 40 : 16)) });
      else if (event.key === 'ArrowDown') updateLayout({ dockHeight: Math.max(112, layout.dockHeight - (event.shiftKey ? 40 : 16)) });
      else return;
    }
    event.preventDefault();
  }

  useEffect(() => {
    if (!windowMenuOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      if (!windowPickerRef.current?.contains(event.target as Node) && !(event.target instanceof Element && event.target.closest(".window-menu"))) setWindowMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setWindowMenuOpen(false);
        windowPickerRef.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [windowMenuOpen]);

  useEffect(() => {
    const timer = window.setTimeout(() => localStorage.setItem(WORKSPACE_LAYOUT_KEY, JSON.stringify(layout)), 150);
    return () => window.clearTimeout(timer);
  }, [layout]);

  useEffect(() => {
    if (!languageMenuOpen && !speedMenuOpen) return;
    const closeOnOutsideClick = (event: PointerEvent) => {
      const target = event.target as Node;
      if (!languagePickerRef.current?.contains(target)) setLanguageMenuOpen(false);
      if (!speedPickerRef.current?.contains(target)) setSpeedMenuOpen(false);
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        setLanguageMenuOpen(false);
        setSpeedMenuOpen(false);
        if (speedMenuOpen) speedPickerRef.current?.querySelector('button')?.focus();
        else languagePickerRef.current?.querySelector('button')?.focus();
      }
    };
    document.addEventListener('pointerdown', closeOnOutsideClick);
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.removeEventListener('pointerdown', closeOnOutsideClick);
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [languageMenuOpen, speedMenuOpen]);

  useEffect(() => {
    const host = terminalHostRef.current;
    if (!host) return;
    const terminal = new Terminal({
      cursorBlink: true,
      fontFamily: 'Cascadia Code, SFMono-Regular, Consolas, monospace',
      fontSize: 12,
      scrollback: 10000,
      convertEol: true,
      theme: { background: themeVariables['--theme-input-bg'], foreground: activeTheme.text, cursor: activeTheme.accent },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit);
    terminal.open(host);
    terminalRef.current = terminal;
    terminalFitRef.current = fit;
    const input = terminal.onData((data) => {
      const sessionId = terminalSessionRef.current;
      if (sessionId !== null) invoke('terminal_write', { sessionId, data }).catch((error: unknown) => terminal.writeln(`\r\n${String(error)}`));
    });
    const resize = terminal.onResize(({ cols, rows }) => {
      const sessionId = terminalSessionRef.current;
      if (sessionId !== null) invoke('terminal_resize', { sessionId, columns: cols, rows }).catch(() => undefined);
    });
    const observer = new ResizeObserver(() => {
      if (host.clientWidth > 0 && host.clientHeight > 0) fit.fit();
    });
    observer.observe(host);
    return () => {
      observer.disconnect();
      input.dispose();
      resize.dispose();
      const sessionId = terminalSessionRef.current;
      terminalSessionRef.current = null;
      if (sessionId !== null) invoke('terminal_stop', { sessionId }).catch(() => undefined);
      terminal.dispose();
      terminalRef.current = null;
      terminalFitRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!terminalRef.current) return;
    terminalRef.current.options.theme = {
      background: themeVariables['--theme-input-bg'],
      foreground: activeTheme.text,
      cursor: activeTheme.accent,
      selectionBackground: themeVariables['--theme-accent-soft'],
    };
  }, [activeTheme, themeVariables]);

  useEffect(() => {
    let active = true;
    const unlisten: Array<() => void> = [];
    listen<{ sessionId: number; bytes: number[] }>('terminal-output', ({ payload }) => {
      if (terminalSessionRef.current === payload.sessionId) terminalRef.current?.write(Uint8Array.from(payload.bytes));
      else if (terminalPendingRef.current) pendingTerminalOutputRef.current.push(payload);
    }).then((dispose) => { if (active) unlisten.push(dispose); else dispose(); });
    listen<{ sessionId: number; status: string }>('terminal-exit', ({ payload }) => {
      if (terminalSessionRef.current !== payload.sessionId) return;
      terminalSessionRef.current = null;
      setTerminalStatus('exited');
      terminalRef.current?.writeln(`\r\n[Терминал завершён: ${payload.status}]`);
    }).then((dispose) => { if (active) unlisten.push(dispose); else dispose(); });
    return () => { active = false; unlisten.forEach((dispose) => dispose()); };
  }, []);

  useEffect(() => {
    if (!layout.dockVisible || layout.dockCollapsed || layout.dockTab !== 'terminal') return;
    requestAnimationFrame(() => {
      terminalFitRef.current?.fit();
      terminalRef.current?.focus();
    });
  }, [layout.dockVisible, layout.dockCollapsed, layout.dockTab, layout.dockHeight]);

  useEffect(() => {
    if (layout.dockVisible && !layout.dockCollapsed && layout.dockTab === 'terminal') void startTerminal();
  }, [layout.dockVisible, layout.dockCollapsed, layout.dockTab]);

  useEffect(() => {
    if (!replaying) return;
    const timer = window.setInterval(() => {
      const current = useApp.getState();
      if (current.cursor >= current.history.length - 1) {
        setReplaying(false);
      } else {
        current.setCursor(current.cursor + 1);
      }
    }, playbackMs);
    return () => window.clearInterval(timer);
  }, [replaying, playbackMs]);

  useEffect(() => { invoke<string>('adapter_status', { language: state.language }).then(state.setAdapter).catch((error: unknown) => state.setAdapter(String(error))); }, [state.setAdapter, state.language]);
  useEffect(() => { saveAppearance(appearance.themeId, appearance.customColors); }, [appearance]);
  useEffect(() => { let active=true;void (async()=>{const saved=localStorage.getItem('algo-view.model-directory');if(saved){try{await invoke('ai_set_model_directory',{path:saved});}catch(error){localStorage.removeItem('algo-view.model-directory');setAiError(`Папка моделей недоступна: ${String(error)}`);}}const [path,models]=await Promise.all([invoke<string>('ai_model_directory'),invoke<AiModel[]>('ai_models')]);if(active){setAiModelDirectory(path);setAiModels(models);if(aiSelected&&!models.some(model=>model.id===aiSelected&&model.installed))setAiSelected('');}})().catch((error:unknown)=>{if(active)setAiError(String(error));});return()=>{active=false}; }, []);
  useEffect(() => { localStorage.setItem('algo-view.ai-mode',aiMode); }, [aiMode]);
  useEffect(() => {
    localStorage.setItem('algo-view.ai-api-provider', apiProvider);
    if (!themeDialogOpen && aiMode !== 'api') return;
    void invoke<boolean>('ai_api_key_status',{provider:apiProvider}).then(setApiHasKey).catch((error:unknown)=>{setApiHasKey(false);setAiError(`Хранилище API-ключей недоступно: ${String(error)}`);});
  }, [apiProvider,aiMode,themeDialogOpen]);
  useEffect(() => { localStorage.setItem(`algo-view.ai-api-model.${apiProvider}`,apiModel); }, [apiProvider,apiModel]);
  useEffect(() => { localStorage.setItem('algo-view.ai-api-endpoint',apiEndpoint); }, [apiEndpoint]);
  useEffect(() => { let current=true;const timer=window.setTimeout(()=>void invoke<Flowchart>('build_flowchart',{source:state.source,language:state.language}).then((flow)=>{if(current)setFlowchart(flow)}).catch(()=>setFlowchart({nodes:[],edges:[]})),120);return()=>{current=false;window.clearTimeout(timer)}; }, [state.source,state.language]);
  useEffect(() => { void invoke('ai_select_model', { id: aiSelected || null }).catch(() => undefined); localStorage.setItem('algo-view.ai-model', aiSelected); }, [aiSelected]);
  useEffect(() => {
    if (!aiDownload) return;
    const timer = window.setInterval(() => invoke<{id:string;done:number;total:number;cancelled:boolean;finished:boolean;error?:string}|null>('ai_download_status').then((status) => {
      if (status?.finished) {setAiDownload(null);if(status.error)setAiError(`Не удалось скачать модель: ${status.error}`);void invoke<AiModel[]>('ai_models').then(setAiModels);window.clearInterval(timer);return;}
      setAiDownload(status);
      if (!status) { void invoke<AiModel[]>('ai_models').then(setAiModels); window.clearInterval(timer); }
    }).catch(() => undefined), 400);
    return () => window.clearInterval(timer);
  }, [!!aiDownload]);
  useEffect(() => {
    const channel = (hex: string, start: number) => Number.parseInt(hex.slice(start, start + 2), 16);
    const light = (channel(activeTheme.background, 1) * 299 + channel(activeTheme.background, 3) * 587 + channel(activeTheme.background, 5) * 114) / 1000 > 145;
    monaco.editor.defineTheme(editorThemeName, {
      base: light ? 'vs' : 'vs-dark', inherit: true, rules: [],
      colors: {
        'editor.background': themeVariables['--theme-editor-bg'],
        'editor.foreground': activeTheme.text,
        'editorLineNumber.foreground': themeVariables['--theme-subtle'],
        'editorLineNumber.activeForeground': activeTheme.text,
        'editorCursor.foreground': activeTheme.accent,
        'editor.selectionBackground': themeVariables['--theme-accent-soft'],
        'editor.lineHighlightBackground': `${activeTheme.accent}18`,
        'editorGutter.background': themeVariables['--theme-editor-bg'],
      },
    });
    monaco.editor.setTheme(editorThemeName);
  }, [activeTheme, editorThemeName, themeVariables]);
  useEffect(() => {
    if (!themeDialogOpen) return;
    const closeOnEscape = (event: KeyboardEvent) => { if (event.key === 'Escape') setThemeDialogOpen(false); };
    window.addEventListener('keydown', closeOnEscape);
    return () => window.removeEventListener('keydown', closeOnEscape);
  }, [themeDialogOpen]);
  useEffect(() => {
    if (!editor) return;
    const decoration = editor.createDecorationsCollection(breakpoints.map((bp) => ({ range: new monaco.Range(bp.line, 1, bp.line, 1), options: { glyphMarginClassName: bp.enabled ? (bp.condition.trim() ? 'breakpoint-glyph breakpoint-glyph-conditional' : 'breakpoint-glyph') : 'breakpoint-glyph-disabled', glyphMarginHoverMessage: { value: `Точка останова${bp.condition ? ` · условие: \`${bp.condition}\`` : ''}${bp.enabled ? '' : ' · выключена'}` } } })));
    return () => decoration.clear();
  }, [editor, breakpoints]);
  const executionLine = viewed?.status === 'stopped' ? viewed.frames?.[0]?.line : undefined;
  useEffect(() => {
    if (!editor || !executionLine) return;
    const decoration = editor.createDecorationsCollection([{ range: new monaco.Range(executionLine, 1, executionLine, 1), options: { isWholeLine: true, className: 'execution-line' } }]);
    editor.revealLineInCenter(executionLine);
    return () => decoration.clear();
  }, [editor, executionLine]);

  useEffect(() => {
    const editorElement = editor?.getDomNode();
    if (!editor || !editorElement) return;
    const selectAllCode = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'a' || !editor.hasTextFocus()) return;
      const model = editor.getModel();
      if (!model) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      editor.setSelection(model.getFullModelRange());
    };
    editorElement.addEventListener('keydown', selectAllCode, true);
    return () => editorElement.removeEventListener('keydown', selectAllCode, true);
  }, [editor]);

  async function run() {
    state.beginRun(); state.setBusy(true);
    setAiRecognition(null); setAiError('');
    try {
      if (state.language === 'python') {
        const trace = await invoke<{ snapshots: Snapshot[] }>('trace_python', { source: state.source, maxSteps: 300, breakpoints, stdinData, workingDirectory });
        state.setTrace(trace.snapshots);
        if (trace.snapshots.at(-1)?.error) state.setError(trace.snapshots.at(-1)!.error!);
      } else {
        const snapshot = await invoke<Snapshot>('start_debug', { source: state.source, language: state.language, breakpoints, stdinData, workingDirectory });
        state.verifyBreakpoints(state.language, snapshot.breakpoints);
        state.setResult(snapshot);
      }
      const history = useApp.getState().history;
      const patterns = analyzeRuntimePatterns(history);
      const evidence = patterns.find(p=>p.id.startsWith('sort:') || p.id.startsWith('binary-search:') || p.id==='graph-traversal');
      const inferred = await invoke<AiRecognition|null>('classify_source',{source:state.source,language:state.language}).catch(()=>null);
      if (evidence || inferred) {
        const graph=evidence?.id==='graph-traversal';
        const compatible=inferred && (!evidence || inferred.visualization===(graph?'graph':'array'));
        setAiRecognition(compatible ? { ...inferred, origin: "Анализ кода · без AI" } : {
          origin: "Трассировка · без AI",
          algorithm:evidence!.title,variant:'по трассе',data_structure:graph?'graph':'array',
          visualization:graph?'graph':'array', alternatives:['flowchart']
        });
      } else if (patterns.some(p=>p.id.startsWith('recursion:'))) {
        setAiRecognition({origin:'Трассировка · без AI',algorithm:'Рекурсия',variant:'по трассе',data_structure:'стек',visualization:'call_stack',alternatives:['flowchart']});
      }

      // Статический анализ и трассировка дают быстрый fallback, но при включённом
      // AI всё равно запрашиваем модель и показываем именно её отдельный результат.
      if (aiMode === 'local' && aiSelected) {
        try { setAiRecognition({ ...await invoke<AiRecognition>('ai_analyze', { source: state.source, language: state.language }), origin: 'Локальная модель · AI' }); }
        catch (error) { setAiError(`Локальный анализ недоступен: ${String(error)}`); }
      } else if (aiMode === 'api') {
        if (!apiHasKey) setAiError(`Сохраните API-ключ для ${API_DEFAULTS[apiProvider].label} в настройках.`);
        else {
          try { setAiRecognition({ ...await invoke<AiRecognition>('ai_analyze_api', { mode:apiMode,provider:apiProvider, model:apiModel, endpoint:apiEndpoint, source:state.source, language:state.language }), origin: `${API_DEFAULTS[apiProvider].label} · AI` }); }
          catch (error) { setAiError(`Облачный анализ недоступен: ${String(error)}`); }
        }
      }
    }
    catch (error) { state.setError(String(error)); }
    finally { state.setBusy(false); }
  }
  async function control(command: string) {
    state.setBusy(true); state.setError('');
    try { state.setResult(await invoke<Snapshot>('debug_control', { command })); }
    catch (error) { state.setError(String(error)); }
    finally { state.setBusy(false); }
  }
  async function chooseWorkingDirectory() {
    const selected = await open({ directory: true, multiple: false, title: 'Выберите рабочую папку программы' });
    if (typeof selected === 'string') setWorkingDirectory(selected);
  }
  async function loadInputFile() {
    if (!workingDirectory) {
      state.setError('Сначала выберите рабочую папку. Файл ввода выбирается внутри неё.');
      return;
    }
    const selected = await open({ directory: false, multiple: false, title: 'Выберите файл ввода', filters: [{ name: 'Файлы ввода', extensions: ['txt', 'dat', 'csv', 'in'] }] });
    if (typeof selected !== 'string') return;
    try {
      const contents = await invoke<string>('read_stdin_file', { path: selected, workingDirectory });
      setStdinData(contents);
      state.setError('');
    } catch (error) { state.setError(String(error)); }
  }
  async function play() {
    cancelPlay.current = false; setPlaying(true); state.setBusy(true); state.setError('');
    try {
      for (let step = 0; step < 100 && !cancelPlay.current; step++) {
        const snapshot = await invoke<Snapshot>('debug_control', { command: 'next' });
        useApp.getState().setResult(snapshot);
        if (snapshot.status !== 'stopped') break;
      }
    } catch (error) { useApp.getState().setError(String(error)); }
    finally { setPlaying(false); useApp.getState().setBusy(false); }
  }
  return <main className="app" style={themeStyle}>
    <header className="topbar"><div className="brand"><span className="brand-mark" aria-hidden="true"><Braces size={23} strokeWidth={2.6}/></span><strong>algo-view</strong><span className="tag">Визуализатор выполнения</span></div><div className="topbar-actions"><button className="theme-open" onClick={() => setThemeDialogOpen(true)} aria-haspopup="dialog" aria-expanded={themeDialogOpen} title="Открыть настройки"><Settings size={16}/><span>Настройки</span><span className="theme-current">{activeThemeName}</span></button><div className="status"><i aria-hidden="true"/>Локально · {state.adapter}</div></div></header>
    <div className="toolbar">
      <div className="language-picker" ref={languagePickerRef}>
        <button className="language-picker-trigger" onClick={toggleLanguageMenu} disabled={state.busy} aria-haspopup="menu" aria-expanded={languageMenuOpen} aria-label={`Язык программы: ${selectedLanguage.name}`}>
          <span className={`language-badge ${selectedLanguage.id}`}>{selectedLanguage.badge}</span>
          <span className="language-picker-copy"><small>ЯЗЫК</small><strong>{selectedLanguage.name}</strong></span>
          <ChevronDown size={14} className={languageMenuOpen ? 'language-chevron open' : 'language-chevron'}/>
        </button>
        {languageMenuOpen && <div className="language-menu" role="menu" aria-label="Выбрать язык" style={{ top: languageMenuPosition.top, left: languageMenuPosition.left }}>
          {languageOptions.map((language) => <button key={language.id} role="menuitemradio" aria-checked={state.language === language.id} className={state.language === language.id ? 'selected' : ''} onClick={() => chooseLanguage(language.id)}>
            <span className={`language-badge ${language.id}`}>{language.badge}</span><span className="language-option-copy"><strong>{language.name}</strong><small>{language.detail}</small></span>{state.language === language.id && <Check size={15} className="language-check"/>}
          </button>)}
        </div>}
      </div>
      <button className="primary" onClick={run} disabled={state.busy || !state.source.trim()}><Play size={14} fill="currentColor"/>{state.language === 'python' ? 'Запустить и записать' : 'Запустить'}</button>
      <button onClick={chooseWorkingDirectory} disabled={state.busy}>Рабочая папка…</button>
      {workingDirectory && <span className="workspace-path" title={workingDirectory}>{workingDirectory}</span>}
      {state.language === 'python' ? <button onClick={() => state.setCursor(state.cursor + 1)} disabled={state.busy || state.cursor >= state.history.length - 1}>Шаг →</button> : <>
        <button onClick={() => control('next')} disabled={state.busy || !live}>Шаг</button>
        <button onClick={play} disabled={state.busy || !live}>Записать шаги</button>
        {playing && <button onClick={() => { cancelPlay.current = true; }}>Остановить запись</button>}
        <button onClick={() => control('continue')} disabled={state.busy || !live}>Продолжить</button>
        <button onClick={() => control('stepIn')} disabled={state.busy || !live}>Войти</button>
        <button onClick={() => control('stepOut')} disabled={state.busy || !live}>Выйти</button>
        <button onClick={() => control('disconnect')} disabled={state.busy || !state.current}>Завершить</button>
      </>}
      <div className="window-picker" ref={windowPickerRef}>
        <button className={`window-menu-trigger ${windowMenuOpen ? 'open' : ''}`} onClick={toggleWindowMenu} aria-expanded={windowMenuOpen} aria-haspopup="true"><span className="window-menu-trigger-icon"><PanelsTopLeft size={15}/></span><span>Окна</span><ChevronDown size={13} className={windowMenuOpen ? 'open' : ''}/></button>
      </div>
    </div>
    {windowMenuOpen && <div className="window-menu" role="group" aria-label="Видимость окон" style={{ top: windowMenuPosition.top, left: windowMenuPosition.left }}>
          <div className="window-menu-heading"><span className="window-menu-heading-icon"><PanelsTopLeft size={16}/></span><span><strong>РАБОЧЕЕ ПРОСТРАНСТВО</strong><small>Показывать или скрывать панели</small></span><button aria-label="Закрыть меню окон" onClick={() => setWindowMenuOpen(false)}><X size={14}/></button></div>
          <div className="window-menu-section">ПАНЕЛИ СОСТОЯНИЯ</div>
          {([['overview', 'Обзор', 'Ход и карта выполнения', Activity], ['structures', 'Структуры', 'Графы и коллекции', Network], ['variables', 'Переменные', 'Значения текущего шага', Braces], ['calls', 'Вызовы', 'Стек и дерево вызовов', GitBranch]] as Array<[WorkspaceTab, string, string, typeof Activity]>).map(([tab, label, description, Icon]) => <label className="window-menu-item" key={tab}><span className={`window-menu-item-icon ${tab}`}><Icon size={15}/></span><span className="window-menu-item-copy"><strong>{label}</strong><small>{description}</small></span><input type="checkbox" checked={layout.openWorkspaceTabs.includes(tab)} onChange={() => toggleWorkspaceTab(tab)}/></label>)}
          <div className="window-menu-section bottom">НИЖНЯЯ ОБЛАСТЬ</div>
          <label className="window-menu-item"><span className="window-menu-item-icon dock"><PanelBottom size={15}/></span><span className="window-menu-item-copy"><strong>Вывод и терминал</strong><small>Консоль программы и shell</small></span><input type="checkbox" checked={layout.dockVisible} onChange={(event) => updateLayout({ dockVisible: event.target.checked, dockCollapsed: false })}/></label>
    </div>}
    <section className="input-panel" aria-label="Ввод программы">
      <div className="input-panel-heading"><strong>СТАНДАРТНЫЙ ВВОД</strong><button onClick={loadInputFile} disabled={state.busy || !workingDirectory}>Загрузить из файла…</button></div>
      <textarea aria-label="Данные стандартного ввода" value={stdinData} onChange={(event) => setStdinData(event.target.value)} rows={2} />
    </section>
    <section className="breakpoint-panel" aria-label="Точки останова"><div className="breakpoint-heading">ТОЧКИ ОСТАНОВА <span>{breakpoints.length} · щёлкните слева от номера строки, чтобы добавить</span></div>{breakpoints.length === 0 ? <div className="breakpoint-empty">Нет точек останова. {state.language === 'python' ? 'Без них записывается полная история выполнения.' : 'Без них отладчик остановится при входе в main.'}</div> : breakpoints.map((bp) => <div className={`breakpoint-row ${bp.enabled ? '' : 'disabled'}`} key={bp.line}><label className="breakpoint-enabled" title="Включить или выключить"><input type="checkbox" checked={bp.enabled} onChange={(event) => state.updateBreakpoint(bp.line, { enabled: event.target.checked })}/><span>Строка {bp.line}</span></label><label className="condition-field"><span>Условие</span><input value={bp.condition} placeholder={state.language === 'python' ? 'например, index == 5' : 'например, i == 5'} onChange={(event) => state.updateBreakpoint(bp.line, { condition: event.target.value })}/></label>{state.language !== 'python' && bp.verified !== undefined && <span className={`breakpoint-verification ${bp.verified ? 'verified' : 'rejected'}`} title={bp.verificationMessage}>{bp.verified ? 'подтверждена GDB' : bp.verificationMessage || 'строка не исполняется'}</span>}<button className="breakpoint-remove" onClick={() => state.removeBreakpoint(bp.line)} title="Удалить точку останова" aria-label={`Удалить точку останова в строке ${bp.line}`}>×</button></div>)}</section>
    <div className={`workspace ${layout.openWorkspaceTabs.length === 0 ? 'editor-only' : ''}`} ref={workspaceRef} style={{ gridTemplateColumns: layout.openWorkspaceTabs.length === 0 ? 'minmax(0, 1fr)' : `${layout.editorRatio}fr 6px ${1 - layout.editorRatio}fr` }}>
      <section className="editor-pane" aria-label="Редактор кода">
        <div className="pane-heading"><span className="pane-title">РЕДАКТОР</span><span className="file-name">{state.language === 'python' ? 'main.py' : state.language === 'cpp' ? 'main.cpp' : 'main.rs'}</span></div>
      <div className="editor-host"><Editor height="100%" language={state.language} theme={editorThemeName} value={state.source} onChange={(value) => { setAiRecognition(null);state.setSource(value ?? ''); }} onMount={(mountedEditor) => { setEditor(mountedEditor); mountedEditor.onMouseDown((event) => { if ((event.target.type === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS || event.target.type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN) && event.target.position) state.toggleBreakpoint(event.target.position.lineNumber); }); }} options={{ fontSize: 14, glyphMargin: true, minimap: { enabled: false }, automaticLayout: true, scrollBeyondLastLine: false, padding: { top: 12 }, wordWrap: 'off', renderLineHighlight: 'line', lineNumbersMinChars: 3, contextmenu: true }} /></div>
      </section>
      {layout.openWorkspaceTabs.length > 0 && <div className="splitter vertical-splitter" role="separator" aria-label="Размер редактора и области состояния" aria-orientation="vertical" aria-valuemin={40} aria-valuemax={80} aria-valuenow={Math.round(layout.editorRatio * 100)} tabIndex={0} onPointerDown={(event) => startSplitterDrag(event, 'columns')} onPointerMove={(event) => moveSplitter(event, 'columns')} onPointerUp={stopSplitterDrag} onPointerCancel={stopSplitterDrag} onKeyDown={(event) => resizeWithKeyboard(event, 'columns')}/>}
      {layout.openWorkspaceTabs.length > 0 && <>
      <section className="visual-pane" aria-label="Состояние выполнения">
        <div className="pane-heading"><span className="pane-title">СОСТОЯНИЕ</span><span>{viewed?.status === 'stopped' ? `перед строкой ${executionLine}` : viewed?.status === 'terminated' ? 'выполнено' : 'ожидание запуска'}</span></div>
        <nav className="workspace-tabs" role="tablist" aria-label="Панели состояния">
          {([['overview', 'Обзор'], ['structures', 'Структуры'], ['variables', 'Переменные'], ['calls', 'Вызовы']] as Array<[WorkspaceTab, string]>).filter(([tab]) => layout.openWorkspaceTabs.includes(tab)).map(([tab, label]) => <div className="workspace-tab" key={tab}><button className="workspace-tab-select" role="tab" aria-selected={layout.workspaceTab === tab} aria-controls={`workspace-${tab}`} onClick={() => selectWorkspaceTab(tab)}>{label}</button><button className="workspace-tab-close" aria-label={`Закрыть панель «${label}»`} title={`Закрыть панель «${label}»`} onClick={() => closeWorkspaceTab(tab)}><X size={12}/></button></div>)}
        </nav>
        <div className="visual-content">
          {viewed?.variablesTruncated && <div className="truncation-note">Список переменных ограничен бюджетом снимка; выполнение и вывод программы не меняются.</div>}
          {layout.workspaceTab === 'overview' && <section id="workspace-overview" role="tabpanel" className="tab-content"><div className="visual-intro">Выберите строку в истории, чтобы сопоставить снимок с кодом. Перемотка показывает сохранённые состояния.</div>{state.history.length > 0 ? <><RuntimePatterns history={state.history.slice(0, state.cursor + 1)}/><RecognitionOverview recognition={aiRecognition} analysisError={aiError}/><ExecutionMap history={state.history.slice(0, state.cursor + 1)} language={state.language} onSelect={(activity) => { setReplaying(false); state.setCursor(activity.lastStep); editor?.revealLineInCenter(activity.line); }}/></> : <div className="empty">Запустите программу, чтобы записать её реальные состояния.</div>}</section>}
          {layout.workspaceTab === 'structures' && <section id="workspace-structures" role="tabpanel" className="tab-content">{viewed ? <Visualizations snapshot={viewed} previous={state.history[state.cursor - 1]} flowchart={flowchart} recognition={aiRecognition} onLine={(line)=>editor?.revealLineInCenter(line)}/> : <div className="empty">Структуры появятся после запуска программы.</div>}</section>}
          {layout.workspaceTab === 'variables' && <section id="workspace-variables" role="tabpanel" className="tab-content">{viewed?.variables?.length ? <div className="variable-grid">{viewed.variables.map((variable, index) => <VariableView key={`${variable.name}-${index}`} variable={variable} changed={changed.has(variable.name)}/>)}</div> : <div className="empty">Для выбранного снимка нет доступных переменных.</div>}</section>}
          {layout.workspaceTab === 'calls' && <section id="workspace-calls" role="tabpanel" className="tab-content"><CallTreeVisualization history={state.history.slice(0, state.cursor + 1)}/><h2>ТЕКУЩИЙ СТЕК ВЫЗОВОВ</h2><div className="stack-list">{viewed?.frames?.map((frame,index) => <div key={frame.id}><strong>{frame.name}{viewed.frames?.slice(0,index).some(f=>f.name===frame.name) && " · рекурсия"}</strong><span>строка {frame.line}</span></div>) ?? <p>Пока нет активного кадра.</p>}</div></section>}
        </div>
      </section>
      </>}
    </div>
    <section className="timeline" aria-label="История выполнения">
      <div className="timeline-head"><strong>ИСТОРИЯ</strong><span>{state.history.length ? `Шаг ${state.cursor + 1} из ${state.history.length}` : 'Нет снимков'}</span></div>
      <div className="timeline-controls"><button onClick={() => state.setCursor(state.cursor - 1)} disabled={state.cursor <= 0}>←</button><button onClick={() => { if (state.cursor >= state.history.length - 1) state.setCursor(0); setReplaying(!replaying); }} disabled={state.history.length < 2}>{replaying ? 'Пауза' : '▶'}</button><input aria-label="Шаг истории выполнения" type="range" min="0" max={Math.max(0, state.history.length - 1)} value={state.cursor} disabled={!state.history.length} onChange={(event) => { setReplaying(false); state.setCursor(Number(event.target.value)); }}/><button onClick={() => state.setCursor(state.cursor + 1)} disabled={state.cursor >= state.history.length - 1}>→</button>
        <div className="speed-picker" ref={speedPickerRef}>
          <button className="speed-picker-trigger" onClick={toggleSpeedMenu} aria-haspopup="menu" aria-expanded={speedMenuOpen} aria-label={`Скорость воспроизведения ${selectedSpeed.label}`}><Gauge size={15}/><span><small>СКОРОСТЬ</small><strong>{selectedSpeed.label}</strong></span><ChevronDown size={12} className={speedMenuOpen ? 'speed-chevron open' : 'speed-chevron'}/></button>
          {speedMenuOpen && <div className="language-menu speed-menu" role="menu" aria-label="Скорость воспроизведения" style={{ top: speedMenuPosition.top, left: speedMenuPosition.left }}>{PLAYBACK_SPEEDS.map((speed) => <button key={speed.label} role="menuitemradio" aria-checked={playbackMs === speed.milliseconds} className={playbackMs === speed.milliseconds ? 'selected' : ''} onClick={() => choosePlaybackSpeed(speed.milliseconds)}><span className="speed-option-value">{speed.label}</span><span className="language-option-copy"><strong>{speed.label}</strong><small>{speed.detail}</small></span>{playbackMs === speed.milliseconds && <Check size={15} className="language-check"/>}</button>)}</div>}
        </div>
        <small>{state.language === 'python' ? 'Снимки Python · без живой паузы' : 'Сохранённые остановки GDB'}</small></div>
    </section>
    {layout.dockVisible && !layout.dockCollapsed && <div className="splitter horizontal-splitter" role="separator" aria-label="Высота нижней панели" aria-orientation="horizontal" aria-valuemin={112} aria-valuemax={500} aria-valuenow={layout.dockHeight} tabIndex={0} onPointerDown={(event) => startSplitterDrag(event, 'dock')} onPointerMove={(event) => moveSplitter(event, 'dock')} onPointerUp={stopSplitterDrag} onPointerCancel={stopSplitterDrag} onKeyDown={(event) => resizeWithKeyboard(event, 'dock')}/>}
      <section className={`bottom-dock ${layout.dockVisible ? '' : 'hidden'} ${layout.dockCollapsed ? 'collapsed' : ''}`} style={{ height: layout.dockVisible ? (layout.dockCollapsed ? 34 : layout.dockHeight) : 0 }} aria-label="Нижняя панель">
        <header className="dock-header">
          <div className="dock-tabs" role="tablist" aria-label="Нижние панели">
            <button role="tab" aria-selected={layout.dockTab === 'output'} aria-controls="dock-output" onClick={() => selectDockTab('output')}>Вывод программы</button>
            <button role="tab" aria-selected={layout.dockTab === 'terminal'} aria-controls="dock-terminal" onClick={() => selectDockTab('terminal')}><SquareTerminal size={14}/>Терминал</button>
          </div>
          <div className="dock-actions">{layout.dockTab === 'terminal' && <><span className={`terminal-status ${terminalStatus}`}>{terminalStatus === 'running' ? 'работает' : terminalStatus === 'starting' ? 'запуск…' : terminalStatus === 'exited' ? 'завершён' : 'не запущен'}</span>{terminalStatus === 'running' && <button className="terminal-stop" onClick={() => void stopTerminal()} title="Завершить сеанс терминала">Стоп</button>}{terminalStatus === 'exited' && <button onClick={() => { terminalRef.current?.clear(); void startTerminal(); }} title="Перезапустить терминал" aria-label="Перезапустить терминал"><RotateCw size={14}/></button>}</>}<button onClick={() => updateLayout({ dockCollapsed: !layout.dockCollapsed })} title={layout.dockCollapsed ? 'Развернуть панель' : 'Свернуть панель'} aria-label={layout.dockCollapsed ? 'Развернуть панель' : 'Свернуть панель'}>{layout.dockCollapsed ? <ChevronUp size={15}/> : <ChevronDown size={15}/>}</button><button onClick={() => updateLayout({ dockVisible: false })} title="Закрыть нижнюю панель" aria-label="Закрыть нижнюю панель"><X size={15}/></button></div>
        </header>
        <div className={`dock-content ${layout.dockCollapsed ? 'collapsed' : ''}`}>
          <div id="dock-output" role="tabpanel" className={`dock-panel-body ${layout.dockTab === 'output' ? 'active' : ''}`} aria-hidden={layout.dockTab !== 'output'}><div className="output-scroll">{state.current?.traceTruncated && <pre className="trace-notice">В истории показаны первые {state.current.traceLimit ?? 300} снимков. Программа продолжила выполнение; итоговый вывод сохранён.</pre>}{(viewedError || (state.language === 'python' && state.error)) && <pre className="error">{viewedError || state.error}</pre>}<pre>{viewedOutput || 'Результат выполнения программы появится здесь.'}</pre></div></div>
          <div id="dock-terminal" role="tabpanel" className={`dock-panel-body terminal-panel ${layout.dockTab === 'terminal' ? 'active' : ''}`} aria-hidden={layout.dockTab !== 'terminal'}><div className="terminal-host" ref={terminalHostRef}/></div>
        </div>
      </section>
    {themeDialogOpen && <div className="theme-backdrop" onMouseDown={(event) => { if (event.target === event.currentTarget) setThemeDialogOpen(false); }}>
      <section className="theme-dialog" role="dialog" aria-modal="true" aria-labelledby="theme-dialog-title">
        <div className="theme-dialog-head"><div><span className="dialog-eyebrow">НАСТРОЙКИ ИНТЕРФЕЙСА</span><h2 id="theme-dialog-title">Настройки</h2></div><button onClick={() => setThemeDialogOpen(false)} aria-label="Закрыть">×</button></div>
        <p>Выберите готовую тему</p>
        <div className="theme-preset-grid">{THEME_PRESETS.map((preset) => <button key={preset.id} className="theme-preset" aria-pressed={appearance.themeId === preset.id} onClick={() => setAppearance((current) => ({ ...current, themeId: preset.id }))}>
          <span className="theme-swatches" aria-hidden="true"><i style={{ background: preset.colors.background }}/><i style={{ background: preset.colors.panel }}/><i style={{ background: preset.colors.accent }}/></span><span className="theme-preset-name">{preset.name}</span>
        </button>)}<button className="theme-preset" aria-pressed={appearance.themeId === 'custom'} onClick={() => setAppearance((current) => ({ ...current, themeId: 'custom' }))}>
          <span className="theme-swatches" aria-hidden="true"><i style={{ background: appearance.customColors.background }}/><i style={{ background: appearance.customColors.panel }}/><i style={{ background: appearance.customColors.accent }}/></span><span className="theme-preset-name">Своя</span>
        </button></div>
        <p className="theme-custom-title">Своя цветовая схема</p>
        <div className="theme-color-grid">{([
          ['background', 'Фон'], ['panel', 'Панели'], ['accent', 'Акцент'], ['text', 'Текст'],
        ] as [keyof ThemeBase, string][]).map(([key, label]) => <label key={key}>{label}<input type="color" value={appearance.customColors[key]} aria-label={label} onChange={(event) => setAppearance((current) => ({ themeId: 'custom', customColors: { ...current.customColors, [key]: event.target.value } }))}/></label>)}</div>
        <div className="theme-dialog-note">Выбор сохраняется на этом компьютере. Изменения цветов кода применяются и в редакторе.</div>
        <section className="ai-settings" aria-labelledby="ai-settings-title">
          <p className="theme-custom-title" id="ai-settings-title">Распознавание алгоритмов</p>
          <label className="ai-model-select">Источник анализа<select value={aiMode} onChange={(event) => setAiMode(event.target.value as 'off'|'local'|'api')}><option value="off">Выключено</option><option value="local">Локальная GGUF-модель</option><option value="api">API-провайдер</option></select></label>
          <p className="ai-settings-help">Распознавание возвращает только тип алгоритма и рекомендацию представления. Фактические значения и состояния всегда берутся из трассировки.</p>
          {aiMode==='local'&&<label className="ai-model-select">Локальная модель<select value={aiSelected} onChange={(event) => setAiSelected(event.target.value)}><option value="">Не выбрана</option>{aiModels.filter((model) => model.installed).map((model) => <option key={model.id} value={model.id}>{model.name}</option>)}</select></label>}
          <div className="ai-model-directory"><div><strong>Папка моделей</strong><span title={aiModelDirectory}>{aiModelDirectory||'Загрузка пути…'}</span></div><button className="ai-import" disabled={!!aiDownload} onClick={async()=>{const selected=await open({directory:true,multiple:false,title:'Выберите папку для GGUF-моделей'});if(typeof selected==='string'){try{const path=await invoke<string>('ai_set_model_directory',{path:selected});localStorage.setItem('algo-view.model-directory',path);setAiModelDirectory(path);const models=await invoke<AiModel[]>('ai_models');setAiModels(models);if(aiSelected&&!models.some(model=>model.id===aiSelected&&model.installed))setAiSelected('');}catch(error){setAiError(String(error));}}}}>Выбрать папку…</button></div>
          <div className="ai-model-list">{aiModels.map((model) => <article key={model.id}>
            <div className="ai-model-row"><div className="ai-model-description"><strong>{model.name}</strong><span>{model.size} · {model.license} · {model.source}</span></div><div className="ai-model-actions">
              {model.installed ? <button title="Удалить модель" aria-label={`Удалить ${model.name}`} disabled={!!aiDownload} onClick={() => void invoke('ai_remove_model',{id:model.id}).then(() => {if(aiSelected===model.id)setAiSelected('');return invoke<AiModel[]>('ai_models').then(setAiModels);}).catch((error:unknown)=>setAiError(String(error)))}><Trash2 size={15}/></button> : <>
                {aiDownload?.id===model.id ? <button disabled={aiDownload.cancelled} onClick={()=>void invoke('ai_cancel_download')}>Пауза</button> : <button disabled={!!aiDownload} onClick={() => { void invoke('ai_start_download',{id:model.id}).then(() => setAiDownload({id:model.id,done:model.resumable_bytes,total:0,cancelled:false,finished:false})).catch((e:unknown)=>setAiError(String(e))); }}>{model.resumable_bytes>0?'Продолжить':'Скачать'}</button>}
                {model.resumable_bytes>0&&<button title="Удалить сохранённую часть" aria-label={`Удалить сохранённую часть ${model.name}`} disabled={!!aiDownload} onClick={()=>void invoke('ai_remove_partial',{id:model.id}).then(()=>invoke<AiModel[]>('ai_models').then(setAiModels)).catch((error:unknown)=>setAiError(String(error)))}><Trash2 size={15}/></button>}
              </>}
            </div></div>
            {aiDownload?.id===model.id ? <DownloadStatus download={aiDownload} name={model.name}/> : !model.installed&&model.resumable_bytes>0&&<span>Сохранено: {(model.resumable_bytes/1024/1024).toFixed(1)} MiB</span>}
          </article>)}</div>
          <button className="ai-import" disabled={!!aiDownload} onClick={async () => {const file=await open({multiple:false,filters:[{name:'GGUF',extensions:['gguf']}],title:'Импортировать GGUF-модель'});if(typeof file==='string'){try{await invoke('ai_import_model',{path:file});await invoke<AiModel[]>('ai_models').then(setAiModels);}catch(e){setAiError(String(e));}}}}>Импортировать файл GGUF…</button>
          <div className="ai-api-settings">
            <p className="theme-custom-title">Подключение API</p>
            <label className="ai-model-select">Провайдер<select value={apiProvider} onChange={(event)=>{const next=event.target.value as ApiProvider;setApiProvider(next);setApiModel(localStorage.getItem(`algo-view.ai-api-model.${next}`)??API_DEFAULTS[next].model);setApiKeyDraft('');}}>{Object.entries(API_DEFAULTS).map(([id,info])=><option key={id} value={id}>{info.label}</option>)}</select></label>
            <label className="ai-model-select">Режим анализа<select value={apiMode} onChange={event=>{
              setApiMode(event.target.value);
              localStorage.setItem("algo-view.api-mode",event.target.value);
            }}>
              <option value="economy">Экономичный · первые 480 символов</option>
              <option value="balanced">Сбалансированный · первые 960 символов</option>
              <option value="accurate">Точный · первые 1600 символов</option>
            </select></label>
            <label className="ai-model-select">Имя модели<input value={apiModel} onChange={(event)=>setApiModel(event.target.value)} placeholder={API_DEFAULTS[apiProvider].model} autoComplete="off"/></label>
            {apiProvider==='qwen'&&<label className="ai-model-select">HTTPS endpoint<input value={apiEndpoint} onChange={(event)=>{setApiEndpoint(event.target.value);}} placeholder={QWEN_ENDPOINT_DEFAULT} spellCheck={false}/></label>}
            <p className="ai-settings-help">Ключ хранится в системном хранилище секретов ОС. {apiProvider==='qwen'?'Ключ Qwen и endpoint должны относиться к одному региону Alibaba Cloud. ':''}Поддерживается только HTTPS.</p>
            <label className="ai-model-select">API-ключ<input type="password" value={apiKeyDraft} onChange={(event)=>setApiKeyDraft(event.target.value)} placeholder={apiHasKey?'Ключ сохранён · введите новый для замены':'Вставьте API-ключ'} autoComplete="new-password"/></label>
            <div className="ai-api-actions"><button disabled={!apiKeyDraft.trim()} onClick={()=>void invoke('ai_save_api_key',{provider:apiProvider,key:apiKeyDraft}).then(()=>{setApiKeyDraft('');setApiHasKey(true);setAiError('');}).catch((error:unknown)=>setAiError(String(error)))}>Сохранить ключ</button>{apiHasKey&&<button onClick={()=>void invoke('ai_delete_api_key',{provider:apiProvider}).then(()=>{setApiHasKey(false);setApiKeyDraft('');}).catch((error:unknown)=>setAiError(String(error)))}>Удалить ключ</button>}<span>{apiHasKey?'Ключ сохранён в хранилище ОС':'Ключ не сохранён'}</span></div>
            <p className="ai-api-disclosure">При API-анализе исходный код уйдёт выбранному провайдеру. Условия обработки и возможная тарификация зависят от него.</p>
          </div>
          {aiError && <p className="ai-settings-error" role="alert">{aiError}</p>}
        </section>
      </section>
    </div>}
  </main>;
}

export default App;
