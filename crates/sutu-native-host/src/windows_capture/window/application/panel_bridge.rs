//! Independent panel process transport; never block the canvas owner on pipes
//! or on process startup. The manager owns exactly its spawned child.
use std::{
    io::{BufReader, BufWriter},
    os::windows::process::CommandExt,
    path::PathBuf,
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, SyncSender, TrySendError},
        Arc,
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};
use sutu_native_protocol::{
    read_frame, write_frame, HostState, PanelReply, PanelRequest, PanelUpdate,
};

#[derive(Clone)]
pub(super) struct PanelLaunch {
    pub path: PathBuf,
    pub dev_mode: bool,
    pub probe: bool,
    pub layer_probe: bool,
}
#[derive(Default)]
struct Shared {
    stop: AtomicBool,
    failed: AtomicBool,
    child_ended: AtomicBool,
    success: AtomicBool,
    done: AtomicBool,
}
impl Shared {
    fn fail(&self) {
        self.failed.store(true, Ordering::Release);
    }
}
pub(super) struct PanelBridge {
    tx: Option<SyncSender<PanelUpdate>>,
    rx: Receiver<PanelRequest>,
    shared: Arc<Shared>,
    handle: JoinHandle<()>,
    last: Option<(HostState, bool)>,
}
impl PanelBridge {
    pub fn start(
        launch: PanelLaunch,
        wake: impl Fn() -> bool + Send + Sync + 'static,
    ) -> std::io::Result<Self> {
        let (tx, updates) = mpsc::sync_channel(16);
        let (requests, rx) = mpsc::sync_channel(8);
        let shared = Arc::new(Shared::default());
        let background = shared.clone();
        let wake = Arc::new(wake);
        let handle = thread::Builder::new()
            .name("sutu-panel-manager".into())
            .spawn(move || {
                let mut command = Command::new(launch.path);
                command
                    .arg(if launch.layer_probe {
                        "--stream-layer-probe"
                    } else if launch.probe {
                        "--stream-probe"
                    } else {
                        "--live"
                    })
                    .creation_flags(0x08000000)
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::inherit());
                #[cfg(all(feature = "gpu-psd-copy", feature = "gpu-brush-assets"))]
                if !launch.probe && !launch.layer_probe {
                    command.arg("--static-tip-controls");
                }
                if launch.dev_mode && !launch.probe {
                    command.arg("--dev-mode");
                }
                let mut child = match command.spawn() {
                    Ok(child) => child,
                    Err(error) => {
                        eprintln!("panel could not launch: {error}");
                        background.fail();
                        background.done.store(true, Ordering::Release);
                        let _ = wake();
                        return;
                    }
                };
                let input = child.stdout.take().expect("piped panel stdout");
                let output = child.stdin.take().expect("piped panel stdin");
                let reader_shared = background.clone();
                let reader_wake = wake.clone();
                let reader = thread::spawn(move || {
                    let mut input = BufReader::new(input);
                    loop {
                        match read_frame::<PanelRequest>(&mut input) {
                            Ok(Some(request)) => {
                                if requests.try_send(request).is_err() || !reader_wake() {
                                    reader_shared.fail();
                                    break;
                                }
                            }
                            Ok(None) => break,
                            Err(error) => {
                                eprintln!("panel request transport: {error}");
                                reader_shared.fail();
                                let _ = reader_wake();
                                break;
                            }
                        }
                    }
                });
                let writer_shared = background.clone();
                let writer_wake = wake.clone();
                let writer = thread::spawn(move || {
                    let mut output = BufWriter::new(output);
                    while !writer_shared.child_ended.load(Ordering::Acquire) {
                        match updates.recv_timeout(Duration::from_millis(20)) {
                            Ok(update) => {
                                if let Err(error) = write_frame(&mut output, &update) {
                                    if !writer_shared.stop.load(Ordering::Acquire)
                                        && !writer_shared.child_ended.load(Ordering::Acquire)
                                    {
                                        eprintln!("panel state transport: {error}");
                                        writer_shared.fail();
                                    }
                                    break;
                                }
                                // Coalesced state that could not enter the bounded
                                // queue may now be published by the owner.
                                if !writer_wake() {
                                    writer_shared.fail();
                                    break;
                                }
                            }
                            Err(mpsc::RecvTimeoutError::Timeout) => {}
                            Err(mpsc::RecvTimeoutError::Disconnected) => break,
                        }
                    }
                });
                let mut closing = None;
                let result = loop {
                    match child.try_wait() {
                        Ok(Some(status)) => break status.success(),
                        Ok(None) => {}
                        Err(error) => {
                            eprintln!("panel process status: {error}");
                            let _ = child.kill();
                            let _ = child.wait();
                            break false;
                        }
                    }
                    if background.stop.load(Ordering::Acquire) {
                        closing.get_or_insert_with(Instant::now);
                    }
                    if background.failed.load(Ordering::Acquire)
                        || closing.is_some_and(|start| start.elapsed() > Duration::from_secs(3))
                    {
                        let _ = child.kill();
                        let _ = child.wait();
                        break false;
                    }
                    thread::sleep(Duration::from_millis(10));
                };
                background.child_ended.store(true, Ordering::Release);
                let reader_ok = reader.join().is_ok();
                let writer_ok = writer.join().is_ok();
                background.success.store(
                    result && reader_ok && writer_ok && !background.failed.load(Ordering::Acquire),
                    Ordering::Release,
                );
                background.done.store(true, Ordering::Release);
                let _ = wake();
            })?;
        Ok(Self {
            tx: Some(tx),
            rx,
            shared,
            handle,
            last: None,
        })
    }
    pub fn publish(&mut self, state: HostState, accepting_commands: bool) {
        if self.last.as_ref() == Some(&(state.clone(), accepting_commands)) {
            return;
        }
        if let Some(tx) = self.tx.as_ref() {
            match tx.try_send(PanelUpdate::State {
                state: state.clone(),
                accepting_commands,
            }) {
                Ok(()) => self.last = Some((state, accepting_commands)),
                Err(TrySendError::Full(_)) => {} // next writer wake retries latest state
                Err(TrySendError::Disconnected(_)) => self.begin_shutdown(),
            }
        }
    }
    pub fn poll(&self) -> Option<PanelRequest> {
        self.rx.try_recv().ok()
    }
    pub fn reply(&mut self, id: u64, reply: PanelReply) {
        if self.tx.as_ref().is_none_or(|tx| {
            tx.try_send(PanelUpdate::Reply {
                request_id: id,
                reply,
            })
            .is_err()
        }) {
            // Losing a command reply would make retry ambiguous. Retire the
            // panel instead; the document remains authoritative and intact.
            self.shared.fail();
            self.begin_shutdown();
        }
    }
    pub fn begin_shutdown(&mut self) {
        self.tx.take();
        self.shared.stop.store(true, Ordering::Release);
    }
    pub fn is_finished(&self) -> bool {
        self.handle.is_finished()
    }
    pub fn is_disconnected(&self) -> bool {
        self.shared.done.load(Ordering::Acquire)
    }
    pub fn succeeded(&self) -> bool {
        self.is_disconnected() && self.shared.success.load(Ordering::Acquire)
    }
}
impl Drop for PanelBridge {
    fn drop(&mut self) {
        self.begin_shutdown();
    }
}
