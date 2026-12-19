export type Frame = { id: number; name: string; line: number; source?: { path?: string } };
export type Variable = {
  name: string; value: string; type?: string; variablesReference: number; children?: Variable[];
  objectId?: string; referenceTo?: string; childrenTruncated?: boolean; childrenOmitted?: number;
};
export type Snapshot = {
  status: 'stopped' | 'terminated' | 'disconnected';
  reason?: string; frames?: Frame[]; variables?: Variable[]; variablesTruncated?: boolean; output?: string;
  traceTruncated?: boolean; traceLimit?: number;
  breakpoints?: Array<{ line: number; verified: boolean; message?: string }>;
  error?: string;
};

export type LineActivity = { line: number; visits: number; changedValues: number; lastStep: number };

export function executionActivity(history: Snapshot[]): LineActivity[] {
  const lines = new Map<number, LineActivity>();
  history.forEach((snapshot, step) => {
    const line = snapshot.frames?.[0]?.line;
    if (!line || !Number.isInteger(line) || line < 1) return;
    const activity = lines.get(line) ?? { line, visits: 0, changedValues: 0, lastStep: step };
    activity.visits++;
    activity.lastStep = step;
    if (step > 0) activity.changedValues += changedNames(history[step - 1], snapshot).size;
    lines.set(line, activity);
  });
  return [...lines.values()].sort((left, right) => right.visits - left.visits || left.line - right.line);
}

export type Edge = { from: string; to: string; weight?: string };
export type InferredGraph = {
  name: string; nodes: string[]; edges: Edge[]; directed: boolean;
  source: 'adjacency' | 'edge-list' | 'matrix' | 'records' | 'object-references';
  layout?: 'tree' | 'list'; truncated?: boolean;
};

export function containsTruncation(variable: Variable): boolean {
  return !!variable.childrenTruncated || !!variable.children?.some(containsTruncation);
}

export function scalarNumber(variable: Variable): number | undefined {
  if (!variable.value.trim() || variable.children?.length) return undefined;
  const value = Number(variable.value.trim());
  return Number.isFinite(value) ? value : undefined;
}

