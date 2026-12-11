import { useEffect, useRef, useState } from 'react';
import Editor, { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import EditorWorker from '../node_modules/monaco-editor/esm/vs/editor/editor.worker.js?worker';
import { invoke } from '@tauri-apps/api/core';
import { create } from 'zustand';
import { appendSnapshot, changedNames, isSequence, type Snapshot, type Variable } from './trace';
import './style.css';

(self as Window & { MonacoEnvironment?: { getWorker: () => Worker } }).MonacoEnvironment = { getWorker: () => new EditorWorker() };
loader.config({ monaco });
const windowsBuild = navigator.userAgent.includes('Windows');

type State = {
  source: string; language: 'python' | 'cpp'; sources: Record<'python' | 'cpp', string>; line: number; adapter: string; current: Snapshot | null; history: Snapshot[];
  cursor: number; output: string; error: string; busy: boolean;
  setSource: (source: string) => void; setLanguage: (language: 'python' | 'cpp') => void; setLine: (line: number) => void; setAdapter: (adapter: string) => void;
  beginRun: () => void; setResult: (snapshot: Snapshot) => void; setTrace: (snapshots: Snapshot[]) => void; setCursor: (cursor: number) => void;
  setError: (error: string) => void; setBusy: (busy: boolean) => void;
};
const useApp = create<State>((set) => ({
  source: 'values = [3, 5, 8]\ntotal = sum(values)\nprint(total)\n',
  language: 'python',
  sources: { python: 'values = [3, 5, 8]\ntotal = sum(values)\nprint(total)\n', cpp: '#include <iostream>\n\nint main() {\n    int values[3] = {3, 5, 8};\n    int sum = values[0] + values[1] + values[2];\n    std::cout << sum << std::endl;\n    return 0;\n}\n' },
  line: 5, adapter: 'Проверка среды…', current: null, history: [], cursor: 0, output: '', error: '', busy: false,
  setSource: (source) => set((state) => ({ source, sources: { ...state.sources, [state.language]: source } })),
  setLanguage: (language) => set((state) => ({ language, source: state.sources[language], current: null, history: [], cursor: 0, output: '', error: '', line: language === 'cpp' ? 5 : 1, adapter: 'Проверка среды…' })),
  setLine: (line) => set({ line }), setAdapter: (adapter) => set({ adapter }),
  beginRun: () => set({ current: null, history: [], cursor: 0, output: '', error: '' }),
  setResult: (snapshot) => set((state) => {
    const history = appendSnapshot(state.history, snapshot);
    return { current: snapshot, history, cursor: Math.max(0, history.length - 1), output: state.output + (snapshot.output ?? ''), error: '' };
  }),
  setTrace: (snapshots) => set({ current: snapshots.at(-1) ?? null, history: snapshots, cursor: 0, output: snapshots.map((snapshot) => snapshot.output ?? '').join(''), error: '' }),
  setCursor: (cursor) => set((state) => ({ cursor: Math.min(Math.max(0, cursor), Math.max(0, state.history.length - 1)) })),
  setError: (error) => set({ error }), setBusy: (busy) => set({ busy }),
}));

function VariableView({ variable, changed, depth = 0 }: { variable: Variable; changed: boolean; depth?: number }) {
  const children = variable.children ?? [];
  const sequence = isSequence(variable);
  return <article className={`variable-card ${changed ? 'changed' : ''}`}>
    <div className="variable-head"><strong>{variable.name}</strong><span>{variable.type ?? ''}</span><code>{children.length ? `${children.length} элементов` : variable.value}</code></div>
    {sequence && <div className="sequence">{children.map((child) => {
      const numeric = Number(child.value);
      const numericValues = children.map((item) => Number(item.value)).filter(Number.isFinite);
      const max = Math.max(1, ...numericValues.map(Math.abs));
      return <div className="sequence-item" key={child.name}>
        <div className="bar-track"><div className={`bar ${numeric < 0 ? 'negative' : ''}`} style={{ height: Number.isFinite(numeric) ? `${Math.max(14, Math.round(Math.abs(numeric) / max * 74))}%` : '16%' }}/></div>
        <code>{child.value}</code><small>{child.name}</small>
      </div>;
    })}</div>}
    {!sequence && children.length > 0 && depth < 3 && <div className="children">{children.map((child) => <VariableView key={child.name} variable={child} changed={false} depth={depth + 1}/>)}</div>}
  </article>;
}

function App() {
  const state = useApp();
  const [editor, setEditor] = useState<monaco.editor.IStandaloneCodeEditor | null>(null);
  const cancelPlay = useRef(false);
  const [playing, setPlaying] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [playbackMs, setPlaybackMs] = useState(500);
  const viewed = state.history[state.cursor] ?? state.current;
  const viewedOutput = state.language === 'python' ? state.history.slice(0, state.cursor + 1).map((snapshot) => snapshot.output ?? '').join('') : state.output;
  const viewedError = state.language === 'python' ? viewed?.error : state.error;
  const live = state.current?.status === 'stopped';
  const changed = viewed ? changedNames(state.history[state.cursor - 1], viewed) : new Set<string>();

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
  useEffect(() => {
    if (!editor) return;
    const decoration = editor.createDecorationsCollection([{ range: new monaco.Range(state.line, 1, state.line, 1), options: { isWholeLine: true, glyphMarginClassName: 'breakpoint-glyph' } }]);
    return () => decoration.clear();
  }, [editor, state.line]);
  const executionLine = viewed?.status === 'stopped' ? viewed.frames?.[0]?.line : undefined;
  useEffect(() => {
    if (!editor || !executionLine) return;
    const decoration = editor.createDecorationsCollection([{ range: new monaco.Range(executionLine, 1, executionLine, 1), options: { isWholeLine: true, className: 'execution-line' } }]);
    editor.revealLineInCenter(executionLine);
    return () => decoration.clear();
  }, [editor, executionLine]);

  async function run() {
    state.beginRun(); state.setBusy(true);
    try {
      if (state.language === 'python') {
        const trace = await invoke<{ snapshots: Snapshot[] }>('trace_python', { source: state.source, maxSteps: 300 });
        state.setTrace(trace.snapshots);
      } else {
        state.setResult(await invoke<Snapshot>('start_debug', { source: state.source, line: state.line }));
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
  return <main className="app">
    <header className="topbar"><div className="brand"><span className="mark">{'{ }'}</span><strong>algo-view</strong><span className="tag">Визуализация выполнения кода</span></div><div className="status">Локально · {state.adapter}</div></header>
    <div className="toolbar">
      <label>Язык <select value={state.language} disabled={state.busy} onChange={(event) => { setReplaying(false); state.setLanguage(event.target.value as 'python' | 'cpp'); }}><option value="python">Python</option>{!windowsBuild && <option value="cpp">C++</option>}</select></label>
      <button className="primary" onClick={run} disabled={state.busy}>{state.language === 'python' ? 'Запустить и записать' : 'Запустить'}</button>
      {state.language === 'python' ? <button onClick={() => state.setCursor(state.cursor + 1)} disabled={state.busy || state.cursor >= state.history.length - 1}>Шаг →</button> : <>
        <button onClick={() => control('next')} disabled={state.busy || !live}>Шаг</button>
        <button onClick={play} disabled={state.busy || !live}>Записать шаги</button>
        {playing && <button onClick={() => { cancelPlay.current = true; }}>Остановить запись</button>}
        <button onClick={() => control('continue')} disabled={state.busy || !live}>Продолжить</button>
        <button onClick={() => control('stepIn')} disabled={state.busy || !live}>Войти</button>
        <button onClick={() => control('stepOut')} disabled={state.busy || !live}>Выйти</button>
        <button onClick={() => control('disconnect')} disabled={state.busy || !state.current}>Завершить</button>
        <label>Строка старта <input type="number" min="1" value={state.line} onChange={(e) => state.setLine(Math.max(1, Number(e.target.value) || 1))}/></label>
      </>}
    </div>
    <div className="workspace">
      <section className="editor-pane"><div className="pane-heading">КОД <span>{state.language === 'python' ? 'main.py · Python' : 'main.cpp · C++'}</span></div><Editor height="100%" language={state.language === 'python' ? 'python' : 'cpp'} theme="vs-dark" value={state.source} onChange={(value) => state.setSource(value ?? '')} onMount={(mountedEditor) => { setEditor(mountedEditor); mountedEditor.onMouseDown((event) => { if (event.target.type === monaco.editor.MouseTargetType.GUTTER_LINE_NUMBERS && event.target.position) state.setLine(event.target.position.lineNumber); }); }} options={{ fontSize: 14, glyphMargin: true, minimap: { enabled: false }, automaticLayout: true, scrollBeyondLastLine: false, padding: { top: 16 } }} /></section>
      <section className="visual-pane"><div className="pane-heading">СОСТОЯНИЕ <span>{viewed?.status === 'stopped' ? `строка ${executionLine}` : viewed?.status === 'terminated' ? 'выполнено' : 'ожидание запуска'}</span></div>
        <div className="visual-content"><div className="visual-intro">Переменные и структуры из реального запуска. Изменения между записанными шагами подсвечены.</div>
          {viewed?.variables?.length ? <div className="variable-grid">{viewed.variables.map((variable, i) => <VariableView key={`${variable.name}-${i}`} variable={variable} changed={changed.has(variable.name)}/>)}</div> : <div className="empty">Запустите код и выберите строку остановки, чтобы увидеть его состояние.</div>}
          <h2>СТЕК ВЫЗОВОВ</h2><div className="stack-list">{viewed?.frames?.map((frame) => <div key={frame.id}><strong>{frame.name}</strong><span>строка {frame.line}</span></div>) ?? <p>Пока нет активного кадра.</p>}</div>
        </div></section>
    </div>
    <section className="timeline"><div className="timeline-head"><strong>ИСТОРИЯ ВЫПОЛНЕНИЯ</strong><span>{state.history.length ? `Шаг ${state.cursor + 1} из ${state.history.length}` : 'Нет записанных шагов'}</span></div><div className="timeline-controls"><button onClick={() => state.setCursor(state.cursor - 1)} disabled={state.cursor <= 0}>← Назад</button><button onClick={() => { if (state.cursor >= state.history.length - 1) state.setCursor(0); setReplaying(!replaying); }} disabled={state.history.length < 2}>{replaying ? 'Пауза' : '▶ Воспроизвести'}</button><input aria-label="История выполнения" type="range" min="0" max={Math.max(0, state.history.length - 1)} value={state.cursor} disabled={!state.history.length} onChange={(e) => { setReplaying(false); state.setCursor(Number(e.target.value)); }}/><button onClick={() => state.setCursor(state.cursor + 1)} disabled={state.cursor >= state.history.length - 1}>Вперёд →</button><label className="speed">Скорость <select value={playbackMs} onChange={(e) => setPlaybackMs(Number(e.target.value))}><option value="1000">1×</option><option value="500">2×</option><option value="250">4×</option></select></label></div><small>{state.language === 'python' ? 'Шаги записаны из реального запуска Python.' : 'Назад показывает сохранённый снимок; сам процесс остаётся на последнем шаге.'}</small></section>
    <footer className="console"><div className="console-title">ВЫВОД ПРОГРАММЫ</div>{(viewedError || (state.language === 'python' && state.error)) && <pre className="error">{viewedError || state.error}</pre>}<pre>{viewedOutput || 'Результат выполнения появится здесь.'}</pre></footer>
  </main>;
}

export default App;
