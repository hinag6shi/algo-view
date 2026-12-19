import { displayScalar, executionActivity, inferGraph, isSequence, numericSequence, type Snapshot, type Variable } from './trace.ts';

export type RuntimePattern = {
  id: string;
  title: string;
  confidence: 'strong' | 'possible';
  evidence: string[];
};

type SequenceSample = { path: string; snapshots: Array<number[] | undefined> };

function collectSequences(snapshot: Snapshot, step: number, found: Map<string, SequenceSample>) {
  const visit = (variables: Variable[], parent: string[] = []) => {
    for (const variable of variables) {
      const path = [...parent, variable.name];
      const key = path.join('\0');
      const sequence = numericSequence(variable);
      if (sequence) {
        let sample = found.get(key);
        if (!sample) { sample = { path: path.join(' › '), snapshots: [] }; found.set(key, sample); }
        sample.snapshots[step] = sequence;
      }
      if (!sequence && variable.children?.length) visit(variable.children, path);
    }
  };
  visit(snapshot.variables ?? []);
}

function inversions(values: number[], direction: 'ascending' | 'descending') {
  let count = 0;
  for (let i = 0; i < values.length; i++) for (let j = i + 1; j < values.length; j++) {
    if (direction === 'ascending' ? values[i] > values[j] : values[i] < values[j]) count++;
  }
  return count;
}

function sameValues(left: number[], right: number[]) {
  if (left.length !== right.length) return false;
  const a = [...left].sort((x, y) => x - y);
  const b = [...right].sort((x, y) => x - y);
  return a.every((value, index) => Object.is(value, b[index]));
}

function orderedDirection(values: number[]): 'ascending' | 'descending' | undefined {
  const ascending = values.every((value, index) => index === 0 || values[index - 1] <= value);
  const descending = values.every((value, index) => index === 0 || values[index - 1] >= value);
  return ascending ? 'ascending' : descending ? 'descending' : undefined;
}

