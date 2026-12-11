import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { appendSnapshot, changedNames, isSequence, type Snapshot, type Variable } from './trace.ts';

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
