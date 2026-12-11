//! Run with `cargo test --offline --test debugpy_real -- --ignored --nocapture`.
use algo_view_dap::Adapter;
use serde_json::json;
use std::fs;
use std::path::PathBuf;
use std::process::Command;
use std::time::Duration;

fn find_python() -> PathBuf {
    let output = Command::new("which").arg("python3").output().unwrap();
    assert!(output.status.success());
    PathBuf::from(String::from_utf8(output.stdout).unwrap().trim())
}

#[test]
#[ignore = "requires Python with debugpy installed"]
fn debugs_real_python_program() {
    let python = find_python();
    let work = std::env::temp_dir().join(format!("algo-view-python-{}", std::process::id()));
    fs::create_dir_all(&work).unwrap();
    let source = work.join("main.py");
    fs::write(
        &source,
        "values = [3, 5, 8]\ntotal = sum(values)\nprint(total)\n",
    )
    .unwrap();
    let adapter = Adapter::spawn(&python, &["-m".into(), "debugpy.adapter".into()]).unwrap();
    let timeout = Duration::from_secs(15);
    adapter.client.request("initialize", json!({"clientID":"algo-view-test","adapterID":"debugpy","linesStartAt1":true,"columnsStartAt1":true,"pathFormat":"path"}), timeout).unwrap();
    std::thread::scope(|scope| {
        let launch = scope.spawn(|| adapter.client.request("launch", json!({"type":"debugpy","request":"launch","program":source,"cwd":work,"python":[python],"console":"internalConsole","justMyCode":true,"subProcess":false}), timeout));
        let mut initialized = false;
        for _ in 0..100 {
            if let Some(event) = adapter.client.next_event(Duration::from_secs(1)).unwrap() {
                eprintln!("before breakpoint: {event}");
                if event["event"] == "initialized" {
                    initialized = true;
                    break;
                }
                if event["type"] == "transport_error" {
                    panic!("{event}");
                }
            }
        }
        assert!(initialized, "debugpy did not initialize");
        let bp = adapter
            .client
            .request(
                "setBreakpoints",
                json!({"source":{"path":source},"breakpoints":[{"line":3}]}),
                timeout,
            )
            .unwrap();
        assert_eq!(bp["body"]["breakpoints"][0]["verified"], true);
        adapter
            .client
            .request("configurationDone", json!({}), timeout)
            .unwrap();
        launch.join().unwrap().unwrap();
    });
    let mut stopped = None;
    for _ in 0..100 {
        if let Some(event) = adapter.client.next_event(Duration::from_secs(1)).unwrap() {
            eprintln!("event: {event}");
            if event["event"] == "stopped" {
                stopped = Some(event);
                break;
            }
            if event["type"] == "transport_error" {
                panic!("{event}");
            }
        }
    }
    let stopped = stopped.expect("Python breakpoint was not hit");
    let thread_id = stopped["body"]["threadId"].as_u64().unwrap();
    let stack = adapter
        .client
        .request("stackTrace", json!({"threadId":thread_id}), timeout)
        .unwrap();
    assert_eq!(stack["body"]["stackFrames"][0]["line"], 3);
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
    eprintln!("variables: {variables}");
    assert!(variables["body"]["variables"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v["name"] == "total" && v["value"] == "16"));
    adapter
        .client
        .request("disconnect", json!({"terminateDebuggee":true}), timeout)
        .unwrap();
    drop(adapter);
    fs::remove_dir_all(work).unwrap();
}