export function displayScalar(variable: Variable): string | undefined {
  if (variable.children?.length) return undefined;
  const value = variable.value.trim();
  if (value === 'None' || value === 'True' || value === 'False' || value === 'null' || value === 'undefined') return value;
  if (/^(['"]).*\1$/s.test(value)) {
    const body = value.slice(1, -1);
    return value[0] === '"' ? (() => { try { return JSON.parse(value) as string; } catch { return body; } })() : body.replaceAll("\\'", "'").replaceAll('\\\\', '\\');
  }
  if (Number.isFinite(Number(value))) return value;
  return undefined;
}

export function numericSequence(variable: Variable): number[] | undefined {
  if (!isSequence(variable) || !variable.children?.length) return undefined;
  const values = variable.children.map(scalarNumber);
  return values.every((value): value is number => value !== undefined) ? values : undefined;
}

export function categoricalSequence(variable: Variable): string[] | undefined {
  if (!isSequence(variable) || !variable.children?.length || numericSequence(variable)) return undefined;
  const values = variable.children.map(displayScalar);
  return values.every((value): value is string => value !== undefined) ? values : undefined;
}

export function mappingEntries(variable: Variable): Array<[string, string]> | undefined {
  if (!isMappingVariable(variable)) return undefined;
  return mappingChildren(variable).map((entry) => [mappingKey(entry), entry.children?.length ? `${entry.type ?? 'object'} (${entry.children.length})` : entry.value]);
}

function mappingChildren(variable: Variable): Variable[] {
  const children = variable.children ?? [];
  if (!children.length || children.some((entry) => !/^(?:key|val)\d+$/.test(entry.name))) return children;
  const byIndex = new Map<string, { key?: Variable; value?: Variable }>();
  for (const entry of children) {
    const match = /^(key|val)(\d+)$/.exec(entry.name)!;
    const pair = byIndex.get(match[2]) ?? {};
    pair[match[1] === 'key' ? 'key' : 'value'] = entry;
    byIndex.set(match[2], pair);
  }
  return [...byIndex.values()].flatMap(({ key, value }) => key && value ? [{ ...value, name: key.value, value: value.value }] : []);
}

function isMappingVariable(variable: Variable): boolean {
  const type = (variable.type ?? '').toLowerCase();
  return ['dict', 'mapping', 'defaultdict', 'orderedict', 'hashmap', 'btreemap'].some((name) => type.includes(name))
    || /^hashmap\(/i.test(variable.value.trim())
    || (variable.children?.some((child) => /^key\d+$/.test(child.name)) && variable.children?.some((child) => /^val\d+$/.test(child.name))) === true;
}

function mappingKey(entry: Variable): string {
  const raw = entry.name.match(/^\[(.*)\]$/)?.[1] ?? entry.name;
  return displayScalar({ ...entry, name: raw, value: raw, children: undefined }) ?? raw;
}

export function matrixValues(variable: Variable): number[][] | undefined {
  if (!isSequence(variable) || !variable.children?.length || variable.childrenTruncated) return undefined;
  const rows = variable.children.map((row) => numericSequence(row));
  if (variable.children.some((row) => row.childrenTruncated) || rows.some((row) => !row || row.length === 0) || rows.length > 48 || rows.some((row) => row!.length !== rows[0]!.length) || rows[0]!.length > 48) return undefined;
  return rows as number[][];
}

const builtinContainers = new Set(['list', 'tuple', 'dict', 'set', 'frozenset', 'deque']);

export function inferObjectGraph(variable: Variable): InferredGraph | undefined {
  const nodes: string[] = [];
  const labels = new Map<string, string>();
  const edges: Edge[] = [];
  const addNode = (id: string, label: string) => {
    if (!labels.has(id)) { nodes.push(id); labels.set(id, label); }
  };
  const visit = (item: Variable, parentObject: string | undefined, path: string[]) => {
    const type = (item.type ?? '').toLowerCase();
    const isCustomObject = !!item.objectId && !builtinContainers.has(type) && !['str', 'int', 'float', 'bool', 'none', 'bytes'].includes(type);
    let owner = parentObject;
    if (isCustomObject && item.objectId) {
      addNode(item.objectId, `${item.type} · ${path.at(-1) ?? item.name}`);
      if (!item.referenceTo && parentObject && parentObject !== item.objectId) edges.push({ from: parentObject, to: item.objectId, weight: item.name });
      owner = item.objectId;
    }
    if (item.referenceTo) {
      addNode(item.referenceTo, `${item.type} · ссылка`);
      if (parentObject) edges.push({ from: parentObject, to: item.referenceTo, weight: item.name });
    }
    for (const child of item.children ?? []) visit(child, owner, [...path, child.name]);
  };
  visit(variable, undefined, [variable.name]);
  if (nodes.length < 2 || edges.length === 0) return undefined;

  const incoming = new Map(nodes.map((node) => [node, 0]));
  const adjacent = new Map(nodes.map((node) => [node, new Set<string>()]));
  for (const edge of edges) {
    incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1);
    adjacent.get(edge.from)?.add(edge.to);
    adjacent.get(edge.to)?.add(edge.from);
  }
  const roots = nodes.filter((node) => incoming.get(node) === 0);
  const reached = new Set<string>(nodes.length ? [nodes[0]] : []);
  const queue = [...reached];
  for (const node of queue) for (const neighbor of adjacent.get(node) ?? []) if (!reached.has(neighbor)) { reached.add(neighbor); queue.push(neighbor); }
  const connected = reached.size === nodes.length;
  const isList = connected && nodes.every((node) => (adjacent.get(node)?.size ?? 0) <= 2) && edges.length >= nodes.length - 1;
  const treeFieldNames = edges.some((edge) => /left|right|child/i.test(edge.weight ?? ''));
  const isTree = connected && roots.length === 1 && nodes.every((node) => node === roots[0] || incoming.get(node) === 1) && edges.length === nodes.length - 1 && (treeFieldNames || nodes.some((node) => (adjacent.get(node)?.size ?? 0) > 2));
  const layout = isTree ? 'tree' : isList ? 'list' : undefined;
  const names = new Map(nodes.map((node, index) => [node, `${labels.get(node) ?? node} #${index + 1}`]));
  return {
    name: variable.name,
    nodes: nodes.map((node) => names.get(node)!),
    edges: edges.map((edge) => ({ from: names.get(edge.from)!, to: names.get(edge.to)!, weight: edge.weight })),
    directed: true, source: 'object-references', layout, truncated: containsTruncation(variable),
  };
}

export function inferGraph(variable: Variable): InferredGraph | undefined {
  const nodes = new Set<string>();
  const edges: Edge[] = [];
  const addEdge = (from: string, to: string, weight?: string) => {
    nodes.add(from); nodes.add(to); edges.push(weight === undefined ? { from, to } : { from, to, weight });
  };
  const children = mappingChildren(variable);
  const isContainer = (item: Variable) => ['list', 'tuple', 'set', 'frozenset', 'array'].includes((item.type ?? '').toLowerCase()) || isSequence(item);
  const isMapping = (item: Variable) => isMappingVariable(item) || (item.type ?? '').toLowerCase().includes('map');

  // An adjacency map/dict has node keys mapped to lists of neighboring nodes.
  if (isMapping(variable)) {
    const adjacency = children.length > 0 && children.every((entry) => isContainer(entry) || isMapping(entry) || entry.value.trim() === '[]');
    if (adjacency) {
      for (const entry of children) {
        const key = mappingKey(entry);
        const from = displayScalar({ ...entry, name: key, value: key, children: undefined }) ?? key;
        nodes.add(from);
        if (isMapping(entry)) {
          for (const neighbor of entry.children ?? []) {
            const neighborKey = mappingKey(neighbor);
            const to = displayScalar({ ...neighbor, name: neighborKey, value: neighborKey, children: undefined });
            const weight = displayScalar(neighbor);
            if (to !== undefined) addEdge(from, to, weight);
          }
          continue;
        }
        for (const neighbor of entry.children ?? []) {
          const parts = neighbor.children ?? [];
          if (parts.length >= 2 && isContainer(neighbor)) {
            const to = displayScalar(parts[0]);
            const weight = displayScalar(parts[1]);
            if (to !== undefined) addEdge(from, to, weight);
          } else {
            const to = displayScalar(neighbor);
            if (to !== undefined) addEdge(from, to);
          }
        }
      }
      if (nodes.size > 0) {
        const connections = new Set(edges.map((edge) => `${edge.from}\0${edge.to}\0${edge.weight ?? ''}`));
        const directed = edges.some((edge) => !connections.has(`${edge.to}\0${edge.from}\0${edge.weight ?? ''}`));
        return { name: variable.name, nodes: [...nodes], edges, directed, source: 'adjacency', truncated: containsTruncation(variable) };
      }
    }
  }

  // A square 0/1 matrix is unambiguous enough to infer as a graph.
  const matrix = matrixValues(variable);
  if (matrix && matrix.length === matrix[0]?.length && matrix.every((row) => row.every((cell) => cell === 0 || cell === 1))) {
    matrix.forEach((row, i) => row.forEach((connected, j) => { if (connected) addEdge(String(i), String(j)); }));
    if (edges.length > 0) {
      const directed = matrix.some((row, i) => row.some((cell, j) => cell !== matrix[j][i]));
      return { name: variable.name, nodes: matrix.map((_, i) => String(i)), edges, directed, source: 'matrix', truncated: containsTruncation(variable) };
    }
  }

  // A list of pairs/triples is a common user-defined edge-list representation.
  if (isContainer(variable)) {
    const records = children.map((item) => item.children ?? []);
    if (records.length > 0 && records.every((parts) => parts.length >= 2 && parts.length <= 3 && parts.slice(0, 2).every((part) => displayScalar(part) !== undefined))) {
      for (const parts of records) {
        const from = displayScalar(parts[0])!;
        const to = displayScalar(parts[1])!;
        const weight = parts.length === 3 ? displayScalar(parts[2]) : undefined;
        addEdge(from, to, weight);
      }
      return { name: variable.name, nodes: [...nodes], edges, directed: true, source: 'edge-list', truncated: containsTruncation(variable) };
    }
  }

  // Lists of objects with recognizable endpoint fields can be drawn without
  // assuming a particular edge class or algorithm.
  const endpointNames = { from: ['from', 'source', 'u', 'start'], to: ['to', 'target', 'v', 'end'] };
  const records = children.map((item) => item.children ?? []);
  if (records.length > 0 && records.every((fields) => {
    const names = fields.map((field) => field.name.replace(/^['"]|['"]$/g, '').toLowerCase());
    return endpointNames.from.some((name) => names.includes(name)) && endpointNames.to.some((name) => names.includes(name));
  })) {
    for (const fields of records) {
      const field = (names: string[]) => fields.find((item) => names.includes(item.name.replace(/^['"]|['"]$/g, '').toLowerCase()));
      const from = displayScalar(field(endpointNames.from)!);
      const to = displayScalar(field(endpointNames.to)!);
      if (from !== undefined && to !== undefined) addEdge(from, to);
    }
    if (edges.length > 0) return { name: variable.name, nodes: [...nodes], edges, directed: true, source: 'records', truncated: containsTruncation(variable) };
  }
  return undefined;
}

export function variableAtPath(snapshot: Snapshot | undefined, path: string[]): Variable | undefined {
  if (!path.length) return undefined;
  let value = snapshot?.variables?.find((variable) => variable.name === path[0]);
  for (const part of path.slice(1)) value = value?.children?.find((child) => child.name === part);
  return value;
}

export function changedSequenceIndices(previous: Snapshot | undefined, current: Snapshot, path: string[]): Set<number> {
  const before = variableAtPath(previous, path);
  const after = variableAtPath(current, path);
  const beforeValues = before && numericSequence(before);
  const afterValues = after && numericSequence(after);
  if (!afterValues || !beforeValues) return new Set();
  return new Set(afterValues.flatMap((value, index) => beforeValues?.[index] !== value ? [index] : []));
}

export function changedCollectionIndices(previous: Snapshot | undefined, current: Snapshot, path: string[]): Set<number> {
  const before = variableAtPath(previous, path)?.children ?? [];
  const after = variableAtPath(current, path)?.children ?? [];
  return new Set(after.flatMap((item, index) => {
    const old = before[index];
    return !old || old.value !== item.value || old.type !== item.type || old.objectId !== item.objectId || old.referenceTo !== item.referenceTo ? [index] : [];
  }));
}

export function changedMatrixCells(previous: Snapshot | undefined, current: Snapshot, path: string[]): Set<string> {
  const before = variableAtPath(previous, path);
  const after = variableAtPath(current, path);
  const oldMatrix = before && matrixValues(before);
  const newMatrix = after && matrixValues(after);
  if (!oldMatrix || !newMatrix) return new Set();
  const cells = new Set<string>();
  newMatrix.forEach((row, i) => row.forEach((value, j) => { if (oldMatrix[i]?.[j] !== value) cells.add(`${i}:${j}`); }));
  return cells;
}

export function changedGraphEdges(previous: Snapshot | undefined, current: Snapshot, path: string[]): Set<string> {
  const oldValue = variableAtPath(previous, path);
  const newValue = variableAtPath(current, path);
  const oldGraph = oldValue && (inferGraph(oldValue) ?? inferObjectGraph(oldValue));
  const newGraph = newValue && (inferGraph(newValue) ?? inferObjectGraph(newValue));
  if (!newGraph) return new Set();
  const key = (edge: Edge) => JSON.stringify([edge.from, edge.to, edge.weight ?? '']);
  const oldEdges = new Set((oldGraph?.edges ?? []).map(key));
  return new Set(newGraph.edges.filter((edge) => !oldEdges.has(key(edge))).map(key));
}

export type VisualizationCandidate = {
  variable: Variable; path: string[]; graph?: InferredGraph; matrix?: number[][]; sequence?: number[];
  categories?: string[]; mapping?: Array<[string, string]>; heap?: number[];
};

export function visualizationCandidates(snapshot: Snapshot | null): VisualizationCandidate[] {
  const result: VisualizationCandidate[] = [];
  const visit = (variable: Variable, path: string[]) => {
    if (result.length >= 16) return;
    const graph = inferGraph(variable);
    const objectGraph = graph ? undefined : inferObjectGraph(variable);
    const matrix = matrixValues(variable);
    const sequence = graph || objectGraph || matrix ? undefined : numericSequence(variable);
    const categories = graph || objectGraph || matrix || sequence ? undefined : categoricalSequence(variable);
    const mapping = graph || objectGraph || matrix || sequence || categories ? undefined : mappingEntries(variable);
    const heap = sequence && /heap|tree/i.test(variable.name) ? sequence : undefined;
    if (graph || objectGraph || matrix || sequence || categories || mapping) {
      result.push({ variable, path, graph: graph ?? objectGraph, matrix, sequence, categories, mapping, heap });
      return;
    }
    for (const child of variable.children ?? []) visit(child, [...path, child.name]);
  };
  for (const variable of snapshot?.variables ?? []) visit(variable, [variable.name]);
  return result;
}

export type CallTreeNode = { id: string; name: string; line: number; steps: number; children: CallTreeNode[] };

export function callTree(history: Snapshot[]): CallTreeNode[] {
  const roots: CallTreeNode[] = [];
  let priorFrames: Frame[] = [];
  let priorNodes: CallTreeNode[] = [];
  let occurrence = 0;
  for (const snapshot of history) {
    const frames = [...(snapshot.frames ?? [])].reverse();
    let shared = 0;
    while (shared < priorFrames.length && shared < frames.length && priorFrames[shared].id === frames[shared].id) shared++;
    const nodes = priorNodes.slice(0, shared);
    let siblings = shared ? nodes[shared - 1].children : roots;
    for (const frame of frames.slice(shared)) {
      const node: CallTreeNode = { id: `call-${occurrence++}`, name: frame.name, line: frame.line, steps: 0, children: [] };
      siblings.push(node);
      nodes.push(node);
      siblings = node.children;
    }
    frames.forEach((frame, index) => {
      const node = nodes[index];
      if (node) { node.steps++; node.line = frame.line; }
    });
    priorFrames = frames;
    priorNodes = nodes;
  }
  return roots;
}

export function isSequence(variable: Variable): boolean {
  return !!variable.children?.length && variable.children.every((child, index) =>
    child.name === `[${index}]` || child.name === String(index));
}

export function changedNames(previous: Snapshot | undefined, current: Snapshot): Set<string> {
  const before = new Map(previous?.variables?.map((variable) => [variable.name, JSON.stringify(variable)]) ?? []);
  return new Set(current.variables?.filter((variable) => before.get(variable.name) !== JSON.stringify(variable)).map((variable) => variable.name) ?? []);
}

export function appendSnapshot(history: Snapshot[], snapshot: Snapshot, limit = 500): Snapshot[] {
  if (snapshot.status === 'disconnected') return history;
  return [...history, snapshot].slice(-limit);
}