function scalarValue(snapshot: Snapshot, aliases: string[]): number | undefined {
  const aliasSet = new Set(aliases);
  const variable = (snapshot.variables ?? []).find((item) => aliasSet.has(item.name.replace(/^['"]|['"]$/g, '').toLowerCase()));
  if (!variable || variable.children?.length) return undefined;
  const value = displayScalar(variable);
  if (value === undefined || !/^-?\d+(?:\.\d+)?$/.test(value)) return undefined;
  const number = Number(value);
  return Number.isFinite(number) ? number : undefined;
}

function collectionValues(variable: Variable | undefined): string[] | undefined {
  if (!variable) return undefined;
  if (!variable.children?.length) return variable.value.trim() === '[]' || /set|deque|queue|stack|list|vec/i.test(variable.type ?? '') ? [] : undefined;
  if (isSequence(variable)) {
    const values = variable.children.map(displayScalar);
    return values.every((value): value is string => value !== undefined) ? values : undefined;
  }
  const type = (variable.type ?? '').toLowerCase();
  if (type.includes('set') || type.includes('deque') || type.includes('queue') || type.includes('stack')) {
    const values = variable.children.map(displayScalar);
    return values.every((value): value is string => value !== undefined) ? values : undefined;
  }
  return undefined;
}

function findTopLevel(snapshot: Snapshot, names: RegExp): Variable | undefined {
  return snapshot.variables?.find((variable) => names.test(variable.name.replace(/^['"]|['"]$/g, '').toLowerCase()));
}

function sortingPatterns(samples: SequenceSample[]): RuntimePattern[] {
  const findings: RuntimePattern[] = [];
  for (const sample of samples) {
    const values = sample.snapshots.filter((entry): entry is number[] => !!entry);
    if (values.length < 3 || values.some((entry) => entry.length !== values[0].length || !sameValues(values[0], entry))) continue;
    const direction = orderedDirection(values.at(-1)!);
    if (!direction || orderedDirection(values[0]) || !values.some((entry, index) => index > 0 && entry.some((value, i) => value !== values[index - 1][i]))) continue;
    const initialInversions = inversions(values[0], direction);
    const finalInversions = inversions(values.at(-1)!, direction);
    if (initialInversions === 0 || finalInversions !== 0 || initialInversions <= finalInversions) continue;
    const reducedTransitions = values.slice(1).filter((entry, index) => inversions(entry, direction) < inversions(values[index], direction)).length;
    if (reducedTransitions < 2) continue;
    const orderName = direction === 'ascending' ? 'возрастанию' : 'убыванию';
    findings.push({
      id: `sort:${sample.path}`, title: 'Преобразование похоже на сортировку', confidence: 'strong',
      evidence: [
        `«${sample.path}»: исходный и конечный снимки содержат один и тот же набор значений.`,
        `Число нарушений порядка уменьшилось с ${initialInversions} до 0; конечная последовательность упорядочена по ${orderName}.`,
        `Уменьшение нарушений видно как минимум в ${reducedTransitions} переходах трассы.`,
      ],
    });
  }
  return findings.sort((a, b) => a.id.localeCompare(b.id)).slice(0, 3);
}

function binarySearchPattern(history: Snapshot[], samples: SequenceSample[]): RuntimePattern | undefined {
  for (const sample of samples) {
    const arrays = sample.snapshots;
    if (arrays.length !== history.length || arrays.filter((entry) => entry !== undefined).length !== history.length || arrays.length < 3) continue;
    const values = arrays as number[][];
    if (!values.every((array) => orderedDirection(array) !== undefined && sameValues(values[0], array))) continue;
    const bounds = history.map((snapshot) => ({
      low: scalarValue(snapshot, ['low', 'lo']),
      high: scalarValue(snapshot, ['high', 'hi']),
      mid: scalarValue(snapshot, ['mid', 'middle', 'midpoint']),
    }));
    if (bounds.some(({ low, high, mid }) => low === undefined || high === undefined || mid === undefined)) continue;
    let shrinking = 0;
    let midpointMatches = 0;
    let monotonic = true;
    for (let index = 1; index < bounds.length; index++) {
      const previous = bounds[index - 1];
      const current = bounds[index];
      const oldWidth = previous.high! - previous.low!;
      const newWidth = current.high! - current.low!;
      if (newWidth < oldWidth) shrinking++;
      if (newWidth > oldWidth) monotonic = false;
      if (current.mid === Math.floor((current.low! + current.high!) / 2)) midpointMatches++;
    }
    if (shrinking < 2 || !monotonic || midpointMatches < 2) continue;
    return {
      id: `binary-search:${sample.path}`, title: 'Похоже на двоичный поиск', confidence: 'strong',
      evidence: [
        `«${sample.path}» остаётся упорядоченной последовательностью на протяжении снимков.`,
        'Границы low/high монотонно сужают интервал, а mid совпадает с серединой в нескольких шагах.',
        `Интервал уменьшился минимум ${shrinking} раза; вывод основан на наблюдаемой трассе, а не только на именах переменных.`,
      ],
    };
  }
  return undefined;
}

function recursivePattern(history: Snapshot[]): RuntimePattern | undefined {
  let repeatedFunction: string | undefined;
  let maxDepth = 1;
  for (const snapshot of history) {
    const frames = snapshot.frames ?? [];
    maxDepth = Math.max(maxDepth, frames.length);
    const counts = new Map<string, number>();
    for (const frame of frames) counts.set(frame.name, (counts.get(frame.name) ?? 0) + 1);
    repeatedFunction ??= [...counts].find(([, count]) => count > 1)?.[0];
  }
  if (!repeatedFunction) return undefined;
  return {
    id: `recursion:${repeatedFunction}`, title: 'Обнаружен рекурсивный вызов', confidence: 'strong',
    evidence: [`Функция «${repeatedFunction}» одновременно присутствует в стеке несколько раз.`, `Максимальная глубина записанного стека: ${maxDepth} кадров.`],
  };
}

function graphTraversalPattern(history: Snapshot[]): RuntimePattern | undefined {
  if (history.length < 4) return undefined;
  const graphSeen = history.some((snapshot) => {
    const visit = (variables: Variable[]): boolean => variables.some((variable) => !!inferGraph(variable) || visit(variable.children ?? []));
    return visit(snapshot.variables ?? []);
  });
  if (!graphSeen) return undefined;
  const visitedSnapshots = history.map((snapshot) => collectionValues(findTopLevel(snapshot, /^(visited|seen|explored|discovered)$/)));
  const frontierSnapshots = history.map((snapshot) => {
    const variable = findTopLevel(snapshot, /^(queue|stack|frontier|worklist|pending)$/);
    return { variable, values: collectionValues(variable) };
  });
  if (visitedSnapshots.some((values) => !values) || frontierSnapshots.some(({ values }) => !values)) return undefined;
  let growsMonotonically = true;
  let growthSteps = 0;
  let frontierChanges = 0;
  for (let index = 1; index < history.length; index++) {
    const previous = new Set(visitedSnapshots[index - 1]!);
    const current = new Set(visitedSnapshots[index]!);
    if (![...previous].every((value) => current.has(value))) growsMonotonically = false;
    if (current.size > previous.size) growthSteps++;
    if (JSON.stringify(frontierSnapshots[index - 1].values) !== JSON.stringify(frontierSnapshots[index].values)) frontierChanges++;
  }
  if (!growsMonotonically || growthSteps < 2 || frontierChanges < 2) return undefined;
  const frontier = frontierSnapshots.find(({ variable }) => !!variable)!.variable!;
  const queueBased = /queue|deque/i.test(`${frontier.name} ${frontier.type ?? ''}`);
  const stackBased = /stack/i.test(`${frontier.name} ${frontier.type ?? ''}`);
  const kind = queueBased ? 'очередь' : stackBased ? 'стек' : 'рабочий набор';
  return {
    id: 'graph-traversal', title: queueBased ? 'Возможен обход в ширину (BFS)' : stackBased ? 'Возможен обход в глубину (DFS)' : 'Наблюдается обход графа', confidence: 'possible',
    evidence: [`В состоянии найден граф, набор посещённых вершин рос монотонно в ${growthSteps} шагах.`, `Содержимое «${frontier.name}» (${kind}) менялось в ${frontierChanges} переходах.`, 'Контейнер frontier подсказывает порядок обхода, но сам по себе не доказывает алгоритм.'],
  };
}

function twoPointerPattern(history: Snapshot[], samples: SequenceSample[]): RuntimePattern | undefined {
  if (history.length < 4) return undefined;
  const stableArray = samples.find((sample) => {
    const values = sample.snapshots;
    return values.length === history.length && values.filter((entry) => entry !== undefined).length === history.length && values.every((entry) => !!entry && sameValues(values[0]!, entry));
  });
  if (!stableArray) return undefined;
  const pairs = [['left', 'right'], ['lo', 'hi'], ['i', 'j']];
  for (const [leftName, rightName] of pairs) {
    const positions = history.map((snapshot) => ({ left: scalarValue(snapshot, [leftName]), right: scalarValue(snapshot, [rightName]) }));
    if (positions.some(({ left, right }) => left === undefined || right === undefined)) continue;
    if (positions[0].left! >= positions[0].right!) continue;
    const widths = positions.map(({ left, right }) => right! - left!);
    let shrinks = 0;
    let movesInward = true;
    for (let index = 1; index < positions.length; index++) {
      if (positions[index].left! < positions[index - 1].left! || positions[index].right! > positions[index - 1].right!) movesInward = false;
      if (widths[index] < widths[index - 1]) shrinks++;
    }
    if (!movesInward || shrinks < 2) continue;
    return {
      id: `two-pointer:${leftName}:${rightName}`, title: 'Индексы сходятся внутри последовательности', confidence: 'possible',
      evidence: [`Последовательность «${stableArray.path}» сохраняет набор значений.`, `Индексы ${leftName}/${rightName} двигались внутрь и сужали диапазон в ${shrinks} шагах.`, 'Это наблюдаемое двухиндексное поведение; алгоритмическая роль индексов не гарантируется.'],
    };
  }
  return undefined;
}

export function analyzeRuntimePatterns(history: Snapshot[]): RuntimePattern[] {
  if (history.length < 2) return [];
  const samples = new Map<string, SequenceSample>();
  history.forEach((snapshot, step) => collectSequences(snapshot, step, samples));
  const sequences = [...samples.values()];
  const findings = [
    ...sortingPatterns(sequences),
    binarySearchPattern(history, sequences),
    graphTraversalPattern(history),
    recursivePattern(history),
    twoPointerPattern(history, sequences),
  ].filter((pattern): pattern is RuntimePattern => pattern !== undefined);
  const repeatedLines = executionActivity(history).filter((line) => line.visits >= 4 && line.changedValues >= 2);
  if (repeatedLines.length) findings.push({
    id: 'repeated-loop-lines', title: 'Повторяющиеся строки с изменением состояния', confidence: 'possible',
    evidence: repeatedLines.slice(0, 3).map((line) => `Строка ${line.line}: ${line.visits} снимков и ${line.changedValues} изменённых значений.`),
  });
  return findings.slice(0, 6);
}
