use algo_view_dap::{read_message, write_message, Client};
use serde_json::{json, Value};
use std::io::{BufReader, Cursor, Write};
use std::os::unix::net::UnixStream;
use std::sync::Arc;
use std::thread;
use std::time::Duration;

#[test]
fn frames_and_parses_multiple_messages() {
    let mut bytes = Vec::new();
    write_message(&mut bytes, &json!({"type":"event","event":"stopped"})).unwrap();
    write_message(&mut bytes, &json!({"type":"event","event":"continued"})).unwrap();
    let mut reader = BufReader::with_capacity(3, Cursor::new(bytes));
    assert_eq!(
        read_message(&mut reader).unwrap().unwrap()["event"],
        "stopped"
    );
    assert_eq!(
        read_message(&mut reader).unwrap().unwrap()["event"],
        "continued"
    );
    assert!(read_message(&mut reader).unwrap().is_none());
}

#[test]
fn rejects_invalid_frames() {
    for input in [
        b"Content-Length: 9\r\n\r\n{}".as_slice(),
        b"Content-Length: 99999999\r\n\r\n".as_slice(),
        b"Other: 2\r\n\r\n{}".as_slice(),
    ] {
        assert!(read_message(&mut BufReader::new(Cursor::new(input))).is_err());
    }
}

#[test]
fn correlates_out_of_order_responses_and_delivers_events() {
    let (client_side, adapter_side) = UnixStream::pair().unwrap();
    let client = Arc::new(Client::new(client_side.try_clone().unwrap(), client_side));
    let adapter = thread::spawn(move || {
        let mut reader = BufReader::new(adapter_side.try_clone().unwrap());
        let first = read_message(&mut reader).unwrap().unwrap();
        let second = read_message(&mut reader).unwrap().unwrap();
        let mut writer = adapter_side;
        write_message(&mut writer, &json!({"type":"event","event":"stopped"})).unwrap();
        for request in [second, first] {
            write_message(&mut writer, &json!({"type":"response","request_seq":request["seq"],"success":true,"body":{"command":request["command"]}})).unwrap();
        }
        writer.flush().unwrap();
    });
    let one = Arc::clone(&client);
    let a = thread::spawn(move || {
        one.request("alpha", Value::Null, Duration::from_secs(2))
            .unwrap()
    });
    let two = Arc::clone(&client);
    let b = thread::spawn(move || {
        two.request("beta", Value::Null, Duration::from_secs(2))
            .unwrap()
    });
    assert_eq!(a.join().unwrap()["body"]["command"], "alpha");
    assert_eq!(b.join().unwrap()["body"]["command"], "beta");
    assert_eq!(
        client.next_event(Duration::from_secs(1)).unwrap().unwrap()["event"],
        "stopped"
    );
    adapter.join().unwrap();
}

#[test]
fn times_out_unanswered_request() {
    let (client_side, _adapter_side) = UnixStream::pair().unwrap();
    let client = Client::new(client_side.try_clone().unwrap(), client_side);
    let error = client
        .request("pause", Value::Null, Duration::from_millis(20))
        .unwrap_err();
    assert_eq!(error.kind(), std::io::ErrorKind::TimedOut);
}
