#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
mod ai;
mod ai_api;
mod debug;
mod python_trace;
mod syntax;
mod terminal;
use ai::ModelManager;
use debug::SessionManager;
use serde_json::Value;
use std::io::Read;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, State};
use terminal::TerminalManager;

#[tauri::command]
fn ai_models(state: State<'_, ModelManager>) -> Vec<ai::ModelInfo> {
    state.catalog()
}
#[tauri::command]
fn ai_model_directory(state: State<'_, ModelManager>) -> Result<String, String> {
    state.model_directory()
}
#[tauri::command]
fn ai_set_model_directory(state: State<'_, ModelManager>, path: String) -> Result<String, String> {
    state.set_model_directory(path)
}
#[tauri::command]
fn ai_start_download(state: State<'_, ModelManager>, id: String) -> Result<(), String> {
    state.start_download(id)
}
#[tauri::command]
fn ai_download_status(state: State<'_, ModelManager>) -> Option<ai::DownloadInfo> {
    state.download_status()
}
#[tauri::command]
fn ai_cancel_download(state: State<'_, ModelManager>) {
    state.cancel_download();
}
#[tauri::command]
async fn ai_import_model(
    state: State<'_, ModelManager>,
    path: String,
) -> Result<ai::ModelInfo, String> {
    let manager = state.inner().clone();
    tauri::async_runtime::spawn_blocking(move || manager.import(path))
        .await
        .map_err(|e| e.to_string())?
}
#[tauri::command]
fn ai_remove_model(state: State<'_, ModelManager>, id: String) -> Result<(), String> {
    ai::unload_model();
    state.remove(id)
}
#[tauri::command]
fn ai_remove_partial(state: State<'_, ModelManager>, id: String) -> Result<(), String> {
    state.remove_partial(id)
}
#[tauri::command]
fn ai_select_model(state: State<'_, ModelManager>, id: Option<String>) -> Result<(), String> {
    ai::unload_model();
    state.set_selected(id)
}
#[tauri::command]
async fn ai_analyze(
    state: State<'_, ModelManager>,
    source: String,
    language: String,
) -> Result<ai::Recognition, String> {
    let path = state
        .selected_path()
        .ok_or("AI отключён: выберите или импортируйте локальную GGUF-модель")?;
    tauri::async_runtime::spawn_blocking(move || ai::analyze(&path, &language, &source))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
fn ai_api_key_status(provider: String) -> Result<bool, String> {
    ai_api::has_key(&provider)
}

#[tauri::command]
fn ai_save_api_key(provider: String, key: String) -> Result<(), String> {
    ai_api::save_key(&provider, key)
}

#[tauri::command]
fn ai_delete_api_key(provider: String) -> Result<(), String> {
    ai_api::delete_key(&provider)
}

#[tauri::command]
async fn ai_analyze_api(
    mode: String,
    provider: String,
    model: String,
    endpoint: String,
    source: String,
    language: String,
) -> Result<ai::Recognition, String> {
    tauri::async_runtime::spawn_blocking(move || {
        ai_api::analyze(&mode, &provider, &model, &endpoint, &language, &source)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
fn classify_source(source: String, language: String) -> Option<ai::Recognition> {
    syntax::classify(&source, &language)
}

#[tauri::command]
fn build_flowchart(source: String, language: String) -> Result<syntax::Flowchart, String> {
    syntax::build(&source, &language)
}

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
    if language == "rust" {
        #[cfg(windows)]
        return Err("В Windows-сборке пока доступен только Python.".into());
        #[cfg(not(windows))]
        {
            let compiler = find_on_path("rustc");
            let debugger = find_on_path("rust-gdb");
            return match (compiler, debugger) {
                (Some(compiler), Some(debugger)) => Ok(format!(
                    "Rust доступен · rustc: {} · отладчик: {}",
                    compiler.display(),
                    debugger.display()
                )),
                (compiler, debugger) => {
                    let mut missing = Vec::new();
                    if compiler.is_none() {
                        missing.push("rustc");
                    }
                    if debugger.is_none() {
                        missing.push("rust-gdb");
                    }
                    Err(format!(
                        "Rust недоступен: не найден {}. Установите Rust и GDB.",
                        missing.join(" и ")
                    ))
                }
            };
        }
    }
    #[cfg(windows)]
    return Err("В Windows-сборке пока доступен только Python.".into());
    #[cfg(not(windows))]
    {
        let compiler = find_on_path("clang++");
        let debugger = find_on_path("gdb");
        match (compiler, debugger) {
            (Some(compiler), Some(debugger)) => Ok(format!(
                "C++ доступен · clang++: {} · GDB DAP: {}",
                compiler.display(),
                debugger.display()
            )),
            (compiler, debugger) => {
                let mut missing = Vec::new();
                if compiler.is_none() {
                    missing.push("clang++");
                }
                if debugger.is_none() {
                    missing.push("gdb");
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
    stdin_data: String,
    working_directory: Option<String>,
) -> Result<Value, String> {
    let working_directory = working_directory
        .map(|path| canonical_workspace(&path).map(|path| path.to_string_lossy().into_owned()))
        .transpose()?;
    tauri::async_runtime::spawn_blocking(move || {
        python_trace::capture(
            source,
            max_steps,
            breakpoints,
            stdin_data,
            working_directory,
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn start_debug(
    state: State<'_, SessionManager>,
    source: String,
    language: String,
    breakpoints: Vec<Value>,
    stdin_data: String,
    working_directory: Option<String>,
) -> Result<Value, String> {
    let working_directory = working_directory
        .map(|path| canonical_workspace(&path).map(|path| path.to_string_lossy().into_owned()))
        .transpose()?;
    #[cfg(windows)]
    {
        let _ = (
            state,
            source,
            language,
            breakpoints,
            stdin_data,
            working_directory,
        );
        return Err("В Windows-сборке пока доступен только Python.".into());
    }
    #[cfg(not(windows))]
    {
        let manager = state.inner().clone();
        tauri::async_runtime::spawn_blocking(move || {
            manager.start(source, language, breakpoints, stdin_data, working_directory)
        })
        .await
        .map_err(|e| e.to_string())?
    }
}

#[tauri::command]
async fn read_stdin_file(path: String, working_directory: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = canonical_workspace(&working_directory)?;
        let file = Path::new(&path)
            .canonicalize()
            .map_err(|error| error.to_string())?;
        if !file.starts_with(&root) {
            return Err("Файл ввода должен находиться внутри рабочей папки.".into());
        }
        let mut contents = String::new();
        std::fs::File::open(file)
            .map_err(|error| error.to_string())?
            .take(1024 * 1024 + 1)
            .read_to_string(&mut contents)
            .map_err(|error| format!("Не удалось прочитать UTF-8 файл: {error}"))?;
        if contents.len() > 1024 * 1024 {
            return Err("Файл ввода больше 1 MiB.".into());
        }
        Ok(contents)
    })
    .await
    .map_err(|error| error.to_string())?
}

fn canonical_workspace(path: &str) -> Result<PathBuf, String> {
    let directory = Path::new(path)
        .canonicalize()
        .map_err(|error| format!("Рабочая папка недоступна: {error}"))?;
    if !directory.is_dir() {
        return Err("Выбранный рабочий путь не является папкой.".into());
    }
    Ok(directory)
}

#[tauri::command]
fn terminal_start(
    app: AppHandle,
    state: State<'_, TerminalManager>,
    working_directory: Option<String>,
    columns: u16,
    rows: u16,
) -> Result<u64, String> {
    let working_directory = working_directory
        .map(|path| canonical_workspace(&path).map(|path| path.to_string_lossy().into_owned()))
        .transpose()?;
    state.start(app, working_directory, columns, rows)
}

#[tauri::command]
fn terminal_write(
    state: State<'_, TerminalManager>,
    session_id: u64,
    data: String,
) -> Result<(), String> {
    state.write(session_id, data)
}

#[tauri::command]
fn terminal_resize(
    state: State<'_, TerminalManager>,
    session_id: u64,
    columns: u16,
    rows: u16,
) -> Result<(), String> {
    state.resize(session_id, columns, rows)
}

#[tauri::command]
fn terminal_stop(state: State<'_, TerminalManager>, session_id: u64) -> Result<(), String> {
    state.stop(session_id)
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
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let root = app.path().app_data_dir()?.join("models");
            app.manage(ModelManager::new(root));
            Ok(())
        })
        .manage(SessionManager::default())
        .manage(TerminalManager::default())
        .invoke_handler(tauri::generate_handler![
            adapter_status,
            read_stdin_file,
            trace_python,
            start_debug,
            debug_control,
            terminal_start,
            terminal_write,
            terminal_resize,
            terminal_stop,
            ai_models,
            ai_model_directory,
            ai_set_model_directory,
            ai_start_download,
            ai_download_status,
            ai_cancel_download,
            ai_import_model,
            ai_remove_model,
            ai_remove_partial,
            ai_select_model,
            ai_analyze,
            ai_api_key_status,
            ai_save_api_key,
            ai_delete_api_key,
            ai_analyze_api,
            classify_source,
            build_flowchart
        ])
        .run(tauri::generate_context!())
        .expect("failed to run algo-view");
}
