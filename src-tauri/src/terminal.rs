use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::json;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter};

static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

#[derive(Clone, Default)]
pub struct TerminalManager(Arc<Mutex<Option<TerminalSession>>>);

struct TerminalSession {
    id: u64,
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

impl Drop for TerminalSession {
    fn drop(&mut self) {
        let _ = self.killer.kill();
    }
}

impl TerminalManager {
    pub fn start(
        &self,
        app: AppHandle,
        working_directory: Option<String>,
        columns: u16,
        rows: u16,
    ) -> Result<u64, String> {
        let system = native_pty_system();
        let pair = system
            .openpty(PtySize {
                rows: rows.clamp(5, 500),
                cols: columns.clamp(20, 500),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| format!("Не удалось создать терминал: {error}"))?;

        let shell = default_shell();
        let mut command = CommandBuilder::new(&shell);
        command.env("TERM", "xterm-256color");
        command.env("COLORTERM", "truecolor");
        if let Some(directory) = working_directory {
            let directory = Path::new(&directory)
                .canonicalize()
                .map_err(|error| format!("Рабочая папка терминала недоступна: {error}"))?;
            if !directory.is_dir() {
                return Err("Рабочий путь терминала не является папкой.".into());
            }
            command.cwd(directory);
        }

        let child = pair
            .slave
            .spawn_command(command)
            .map_err(|error| format!("Не удалось запустить {shell}: {error}"))?;
        let mut killer = child.clone_killer();
        let writer = match pair.master.take_writer() {
            Ok(writer) => writer,
            Err(error) => {
                let _ = killer.kill();
                return Err(format!("Не удалось открыть ввод терминала: {error}"));
            }
        };
        let reader = match pair.master.try_clone_reader() {
            Ok(reader) => reader,
            Err(error) => {
                let _ = killer.kill();
                return Err(format!("Не удалось открыть вывод терминала: {error}"));
            }
        };
        let id = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);

        let mut sessions = self.0.lock().map_err(|error| error.to_string())?;
        *sessions = Some(TerminalSession {
            id,
            master: pair.master,
            writer,
            killer,
        });
        drop(sessions);

        let output_app = app.clone();
        std::thread::spawn(move || {
            let mut reader = reader;
            let mut buffer = [0_u8; 8192];
            loop {
                match reader.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(length) => {
                        if output_app
                            .emit(
                                "terminal-output",
                                json!({"sessionId": id, "bytes": &buffer[..length]}),
                            )
                            .is_err()
                        {
                            break;
                        }
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => break,
                }
            }
        });

        std::thread::spawn(move || {
            let mut child = child;
            let status = child
                .wait()
                .map(|status| status.to_string())
                .unwrap_or_else(|error| error.to_string());
            let _ = app.emit("terminal-exit", json!({"sessionId": id, "status": status}));
        });

        Ok(id)
    }

    pub fn write(&self, id: u64, data: String) -> Result<(), String> {
        let mut sessions = self.0.lock().map_err(|error| error.to_string())?;
        let session = active_session(&mut sessions, id)?;
        session
            .writer
            .write_all(data.as_bytes())
            .and_then(|_| session.writer.flush())
            .map_err(|error| format!("Не удалось отправить ввод в терминал: {error}"))
    }

    pub fn resize(&self, id: u64, columns: u16, rows: u16) -> Result<(), String> {
        let mut sessions = self.0.lock().map_err(|error| error.to_string())?;
        let session = active_session(&mut sessions, id)?;
        session
            .master
            .resize(PtySize {
                rows: rows.clamp(5, 500),
                cols: columns.clamp(20, 500),
                pixel_width: 0,
                pixel_height: 0,
            })
            .map_err(|error| format!("Не удалось изменить размер терминала: {error}"))
    }

    pub fn stop(&self, id: u64) -> Result<(), String> {
        let mut sessions = self.0.lock().map_err(|error| error.to_string())?;
        if sessions.as_ref().is_some_and(|session| session.id == id) {
            *sessions = None;
        }
        Ok(())
    }
}

fn active_session(
    sessions: &mut Option<TerminalSession>,
    id: u64,
) -> Result<&mut TerminalSession, String> {
    sessions
        .as_mut()
        .filter(|session| session.id == id)
        .ok_or_else(|| "Терминал уже завершён. Откройте новую вкладку терминала.".into())
}

fn default_shell() -> String {
    #[cfg(windows)]
    {
        std::env::var("COMSPEC").unwrap_or_else(|_| "powershell.exe".into())
    }
    #[cfg(not(windows))]
    {
        std::env::var("SHELL")
            .ok()
            .filter(|shell| Path::new(shell).is_file())
            .unwrap_or_else(|| "/bin/sh".into())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn runs_a_local_shell_command_through_the_pty() {
        let pair = native_pty_system()
            .openpty(PtySize {
                rows: 24,
                cols: 80,
                pixel_width: 0,
                pixel_height: 0,
            })
            .expect("PTY should open");
        let mut command = CommandBuilder::new(default_shell());
        command.arg("-c");
        command.arg("printf 'terminal-ready\\n'");
        let mut child = pair
            .slave
            .spawn_command(command)
            .expect("local shell should start");
        drop(pair.slave);

        let mut reader = pair
            .master
            .try_clone_reader()
            .expect("PTY reader should open");
        let mut output = Vec::new();
        let mut buffer = [0_u8; 256];
        while let Ok(length) = reader.read(&mut buffer) {
            if length == 0 {
                break;
            }
            output.extend_from_slice(&buffer[..length]);
        }

        assert!(child.wait().expect("shell should exit").success());
        assert!(String::from_utf8_lossy(&output).contains("terminal-ready"));
    }
}
