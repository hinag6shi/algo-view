"""Capture real line events from one Python source file into bounded JSONL snapshots."""
import builtins
import json
import pathlib
import sys
import traceback
import types
from collections import deque

SOURCE = pathlib.Path(sys.argv[1]).resolve()
TRACE = pathlib.Path(sys.argv[2])
LIMIT = min(max(int(sys.argv[3]), 1), 500)
BREAKPOINTS = json.loads(sys.argv[4]) if len(sys.argv) > 4 else []
MAX_NODES_PER_SNAPSHOT = 320
MAX_CHILDREN = 64
MAX_DEPTH = 5
steps = 0
execution_steps = 0
trace_truncated = False
last_output = 0
breakpoints = {}
MAX_EXECUTION_STEPS = 100_000


class OutputCapture:
    def __init__(self):
        self.parts = []
        self.length = 0

    def write(self, text):
        text = str(text)
        space = max(0, 1_048_576 - self.length)
        if space:
            part = text[:space]
            self.parts.append(part)
            self.length += len(part)
        return len(text)

    def flush(self):
        pass

    def delta(self):
        global last_output
        data = "".join(self.parts)
        result = data[last_output:]
        last_output = len(data)
        return result


output = OutputCapture()
sys.stdout = output
sys.stderr = output
_real_input = builtins.input


def captured_input(prompt=""):
    value = _real_input(prompt)
    # Prefilled stdin is a file, so unlike a terminal it does not echo the
    # entered line. Mirror that echo in captured output for readable consoles.
    output.write(value + "\n")
    return value


builtins.input = captured_input


def short_repr(value):
    try:
        text = repr(value)
    except Exception as exc:
        text = f"<repr failed: {type(exc).__name__}>"
    return text[:160] + ("…" if len(text) > 160 else "")


def variable(name, value, depth=MAX_DEPTH, seen=None, budget=None):
    if seen is None:
        seen = set()
    if budget is None:
        budget = [MAX_NODES_PER_SNAPSHOT]
    budget[0] -= 1
    result = {"name": str(name), "type": type(value).__name__, "value": short_repr(value), "variablesReference": 0}
    value_type = type(value)
    is_sequence_container = value_type in (list, tuple, deque)
    is_collection_container = is_sequence_container or value_type in (dict, set)
    is_user_object = not isinstance(value, (types.ModuleType, types.FunctionType, type)) and hasattr(value, "__dict__")
    trackable = is_collection_container or is_user_object
    identity = id(value)
    if trackable:
        result["objectId"] = str(identity)
    if trackable and identity in seen:
        result["referenceTo"] = str(identity)
        return result
    if depth == 0 or budget[0] <= 0:
        try:
            has_children = bool(len(value)) if is_collection_container else bool(vars(value)) if is_user_object else False
        except Exception:
            has_children = False
        if has_children:
            result["childrenTruncated"] = True
        return result
    if trackable:
        seen.add(identity)
    omitted = 0
    if is_sequence_container:
        count = min(len(value), MAX_CHILDREN)
        entries = [(f"[{index}]", value[index]) for index in range(count)]
        omitted = len(value) - count
    elif isinstance(value, dict):
        from itertools import islice
        entries = [(short_repr(key), item) for key, item in islice(value.items(), MAX_CHILDREN)]
        omitted = max(0, len(value) - len(entries))
    elif value_type is set:
        from itertools import islice
        entries = [(f"[{index}]", item) for index, item in enumerate(islice(value, MAX_CHILDREN))]
        omitted = max(0, len(value) - len(entries))
    elif is_user_object:
        try:
            fields = vars(value)
            entries = list(fields.items())[:MAX_CHILDREN]
            omitted = max(0, len(fields) - len(entries))
        except Exception:
            entries = []
    else:
        entries = []
    if entries:
        children = []
        for key, item in entries:
            if budget[0] <= 0:
                omitted += len(entries) - len(children)
                break
            children.append(variable(key, item, depth - 1, seen, budget))
        result["children"] = children
    if omitted:
        result["childrenTruncated"] = True
        result["childrenOmitted"] = omitted
    return result


def frames_for(frame):
    frames = []
    while frame is not None:
        if pathlib.Path(frame.f_code.co_filename).resolve() == SOURCE:
            frames.append({"id": id(frame), "name": frame.f_code.co_name, "line": frame.f_lineno,
                           "source": {"path": str(SOURCE)}})
        frame = frame.f_back
    return frames


class TraceLimit(Exception):
    pass


with TRACE.open("w", encoding="utf-8") as trace_file:
    def emit(event):
        trace_file.write(json.dumps(event, ensure_ascii=False) + "\n")
        trace_file.flush()

    def on_trace(frame, event, arg):
        global steps, execution_steps, trace_truncated
        if event != "line" or pathlib.Path(frame.f_code.co_filename).resolve() != SOURCE:
            return on_trace
        execution_steps += 1
        if execution_steps > MAX_EXECUTION_STEPS:
            raise TraceLimit()
        if steps >= LIMIT:
            trace_truncated = True
            return on_trace
        if breakpoints and frame.f_lineno not in breakpoints:
            return on_trace
        if frame.f_lineno in breakpoints and breakpoints[frame.f_lineno] is not None:
            try:
                if not eval(breakpoints[frame.f_lineno], frame.f_globals, frame.f_locals):
                    return on_trace
            except BaseException as exc:
                raise ValueError(f"Ошибка условия точки останова в строке {frame.f_lineno}: {exc}") from exc
        steps += 1
        locals_view = []
        budget = [MAX_NODES_PER_SNAPSHOT]
        seen = set()
        local_values = list(frame.f_locals.items())
        variables_truncated = len(local_values) > 128
        for name, value in local_values[:128]:
            if not name.startswith("__"):
                if budget[0] <= 0:
                    variables_truncated = True
                    break
                locals_view.append(variable(name, value, seen=seen, budget=budget))
        emit({"status": "stopped", "reason": "breakpoint" if breakpoints else "line", "frames": frames_for(frame),
              "variables": locals_view, "variablesTruncated": variables_truncated, "output": output.delta()})
        return on_trace

    error = None
    try:
        for breakpoint in BREAKPOINTS:
            if not breakpoint.get("enabled", True):
                continue
            line = int(breakpoint.get("line", 0))
            if line < 1:
                continue
            condition = breakpoint.get("condition", "").strip()
            try:
                compiled = compile(condition, f"<breakpoint line {line}>", "eval") if condition else None
            except SyntaxError as exc:
                raise ValueError(f"Условие точки останова в строке {line}: {exc.msg}") from exc
            breakpoints[line] = compiled
        globals_view = {"__name__": "__main__", "__file__": str(SOURCE)}
        code = compile(SOURCE.read_text(encoding="utf-8"), str(SOURCE), "exec")
        sys.settrace(on_trace)
        exec(code, globals_view)
    except IndentationError as exc:
        if exc.filename == str(SOURCE) and exc.msg == "unexpected indent":
            error = f"Строка {exc.lineno}: неожиданный отступ. Уберите лишние пробелы или табуляцию в начале строки. Внутри блока проверьте уровень отступа."
        else:
            error = "".join(traceback.format_exception(*sys.exc_info()))[-8192:]
    except TraceLimit:
        error = f"Выполнение остановлено после {MAX_EXECUTION_STEPS} строковых событий трассировки."
    except BaseException:
        error = "".join(traceback.format_exception(*sys.exc_info()))[-8192:]
    finally:
        sys.settrace(None)
        emit({"status": "terminated", "output": output.delta(), "error": error,
              "traceTruncated": trace_truncated, "traceLimit": LIMIT})
