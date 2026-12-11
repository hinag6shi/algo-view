#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod debug;
mod python_trace;
use debug::SessionManager;
use serde_json::Value;
use tauri::State;

#[tauri::command]
fn adapter_status(language: String) -> Result<String, String> {
    if language == "python" {
        return python_trace::python_executable().map(|path| format!("Доступен Python 3: {path}"));
    }
    #[cfg(windows)]
    return Err("В Windows-сборке пока доступен только Python.".into());
    #[cfg(not(windows))]
    {
        let path = std::path::Path::new("/usr/bin/gdb");
        if path.is_file() {
            Ok(format!("Доступен локальный runtime: {}", path.display()))
        } else {
            Err(format!("Локальный runtime не найден: {}", path.display()))
        }
    }
}

#[tauri::command]
async fn trace_python(source: String, max_steps: u32) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || python_trace::capture(source, max_steps))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn start_debug(
    state: State<'_, SessionManager>,
    source: String,
    line: u64,
) -> Result<Value, String> {
    #[cfg(windows)]
    {
        let _ = (state, source, line);
        return Err("В Windows-сборке пока доступен только Python.".into());
    }
    #[cfg(not(windows))]
    {
        let manager = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || manager.start(source, line))
            .await
            .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
async fn debug_control(state: State<'_, SessionManager>, command: String) -> Result<Value, String> {
    #[cfg(windows)]
    {
        let _ = (state, command);
        return Err("В Windows-сборке пока доступен только Python.".into());
    }
    #[cfg(not(windows))]
    {
        let manager = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || manager.control(&command))
            .await
            .map_err(|e| e.to_string())?
    }
}

fn main() {
    tauri::Builder::default()
        .manage(SessionManager::default())
        .invoke_handler(tauri::generate_handler![
            adapter_status,
            trace_python,
            start_debug,
            debug_control
        ])
        .run(tauri::generate_context!())
        .expect("failed to run algo-view");
}
