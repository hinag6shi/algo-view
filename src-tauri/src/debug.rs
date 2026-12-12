use algo_view_dap::Adapter;
use serde_json::{json, Value};
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

const TIMEOUT: Duration = Duration::from_secs(15);
static NEXT_DIR: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Default)]
pub struct SessionManager(Arc<Mutex<Option<Session>>>);

struct Session {
    adapter: Adapter,
    dir: PathBuf,
    source: PathBuf,
    thread_id: Option<u64>,
}

impl Drop for Session {
    fn drop(&mut self) {
        let _ = self.adapter.client.request(
            "disconnect",
            json!({"terminateDebuggee":true}),
            Duration::from_secs(2),
        );
        let _ = fs::remove_dir_all(&self.dir);
    }
}

impl SessionManager {
    pub fn start(
        &self,
        source_text: String,
        breakpoints: Vec<Value>,
        stdin_data: String,
        working_directory: Option<String>,
    ) -> Result<Value, String> {
        if source_text.len() > 1024 * 1024 {
            return Err("Source file exceeds 1 MiB".into());
        }
        if stdin_data.len() > 1024 * 1024 {
            return Err("Program input exceeds 1 MiB".into());
        }
        if breakpoints
            .iter()
            .any(|bp| bp["line"].as_u64().unwrap_or(0) == 0)
        {
            return Err("Breakpoint lines must be positive".into());
        }
        let mut current = self.0.lock().map_err(|e| e.to_string())?;
        *current = None;
        let dir = std::env::temp_dir().join(format!(
            "algo-view-{}-{}",
            std::process::id(),
            NEXT_DIR.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&dir).map_err(|e| e.to_string())?;
        let source = dir.join("main.cpp");
        let binary = dir.join("program");
        let stdin_file = dir.join("stdin.txt");
        let wrapper = dir.join("inferior-wrapper.sh");
        fs::write(&source, source_text).map_err(|e| e.to_string())?;
        fs::write(&stdin_file, stdin_data).map_err(|e| e.to_string())?;
        let shell_input = stdin_file.to_string_lossy().replace('\'', "'\\''");
        fs::write(
            &wrapper,
            format!("#!/bin/sh\nexec \"$@\" < '{shell_input}'\n"),
        )
        .map_err(|e| e.to_string())?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&wrapper, fs::Permissions::from_mode(0o700))
                .map_err(|e| e.to_string())?;
        }
        let compile = Command::new("clang++")
            .args(["-g", "-O0"])
            .arg(&source)
            .arg("-o")
            .arg(&binary)
            .output()
            .map_err(|e| format!("clang++ unavailable: {e}"))?;
        if !compile.status.success() {
            let message = String::from_utf8_lossy(&compile.stderr).into_owned();
            let _ = fs::remove_dir_all(&dir);
            return Err(message);
        }
        let adapter_args = vec![
            "--interpreter=dap".into(),
            "-iex".into(),
            "set debuginfod enabled off".into(),
            "-iex".into(),
            format!("set exec-wrapper \"{}\"", gdb_quote(&wrapper)),
        ];
        let adapter = Adapter::spawn(std::path::Path::new("/usr/bin/gdb"), &adapter_args)
            .map_err(|e| e.to_string())?;
        adapter.client.request("initialize", json!({"clientID":"algo-view","adapterID":"gdb","linesStartAt1":true,"columnsStartAt1":true,"pathFormat":"path"}), TIMEOUT).map_err(|e| e.to_string())?;
        let mut session = Session {
            adapter,
            dir,
            source,
            thread_id: None,
        };
        let dap_breakpoints: Vec<Value> = breakpoints
            .iter()
            .filter(|bp| bp["enabled"] != false)
            .map(|bp| {
                let mut dap = json!({"line":bp["line"]});
                if let Some(condition) = bp["condition"].as_str().filter(|c| !c.trim().is_empty()) {
                    dap["condition"] = json!(condition);
                }
                dap
            })
            .collect();
        let breakpoint_result = std::thread::scope(|scope| {
            let launch = scope.spawn(|| {
                session.adapter.client.request(
                    "launch",
                    json!({"program":binary,"stopOnEntry":dap_breakpoints.is_empty(),"cwd":working_directory}),
                    TIMEOUT,
                )
            });
            let breakpoints = session
                .adapter
                .client
                .request(
                    "setBreakpoints",
                    json!({"source":{"path":session.source},"breakpoints":dap_breakpoints}),
                    TIMEOUT,
                )
                .map_err(|e| e.to_string())?;
            let verification = breakpoints["body"]["breakpoints"].clone();
            session
                .adapter
                .client
                .request("configurationDone", json!({}), TIMEOUT)
                .map_err(|e| e.to_string())?;
            launch
                .join()
                .map_err(|_| "launch thread failed".to_string())?
                .map_err(|e| e.to_string())?;
            Ok::<Value, String>(verification)
        })?;
        let mut snapshot = snapshot(&mut session)?;
        snapshot["breakpoints"] = breakpoint_result;
        *current = Some(session);
        Ok(snapshot)
    }

    pub fn control(&self, command: &str) -> Result<Value, String> {
        let mut current = self.0.lock().map_err(|e| e.to_string())?;
        let session = current.as_mut().ok_or("No active debug session")?;
        if command == "disconnect" {
            *current = None;
            return Ok(json!({"status":"disconnected"}));
        }
        if !matches!(command, "continue" | "next" | "stepIn" | "stepOut") {
            return Err("Unsupported debug command".into());
        }
        let thread_id = session.thread_id.ok_or("No stopped thread available")?;
        session
            .adapter
            .client
            .request(command, json!({"threadId":thread_id}), TIMEOUT)
            .map_err(|e| e.to_string())?;
        snapshot(session)
    }
}

