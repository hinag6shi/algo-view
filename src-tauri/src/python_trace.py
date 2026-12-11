"""Capture real line events from one Python source file into bounded JSONL snapshots."""
import json
import pathlib
import sys
import traceback

SOURCE = pathlib.Path(sys.argv[1]).resolve()
TRACE = pathlib.Path(sys.argv[2])
LIMIT = min(max(int(sys.argv[3]), 1), 500)
steps = 0
last_output = 0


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


def short_repr(value):
    try:
        text = repr(value)
    except Exception as exc:
        text = f"<repr failed: {type(exc).__name__}>"
    return text[:256] + ("…" if len(text) > 256 else "")


def variable(name, value, depth=2, seen=None):
    if seen is None:
        seen = set()
    result = {"name": str(name), "type": type(value).__name__, "value": short_repr(value), "variablesReference": 0}
    if depth == 0 or id(value) in seen:
        return result
    seen = seen | {id(value)}
    if isinstance(value, (list, tuple)):
        entries = [(f"[{index}]", item) for index, item in enumerate(value[:64])]
    elif isinstance(value, dict):
        entries = [(short_repr(key), item) for key, item in list(value.items())[:64]]
    elif hasattr(value, "__dict__"):
        try:
            entries = [(str(key), item) for key, item in list(vars(value).items())[:64]]
        except Exception:
            entries = []
    else:
        entries = []
    if entries:
        result["children"] = [variable(key, item, depth - 1, seen) for key, item in entries]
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
        global steps
        if event != "line" or pathlib.Path(frame.f_code.co_filename).resolve() != SOURCE:
            return on_trace
        if steps >= LIMIT:
            raise TraceLimit()
        steps += 1
        locals_view = []
        for name, value in list(frame.f_locals.items())[:128]:
            if not name.startswith("__"):
                locals_view.append(variable(name, value))
        emit({"status": "stopped", "reason": "line", "frames": frames_for(frame),
              "variables": locals_view, "output": output.delta()})
        return on_trace

    error = None
    try:
        globals_view = {"__name__": "__main__", "__file__": str(SOURCE)}
        code = compile(SOURCE.read_text(encoding="utf-8"), str(SOURCE), "exec")
        sys.settrace(on_trace)
        exec(code, globals_view)
    except TraceLimit:
        error = f"Запись остановлена после {LIMIT} шагов."
    except BaseException:
        error = "".join(traceback.format_exception(*sys.exc_info()))[-8192:]
    finally:
        sys.settrace(None)
        emit({"status": "terminated", "output": output.delta(), "error": error})
