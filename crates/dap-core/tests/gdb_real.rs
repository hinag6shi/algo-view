//! Run explicitly with `cargo test --offline --test gdb_real -- --ignored`.
use algo_view_dap::Adapter;
use serde_json::json;
use std::fs;
use std::path::Path;
use std::process::Command;
use std::time::Duration;

#[test]
#[ignore = "requires clang++, gdb --interpreter=dap and Linux ptrace permission"]
fn debugs_real_cpp_program() {
    let work = std::env::temp_dir().join(format!("algo-view-dap-{}", std::process::id()));
    fs::create_dir_all(&work).unwrap();
    let source = work.join("main.cpp");
    let binary = work.join("program");
    fs::write(&source, "#include <iostream>\nint main() {\n  int value = 42;\n  std::cout << value << std::endl;\n  return 0;\n}\n").unwrap();
    assert!(Command::new("clang++")
        .args(["-g", "-O0"])
        .arg(&source)
        .arg("-o")
        .arg(&binary)
        .status()
        .unwrap()
        .success());
    let adapter = Adapter::spawn(
        Path::new("/usr/bin/gdb"),
        &[
            "--interpreter=dap".into(),
            "-iex".into(),
            "set debuginfod enabled off".into(),
        ],
    )
    .unwrap();
    let timeout = Duration::from_secs(10);
    adapter.client.request("initialize", json!({"clientID":"algo-view-test","adapterID":"gdb","linesStartAt1":true,"columnsStartAt1":true,"pathFormat":"path"}), timeout).unwrap();
    std::thread::scope(|scope| {
        let launch = scope.spawn(|| {
            adapter.client.request(
                "launch",
                json!({"program":binary,"stopOnEntry":false}),
                timeout,
            )
        });
        let bp = adapter
            .client
            .request(
                "setBreakpoints",
                json!({"source":{"path":source},"breakpoints":[{"line":4}]}),
                timeout,
            )
            .unwrap();
        assert_eq!(bp["body"]["breakpoints"].as_array().unwrap().len(), 1);
        adapter
            .client
            .request("configurationDone", json!({}), timeout)
            .unwrap();
        launch.join().unwrap().unwrap();
    });
    let mut stopped = None;
    for _ in 0..100 {
        if let Some(event) = adapter.client.next_event(Duration::from_secs(1)).unwrap() {
            if event["event"] == "stopped" {
                stopped = Some(event);
                break;
            }
            if event["event"] == "transport_error" {
                panic!("{event}");
            }
        }
    }
    let stopped = stopped.expect("breakpoint was not hit");
    let thread_id = stopped["body"]["threadId"].as_u64().unwrap();
    let stack = adapter
        .client
        .request("stackTrace", json!({"threadId":thread_id}), timeout)
        .unwrap();
    assert_eq!(stack["body"]["stackFrames"][0]["line"], 4);
    let frame_id = stack["body"]["stackFrames"][0]["id"].as_u64().unwrap();
    let scopes = adapter
        .client
        .request("scopes", json!({"frameId":frame_id}), timeout)
        .unwrap();
    let reference = scopes["body"]["scopes"][0]["variablesReference"]
        .as_u64()
        .unwrap();
    let variables = adapter
        .client
        .request(
            "variables",
            json!({"variablesReference":reference}),
            timeout,
        )
        .unwrap();
    assert!(variables["body"]["variables"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["name"] == "value" && v["value"] == "42"));
    adapter
        .client
        .request("disconnect", json!({"terminateDebuggee":true}), timeout)
        .unwrap();
    drop(adapter);
    fs::remove_dir_all(work).unwrap();
}