fn gdb_quote(path: &std::path::Path) -> String {
    path.to_string_lossy()
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
}

fn snapshot(session: &mut Session) -> Result<Value, String> {
    let mut output = String::new();
    let mut output_truncated = false;
    for _ in 0..200 {
        let event = session
            .adapter
            .client
            .next_event(TIMEOUT)
            .map_err(|e| e.to_string())?
            .ok_or("Timed out waiting for debugger event")?;
        match event["event"].as_str() {
            Some("output") => {
                if let Some(text) = event["body"]["output"].as_str() {
                    if output.len().saturating_add(text.len()) <= 1024 * 1024 {
                        output.push_str(text);
                    } else if !output_truncated {
                        output.push_str("\n[output truncated at 1 MiB per stop]\n");
                        output_truncated = true;
                    }
                }
            }
            Some("stopped") => {
                let thread_id = event["body"]["threadId"]
                    .as_u64()
                    .ok_or("Stopped event has no thread ID")?;
                session.thread_id = Some(thread_id);
                let stack = session
                    .adapter
                    .client
                    .request("stackTrace", json!({"threadId":thread_id}), TIMEOUT)
                    .map_err(|e| e.to_string())?;
                let frames = stack["body"]["stackFrames"].clone();
                let frame_id = frames[0]["id"].as_u64().ok_or("No stack frame available")?;
                let scopes = session
                    .adapter
                    .client
                    .request("scopes", json!({"frameId":frame_id}), TIMEOUT)
                    .map_err(|e| e.to_string())?;
                let mut variables = Vec::new();
                let mut remaining = 128;
                if let Some(items) = scopes["body"]["scopes"].as_array() {
                    for scope in items {
                        if let Some(reference) = scope["variablesReference"].as_u64() {
                            variables.extend(read_variables(
                                &session.adapter,
                                reference,
                                2,
                                &mut remaining,
                            )?);
                        }
                    }
                }
                return Ok(
                    json!({"status":"stopped","reason":event["body"]["reason"],"frames":frames,"variables":variables,"output":output}),
                );
            }
            Some("terminated") | Some("exited") => {
                return Ok(json!({"status":"terminated","output":output}))
            }
            Some("transport_error") => {
                return Err(event["message"]
                    .as_str()
                    .unwrap_or("DAP transport error")
                    .into())
            }
            _ => {}
        }
    }
    Err("Too many debugger events without a stop".into())
}

fn read_variables(
    adapter: &Adapter,
    reference: u64,
    depth: u8,
    remaining: &mut usize,
) -> Result<Vec<Value>, String> {
    if reference == 0 || *remaining == 0 {
        return Ok(Vec::new());
    }
    let reply = adapter
        .client
        .request(
            "variables",
            json!({"variablesReference": reference}),
            TIMEOUT,
        )
        .map_err(|e| e.to_string())?;
    let mut result = Vec::new();
    if let Some(items) = reply["body"]["variables"].as_array() {
        for item in items {
            if *remaining == 0 {
                break;
            }
            *remaining -= 1;
            let mut variable = item.clone();
            if depth > 0 {
                if let Some(child_reference) = item["variablesReference"].as_u64() {
                    if child_reference != 0 {
                        variable["children"] = json!(read_variables(
                            adapter,
                            child_reference,
                            depth - 1,
                            remaining
                        )?);
                    }
                }
            }
            result.push(variable);
        }
    }
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires clang++ and GDB DAP"]
    fn manager_debugs_real_cpp() {
        let manager = SessionManager::default();
        let state = manager.start("#include <iostream>\nint main() {\n int value = 42;\n std::cout << value << std::endl;\n return 0;\n}\n".into(), vec![json!({"line":4,"condition":"value == 42","enabled":true})], String::new(), None).unwrap();
        assert_eq!(state["status"], "stopped");
        assert_eq!(state["frames"][0]["line"], 4);
        assert!(state["variables"]
            .as_array()
            .unwrap()
            .iter()
            .any(|v| v["name"] == "value" && v["value"] == "42"));
        let next = manager.control("next").unwrap();
        assert!(next["status"] == "stopped" || next["status"] == "terminated");
        manager.control("disconnect").unwrap();
    }

    #[test]
    #[ignore = "requires clang++ and GDB DAP"]
    fn captures_array_elements_from_real_runtime() {
        let manager = SessionManager::default();
        let state = manager.start("int main() {\n int values[3] = {3, 5, 8};\n int total = values[0] + values[1];\n return total;\n}\n".into(), vec![json!({"line":3,"enabled":true})], String::new(), None).unwrap();
        let values = state["variables"]
            .as_array()
            .unwrap()
            .iter()
            .find(|v| v["name"] == "values")
            .expect("array variable missing");
        let children = values["children"]
            .as_array()
            .expect("array elements missing");
        assert_eq!(children.len(), 3);
        assert_eq!(children[0]["value"], "3");
        assert_eq!(children[2]["value"], "8");
        manager.control("disconnect").unwrap();
    }

    #[test]
    #[ignore = "requires clang++ and GDB DAP"]
    fn passes_prefilled_stdin_to_cpp_program() {
        let manager = SessionManager::default();
        let source = "#include <iostream>\n#include <string>\nint main() {\n    std::string name;\n    std::cin >> name;\n    std::cout << \"Hello \" << name << std::endl;\n    return 0;\n}\n";
        let state = manager
            .start(
                source.into(),
                vec![json!({"line":6,"enabled":true})],
                "Ada\n".into(),
                None,
            )
            .unwrap();
        assert_eq!(state["status"], "stopped");
        let result = manager.control("continue").unwrap();
        assert!(result["output"]
            .as_str()
            .unwrap_or_default()
            .contains("Hello Ada"));
        manager.control("disconnect").unwrap();
    }
}
