use serde_json::{json, Value};
use std::fs;
use std::io::{BufRead, BufReader};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

static NEXT_RUN: AtomicU64 = AtomicU64::new(1);
const RUNNER: &str = include_str!("python_trace.py");

fn python_command() -> Result<(std::path::PathBuf, Vec<&'static str>), String> {
    #[cfg(windows)]
    let candidates: &[(&str, &[&str])] = &[
        ("python.exe", &[]),
        ("python3.exe", &[]),
        ("py.exe", &["-3"]),
    ];
    #[cfg(not(windows))]
    let candidates: &[(&str, &[&str])] =
        &[("/usr/bin/python3", &[]), ("python3", &[]), ("python", &[])];

    for (name, args) in candidates {
        let candidate = std::path::PathBuf::from(name);
        if candidate.is_absolute() && candidate.is_file() {
            return Ok((candidate, args.to_vec()));
        }
        if !candidate.is_absolute() {
            if let Some(paths) = std::env::var_os("PATH") {
                for directory in std::env::split_paths(&paths) {
                    let path = directory.join(name);
                    if path.is_file() {
                        return Ok((path, args.to_vec()));
                    }
                }
            }
        }
    }
    Err("Python 3 was not found. Install Python and add it to PATH.".into())
}

pub fn python_executable() -> Result<String, String> {
    let (path, _) = python_command()?;
    Ok(path.display().to_string())
}

struct WorkDir(std::path::PathBuf);
impl Drop for WorkDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

