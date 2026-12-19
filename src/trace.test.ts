import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { appendSnapshot, changedNames, executionActivity, inferGraph, inferObjectGraph, isSequence, mappingEntries, type Snapshot, type Variable } from './trace.ts';
import { analyzeRuntimePatterns } from './patterns.ts';

const element = (name: string, value: string): Variable => ({ name, value, variablesReference: 0 });
test('recognizes indexed runtime children without treating object fields as an array', () => {
  assert.equal(isSequence({ ...element('values', '{...}'), children: [element('[0]', '3'), element('[1]', '5')] }), true);
  assert.equal(isSequence({ ...element('node', '{...}'), children: [element('left', '3')] }), false);
});
test('records bounded real snapshots and detects changed variable values', () => {
  const first: Snapshot = { status: 'stopped', variables: [element('value', '3')] };
  const second: Snapshot = { status: 'stopped', variables: [element('value', '5')] };
  assert.deepEqual([...changedNames(first, second)], ['value']);
  assert.deepEqual(appendSnapshot([first], second, 1), [second]);
  assert.deepEqual(appendSnapshot([first], { status: 'disconnected' }), [first]);
});
test('builds a source-line activity map only from recorded runtime snapshots', () => {
  const history: Snapshot[] = [
    { status: 'stopped', frames: [{ id: 1, name: 'main', line: 2 }], variables: [element('i', '0')] },
    { status: 'stopped', frames: [{ id: 1, name: 'main', line: 3 }], variables: [element('i', '0')] },
    { status: 'stopped', frames: [{ id: 1, name: 'main', line: 2 }], variables: [element('i', '1')] },
    { status: 'terminated' },
  ];
  assert.deepEqual(executionActivity(history), [
    { line: 2, visits: 2, changedValues: 1, lastStep: 2 },
    { line: 3, visits: 1, changedValues: 0, lastStep: 1 },
  ]);
});
test('visualizes a Rust HashMap adjacency graph from debugger-captured Vec values', () => {
  const graph: Variable = {
    name: 'graph',
    value: 'HashMap(size=3)',
    variablesReference: 1,
    children: [
      element('key0', '0'),
      { name: 'val0', type: 'alloc::vec::Vec<i32>', value: 'Vec(size=2)', variablesReference: 2, children: [element('[0]', '1'), element('[1]', '2')] },
      element('key1', '1'),
      { name: 'val1', type: 'alloc::vec::Vec<i32>', value: 'Vec(size=1)', variablesReference: 3, children: [element('[0]', '2')] },
      element('key2', '2'),
      { name: 'val2', type: 'alloc::vec::Vec<i32>', value: 'Vec(size=1)', variablesReference: 4, children: [element('[0]', '0')] },
    ],
  };
  assert.deepEqual(mappingEntries(graph)?.map(([key]) => key), ['0', '1', '2']);
  assert.deepEqual(inferGraph(graph)?.edges.map(({ from, to }) => [from, to]), [['0', '1'], ['0', '2'], ['1', '2'], ['2', '0']]);
});
test('recognizes sorting only when real snapshots preserve values and reduce disorder', () => {
  const arrays = [[4, 1, 3, 2], [1, 4, 3, 2], [1, 3, 4, 2], [1, 2, 3, 4]];
  const history: Snapshot[] = arrays.map((values) => ({ status: 'stopped', variables: [{ ...element('values', '{...}'), children: values.map((value, index) => element(`[${index}]`, String(value))) }] }));
  const patterns = analyzeRuntimePatterns(history);
  assert.equal(patterns[0]?.title, 'Преобразование похоже на сортировку');
  assert.match(patterns[0]!.evidence.join(' '), /тот же набор значений/);
  const nameOnly: Snapshot[] = [{ status: 'stopped', variables: [element('heap', '4')] }, { status: 'stopped', variables: [element('heap', '3')] }];
  assert.equal(analyzeRuntimePatterns(nameOnly).some((pattern) => pattern.title.includes('сортиров')), false);
  const variants = [
    [[3, 9, 5, 7], [9, 3, 7, 5], [9, 7, 3, 5], [9, 7, 5, 3]],
    [[4, 1, 4, 2], [1, 4, 4, 2], [1, 4, 2, 4], [1, 2, 4, 4]],
  ];
  for (const samples of variants) {
    const trace:Snapshot[]=samples.map((values)=>({status:'stopped',variables:[{...element('items','{...}'),children:values.map((value,index)=>element(`[${index}]`,String(value)))}]}));
    assert.equal(analyzeRuntimePatterns(trace).some((pattern)=>pattern.title.includes('сортиров')),true);
  }
});
test('recognizes binary search from sorted data and a shrinking midpoint interval', () => {
  const array = [2, 4, 6, 8, 10, 12, 14];
  const ranges = [[0, 6, 3], [0, 2, 1], [2, 2, 2]];
  const history: Snapshot[] = ranges.map(([low, high, mid]) => ({ status: 'stopped', variables: [
    { ...element('values', '{...}'), children: array.map((value, index) => element(`[${index}]`, String(value))) },
    element('low', String(low)), element('high', String(high)), element('mid', String(mid)),
  ] }));
  assert.equal(analyzeRuntimePatterns(history).some((pattern) => pattern.title === 'Похоже на двоичный поиск'), true);
});
test('detects recursion from duplicate active function frames', () => {
  const history: Snapshot[] = [
    { status: 'stopped', frames: [{ id: 1, name: 'main', line: 1 }, { id: 2, name: 'visit', line: 4 }, { id: 3, name: 'visit', line: 4 }] },
    { status: 'stopped', frames: [{ id: 1, name: 'main', line: 2 }, { id: 2, name: 'visit', line: 5 }] },
  ];
  assert.equal(analyzeRuntimePatterns(history).some((pattern) => pattern.title === 'Обнаружен рекурсивный вызов'), true);
});
test('requires a graph, growing visited state and a changing frontier to infer traversal', () => {
  const graph: Variable = { ...element('graph', '{...}'), type: 'dict', children: [
    { ...element('0', '{...}'), children: [element('[0]', '1'), element('[1]', '2')] },
    { ...element('1', '{...}'), children: [element('[0]', '2')] },
    { ...element('2', '[]'), children: [] },
  ] };
  const states = [
    { visited: ['0'], queue: ['1', '2'] },
    { visited: ['0', '1'], queue: ['2'] },
    { visited: ['0', '1', '2'], queue: [] },
    { visited: ['0', '1', '2'], queue: [] },
  ];
  const history: Snapshot[] = states.map(({ visited, queue }) => ({ status: 'stopped', variables: [
    graph,
    { ...element('visited', '{...}'), type: 'set', children: visited.map((value, index) => element(String(index), value)) },
    { ...element('queue', '{...}'), type: 'deque', children: queue.map((value, index) => element(String(index), value)) },
  ] }));
  assert.equal(analyzeRuntimePatterns(history).some((pattern) => pattern.title === 'Возможен обход в ширину (BFS)'), true);
  const depthStates = [['0'], ['0', '2'], ['0', '2', '1'], ['0', '2', '1']];
  const depthHistory: Snapshot[] = depthStates.map((visited, index) => ({ status:'stopped', variables:[graph,
    { ...element('visited','{...}'),type:'set',children:visited.map((value,i)=>element(String(i),value)) },
    { ...element('stack','{...}'),type:'list',children:(index<2?['1','2']:index===2?['1']:[]).map((value,i)=>element(String(i),value)) },
  ] }));
  assert.equal(analyzeRuntimePatterns(depthHistory).some((pattern) => pattern.title === 'Возможен обход в глубину (DFS)'), true);
  const noGraph = history.map((snapshot) => ({ ...snapshot, variables: snapshot.variables?.slice(1) }));
  assert.equal(analyzeRuntimePatterns(noGraph).some((pattern) => pattern.title === 'Наблюдается обход графа'), false);
});
test('classifies observed object-reference tree and linked-list shapes', () => {
  const leaf=(id:string):Variable=>({name:id,type:'Node',value:'Node',objectId:id,variablesReference:0,children:[]});
  const tree:Variable={...leaf('root'),children:[{...leaf('left'),name:'left'},{...leaf('right'),name:'right'}]};
  const list:Variable={...leaf('head'),children:[{...leaf('middle'),name:'next',children:[{...leaf('tail'),name:'next'}]}]};
  assert.equal(inferObjectGraph(tree)?.layout,'tree');
  assert.equal(inferObjectGraph(list)?.layout,'list');
});
test('reports converging indices as a candidate, without assigning algorithm semantics', () => {
  const history: Snapshot[] = [[0, 5], [1, 4], [2, 3], [3, 2]].map(([left, right]) => ({ status: 'stopped', variables: [
    { ...element('items', '{...}'), children: [element('[0]', '1'), element('[1]', '2'), element('[2]', '3'), element('[3]', '4'), element('[4]', '5'), element('[5]', '6')] },
    element('left', String(left)), element('right', String(right)),
  ] }));
  const pattern = analyzeRuntimePatterns(history).find((item) => item.title === 'Индексы сходятся внутри последовательности');
  assert.equal(pattern?.confidence, 'possible');
  assert.match(pattern!.evidence.join(' '), /не гарантируется/);
});
