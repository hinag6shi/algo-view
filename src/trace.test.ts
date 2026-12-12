import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { appendSnapshot, changedNames, executionActivity, inferGraph, isSequence, mappingEntries, type Snapshot, type Variable } from './trace.ts';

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