pub fn capture(
    source: String,
    requested_steps: u32,
    breakpoints: Vec<Value>,
    stdin_data: String,
    working_directory: Option<String>,
) -> Result<Value, String> {
    if source.len() > 1024 * 1024 {
        return Err("Source file exceeds 1 MiB".into());
    }
    if stdin_data.len() > 1024 * 1024 {
        return Err("Program input exceeds 1 MiB".into());
    }
    let steps = requested_steps.clamp(1, 500);
    let dir = std::env::temp_dir().join(format!(
        "algo-view-py-{}-{}",
        std::process::id(),
        NEXT_RUN.fetch_add(1, Ordering::Relaxed)
    ));
    fs::create_dir(&dir).map_err(|e| e.to_string())?;
    let _guard = WorkDir(dir.clone());
    let source_path = dir.join("main.py");
    let runner_path = dir.join("runner.py");
    let trace_path = dir.join("trace.jsonl");
    let stdin_path = dir.join("stdin.txt");
    fs::write(&source_path, source).map_err(|e| e.to_string())?;
    fs::write(&runner_path, RUNNER).map_err(|e| e.to_string())?;
    fs::write(&stdin_path, stdin_data).map_err(|e| e.to_string())?;
    let (executable, prefix_args) = python_command()?;
    let mut command = Command::new(executable);
    command.args(prefix_args);
    let mut child = command
        .arg("-I")
        .arg(&runner_path)
        .arg(&source_path)
        .arg(&trace_path)
        .arg(steps.to_string())
        .arg(serde_json::to_string(&breakpoints).map_err(|e| e.to_string())?)
        .current_dir(
            working_directory
                .map(std::path::PathBuf::from)
                .unwrap_or_else(|| dir.clone()),
        )
        .stdin(Stdio::from(
            fs::File::open(&stdin_path).map_err(|e| e.to_string())?,
        ))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| format!("Python 3 unavailable: {e}"))?;
    let deadline = Instant::now() + Duration::from_secs(10);
    let timed_out = loop {
        match child.try_wait().map_err(|e| e.to_string())? {
            Some(_) => break false,
            None if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                break true;
            }
            None => thread::sleep(Duration::from_millis(20)),
        }
    };
    let file = fs::File::open(&trace_path).map_err(|e| format!("Python trace unavailable: {e}"))?;
    if file.metadata().map_err(|e| e.to_string())?.len() > 16 * 1024 * 1024 {
        return Err("Python trace exceeded 16 MiB".into());
    }
    let mut snapshots = Vec::new();
    for line in BufReader::new(file).lines() {
        let line = line.map_err(|e| e.to_string())?;
        if let Ok(value) = serde_json::from_str::<Value>(&line) {
            snapshots.push(value);
        }
    }
    if timed_out {
        snapshots.push(json!({"status":"terminated","error":"Выполнение остановлено по таймауту 10 секунд.","output":""}));
    }
    if snapshots.is_empty() {
        return Err("Python produced no trace".into());
    }
    Ok(json!({"snapshots":snapshots}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn traces_real_python_values_and_frames() {
        let result = capture(
            "values = [3, 5, 8]\ntotal = sum(values)\nprint(total)\n".into(),
            100,
            vec![],
            String::new(),
            None,
        )
        .unwrap();
        let snapshots = result["snapshots"].as_array().unwrap();
        assert!(snapshots.iter().any(|step| step["frames"][0]["line"] == 3
            && step["variables"]
                .as_array()
                .unwrap()
                .iter()
                .any(|v| v["name"] == "total" && v["value"] == "16")));
        assert!(snapshots
            .iter()
            .any(|step| step["variables"]
                .as_array()
                .is_some_and(|variables| variables
                    .iter()
                    .any(|v| v["name"] == "values" && v["children"][2]["value"] == "8"))));
        assert_eq!(snapshots.last().unwrap()["status"], "terminated");
    }

    #[test]
    fn bounds_infinite_loop_by_step_count() {
        let result = capture(
            "x = 0\nwhile True:\n x += 1\n".into(),
            10,
            vec![],
            String::new(),
            None,
        )
        .unwrap();
        let snapshots = result["snapshots"].as_array().unwrap();
        assert_eq!(
            snapshots
                .iter()
                .filter(|s| s["status"] == "stopped")
                .count(),
            10
        );
        assert_eq!(snapshots.last().unwrap()["traceTruncated"], true);
        assert!(snapshots.last().unwrap()["error"]
            .as_str()
            .unwrap()
            .contains("100000"));
    }

    #[test]
    fn finishes_insertion_sort_after_snapshot_limit() {
        let source = r#"def insertion_sort(arr: list[int]) -> list[int]:
    for i in range(1, len(arr)):
        current = arr[i]
        j = i - 1
        while j >= 0 and arr[j] > current:
            arr[j + 1] = arr[j]
            j -= 1
        arr[j + 1] = current
    return arr

raw = input("Введите числа через пробел: ")
nums = [int(x) for x in raw.split()]
print("Результат:", insertion_sort(nums))
"#;
        let input = "44 38 37 29 28 10 10 9 8 6 5 4 3 2 2 1 1 1 0\n";
        let result = capture(source.into(), 300, vec![], input.into(), None).unwrap();
        let snapshots = result["snapshots"].as_array().unwrap();
        let output = snapshots
            .iter()
            .filter_map(|snapshot| snapshot["output"].as_str())
            .collect::<String>();

        assert_eq!(snapshots.last().unwrap()["traceTruncated"], true);
        assert_eq!(snapshots.last().unwrap()["error"], Value::Null);
        assert!(output.contains("Введите числа через пробел: 44 38 37 29"));
        assert!(output.ends_with(
            "Результат: [0, 1, 1, 1, 2, 2, 3, 4, 5, 6, 8, 9, 10, 10, 28, 29, 37, 38, 44]\n"
        ));
    }

    #[test]
    fn traces_function_frames_output_and_exception() {
        let result = capture(
            "def double(value):\n    result = value * 2\n    return result\n\nanswer = double(7)\nprint(answer)\nraise ValueError('boom')\n".into(),
            100,
            vec![],
            String::new(),
            None,
        )
        .unwrap();
        let snapshots = result["snapshots"].as_array().unwrap();
        assert!(snapshots.iter().any(|step| {
            step["frames"]
                .as_array()
                .is_some_and(|frames| frames.len() == 2 && frames[0]["name"] == "double")
        }));
        assert_eq!(
            snapshots
                .iter()
                .filter_map(|step| step["output"].as_str())
                .collect::<String>(),
            "14\n"
        );
        assert!(snapshots.last().unwrap()["error"]
            .as_str()
            .unwrap()
            .contains("ValueError: boom"));
    }

    #[test]
    fn passes_prefilled_stdin_to_python_input() {
        let result = capture(
            "name = input('Name? ')\nprint('Hello', name)\n".into(),
            100,
            vec![],
            "Ada\n".into(),
            None,
        )
        .unwrap();
        let snapshots = result["snapshots"].as_array().unwrap();
        assert!(snapshots
            .iter()
            .any(|snapshot| snapshot["variables"]
                .as_array()
                .is_some_and(|variables| variables
                    .iter()
                    .any(|value| value["name"] == "name" && value["value"] == "'Ada'"))));
        let output = snapshots
            .iter()
            .filter_map(|snapshot| snapshot["output"].as_str())
            .collect::<String>();
        assert_eq!(output, "Name? Ada\nHello Ada\n");
    }

    #[test]
    fn runs_with_selected_working_directory() {
        let workspace = std::env::temp_dir().join(format!(
            "algo-view-python-cwd-{}-{}",
            std::process::id(),
            NEXT_RUN.fetch_add(1, Ordering::Relaxed)
        ));
        fs::create_dir(&workspace).unwrap();
        fs::write(workspace.join("number.txt"), "17\n").unwrap();
        let result = capture(
            "value = open('number.txt', encoding='utf-8').read().strip()\nprint(value)\n".into(),
            100,
            vec![],
            String::new(),
            Some(workspace.to_string_lossy().into_owned()),
        );
        let _ = fs::remove_dir_all(&workspace);
        let snapshots = result.unwrap()["snapshots"].as_array().unwrap().clone();
        let output = snapshots
            .iter()
            .filter_map(|snapshot| snapshot["output"].as_str())
            .collect::<String>();
        assert_eq!(output, "17\n");
    }
}
