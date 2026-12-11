#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod debug;
mod python_trace;
use debug::SessionManager;
use serde_json::Value;
use tauri::State;

#[cfg(not(windows))]
fn find_on_path(name: &str) -> Option<std::path::PathBuf> {
    let paths = std::env::var_os("PATH")?;
    std::env::split_paths(&paths)
        .map(|directory| directory.join(name))
        .find(|candidate| candidate.is_file())
}

#[tauri::command]
fn adapter_status(language: String) -> Result<String, String> {
    if language == "python" {
        return python_trace::python_executable().map(|path| format!("Доступен Python 3: {path}"));
    }
    #[cfg(windows)]
    return Err("В Windows-сборке пока доступен только Python.".into());
    #[cfg(not(windows))]
    {
        let compiler = find_on_path("clang++");
        let debugger = std::path::Path::new("/usr/bin/gdb");
        match (compiler, debugger.is_file()) {
            (Some(compiler), true) => Ok(format!(
                "C++ доступен · clang++: {} · GDB DAP: {}",
                compiler.display(),
                debugger.display()
            )),
            (compiler, gdb_found) => {
                let mut missing = Vec::new();
                if compiler.is_none() {
                    missing.push("clang++");
                }
                if !gdb_found {
                    missing.push("/usr/bin/gdb");
                }
                Err(format!(
                    "C++ недоступен: не найден {}. Установите инструменты сборки и отладки C++.",
                    missing.join(" и ")
                ))
            }
        }
    }
}

#[tauri::command]
async fn trace_python(
    source: String,
    max_steps: u32,
    breakpoints: Vec<Value>,
) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        python_trace::capture(source, max_steps, breakpoints)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn start_debug(
    state: State<'_, SessionManager>,
    source: String,
    breakpoints: Vec<Value>,
) -> Result<Value, String> {
    #[cfg(windows)]
    {
        let _ = (state, source, breakpoints);
        return Err("В Windows-сборке пока доступен только Python.".into());
    }
    #[cfg(not(windows))]
    {
        let manager = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || manager.start(source, breakpoints))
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
