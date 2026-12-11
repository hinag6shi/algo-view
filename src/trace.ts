export type Frame = { id: number; name: string; line: number; source?: { path?: string } };
export type Variable = { name: string; value: string; type?: string; variablesReference: number; children?: Variable[] };
export type Snapshot = {
  status: 'stopped' | 'terminated' | 'disconnected';
  reason?: string; frames?: Frame[]; variables?: Variable[]; output?: string;
  error?: string;
};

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
