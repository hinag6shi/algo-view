//! DAP transport and process ownership, independent of the desktop UI.
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc, Mutex};
use std::thread;
use std::time::Duration;

const MAX_MESSAGE_BYTES: usize = 16 * 1024 * 1024;
const MAX_HEADER_BYTES: usize = 8192;

pub fn read_message(reader: &mut impl BufRead) -> io::Result<Option<Value>> {
    let mut length = None;
    let mut header_bytes = 0;
    loop {
        let mut line = Vec::new();
        let n = reader
            .take((MAX_HEADER_BYTES - header_bytes + 1) as u64)
            .read_until(b'\n', &mut line)?;
        if n == 0 {
            return if header_bytes == 0 {
                Ok(None)
            } else {
                Err(io::Error::new(
                    io::ErrorKind::UnexpectedEof,
                    "incomplete DAP header",
                ))
            };
        }
        header_bytes += n;
        if header_bytes > MAX_HEADER_BYTES || !line.ends_with(b"\r\n") {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "invalid DAP header",
            ));
        }
        if line == b"\r\n" {
            break;
        }
        let header = std::str::from_utf8(&line)
            .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?;
        if let Some(raw) = header.strip_prefix("Content-Length: ") {
            if length.is_some() {
                return Err(io::Error::new(
                    io::ErrorKind::InvalidData,
                    "duplicate Content-Length",
                ));
            }
            length = Some(
                raw.trim()
                    .parse::<usize>()
                    .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))?,
            );
        }
    }
    let length = length
        .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "missing Content-Length"))?;
    if length > MAX_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidData,
            "DAP message too large",
        ));
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    serde_json::from_slice(&body)
        .map(Some)
        .map_err(|e| io::Error::new(io::ErrorKind::InvalidData, e))
}

pub fn write_message(writer: &mut impl Write, value: &Value) -> io::Result<()> {
    let body = serde_json::to_vec(value)?;
    if body.len() > MAX_MESSAGE_BYTES {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "DAP message too large",
        ));
    }
    write!(writer, "Content-Length: {}\r\n\r\n", body.len())?;
    writer.write_all(&body)?;
    writer.flush()
}

type Pending = HashMap<u64, mpsc::Sender<io::Result<Value>>>;

pub struct Client<W: Write + Send + 'static> {
    writer: Mutex<W>,
    pending: Arc<Mutex<Pending>>,
    sequence: AtomicU64,
    events: Mutex<mpsc::Receiver<Value>>,
}

impl<W: Write + Send + 'static> Client<W> {
    pub fn new<R: Read + Send + 'static>(reader: R, writer: W) -> Self {
        let pending: Arc<Mutex<Pending>> = Arc::new(Mutex::new(HashMap::new()));
        let pending_for_thread = Arc::clone(&pending);
        let (event_tx, event_rx) = mpsc::channel();
        thread::spawn(move || {
            let mut reader = BufReader::new(reader);
            let failure = loop {
                match read_message(&mut reader) {
                    Ok(Some(value)) => match value.get("type").and_then(Value::as_str) {
                        Some("response") => {
                            if let Some(seq) = value.get("request_seq").and_then(Value::as_u64) {
                                if let Some(tx) = pending_for_thread.lock().unwrap().remove(&seq) {
                                    let _ = tx.send(Ok(value));
                                }
                            }
                        }
                        Some("event") => {
                            let _ = event_tx.send(value);
                        }
                        _ => break "invalid DAP message type".to_string(),
                    },
                    Ok(None) => break "adapter closed DAP stream".to_string(),
                    Err(e) => break e.to_string(),
                }
            };
            for (_, tx) in pending_for_thread.lock().unwrap().drain() {
                let _ = tx.send(Err(io::Error::new(
                    io::ErrorKind::BrokenPipe,
                    failure.clone(),
                )));
            }
            let _ = event_tx.send(json!({"type":"transport_error","message":failure}));
        });
        Self {
            writer: Mutex::new(writer),
            pending,
            sequence: AtomicU64::new(1),
            events: Mutex::new(event_rx),
        }
    }

    pub fn request(&self, command: &str, arguments: Value, timeout: Duration) -> io::Result<Value> {
        let seq = self.sequence.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        self.pending.lock().unwrap().insert(seq, tx);
        let request = json!({"seq":seq,"type":"request","command":command,"arguments":arguments});
        if let Err(e) = write_message(&mut *self.writer.lock().unwrap(), &request) {
            self.pending.lock().unwrap().remove(&seq);
            return Err(e);
        }
        match rx.recv_timeout(timeout) {
            Ok(Ok(response)) if response.get("success") == Some(&Value::Bool(true)) => Ok(response),
            Ok(Ok(response)) => Err(io::Error::other(
                response
                    .get("message")
                    .and_then(Value::as_str)
                    .unwrap_or_else(|| {
                        response
                            .get("body")
                            .and_then(|b| b.get("error"))
                            .and_then(|e| e.get("format"))
                            .and_then(Value::as_str)
                            .unwrap_or("DAP request failed")
                    })
                    .to_owned(),
            )),
            Ok(Err(e)) => Err(e),
            Err(mpsc::RecvTimeoutError::Timeout) => {
                self.pending.lock().unwrap().remove(&seq);
                Err(io::Error::new(
                    io::ErrorKind::TimedOut,
                    format!("DAP {command} timed out"),
                ))
            }
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "DAP reader stopped",
            )),
        }
    }

    pub fn next_event(&self, timeout: Duration) -> io::Result<Option<Value>> {
        match self.events.lock().unwrap().recv_timeout(timeout) {
            Ok(event) => Ok(Some(event)),
            Err(mpsc::RecvTimeoutError::Timeout) => Ok(None),
            Err(mpsc::RecvTimeoutError::Disconnected) => Err(io::Error::new(
                io::ErrorKind::BrokenPipe,
                "DAP reader stopped",
            )),
        }
    }
}

pub struct Adapter {
    child: Child,
    pub client: Client<std::process::ChildStdin>,
}

impl Adapter {
    /// `executable` is an explicit path. Arguments are passed without a shell.
    pub fn spawn(executable: &std::path::Path, args: &[String]) -> io::Result<Self> {
        if !executable.is_file() {
            return Err(io::Error::new(
                io::ErrorKind::NotFound,
                format!("adapter not found: {}", executable.display()),
            ));
        }
        let mut child = Command::new(executable)
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()?;
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| io::Error::other("adapter stdin unavailable"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| io::Error::other("adapter stdout unavailable"))?;
        Ok(Self {
            child,
            client: Client::new(stdout, stdin),
        })
    }
}

impl Drop for Adapter {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}
