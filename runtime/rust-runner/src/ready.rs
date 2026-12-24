//! Only containers returned by a confirmed end-of-job cleanup can be leased again.
use crate::{
    engine,
    hermes::{Control, docker, remove_container},
    protocol::Command,
};
use anyhow::{Context, Result, anyhow, bail, ensure};
use serde_json::Value;
use std::{
    collections::BTreeMap,
    fs,
    path::Path,
    sync::{Arc, Mutex},
};
use tempfile::TempDir;
use tokio::sync::{mpsc, watch};

type Slot = Arc<tokio::sync::Mutex<Option<Container>>>;

#[derive(Default)]
pub(crate) struct Pool {
    // Each agent serializes checkout and retirement independently. Slow Docker cleanup
    // for one agent must never block controls or admission for another.
    slots: Mutex<BTreeMap<String, Slot>>,
}

pub(crate) struct Container {
    pub name: String,
    pub inputs: TempDir,
    revision: u64,
    spec: Vec<String>,
    mount_identities: Vec<(u64, u64)>,
    id: String,
    requested: bool,
    discard: bool,
    hermes: bool,
}

impl Pool {
    fn slot(&self, agent: &str) -> Slot {
        self.slots
            .lock()
            .unwrap()
            .entry(agent.into())
            .or_default()
            .clone()
    }

    pub async fn for_run(
        &self,
        root: &Path,
        command: &Command,
        controls: &mut mpsc::Receiver<Control>,
        shutdown: &mut watch::Receiver<bool>,
    ) -> Result<Option<Container>> {
        let checkout = self.checkout(root, command);
        tokio::pin!(checkout);
        let mut stopped = *shutdown.borrow();
        let container = loop {
            tokio::select! {
                biased;
                Some(control) = controls.recv(), if !stopped => {
                    if control.command.kind == "stop" {
                        // This command has not started an agent process. Finish any previous
                        // container's retirement before releasing the agent's worker slot.
                        stopped = true;
                        let _ = control.reply.send(Ok(serde_json::json!({"ok":true})));
                    } else {
                        let _ = control.reply.send(Err(anyhow!("The agent is still preparing its container.")));
                    }
                }
                _ = shutdown.wait_for(|stop| *stop), if !stopped => stopped = true,
                result = &mut checkout => break result?,
            }
        };
        if stopped {
            if let Some(container) = container {
                self.finish(
                    crate::required_str(&command.payload["snapshot"], "id")?,
                    container,
                    false,
                )
                .await?;
            }
            bail!("The run was stopped before execution.");
        }
        Ok(container)
    }

    pub async fn checkout(&self, root: &Path, command: &Command) -> Result<Option<Container>> {
        let snapshot = &command.payload["snapshot"];
        let agent = crate::required_str(snapshot, "id")?;
        ensure!(
            command.agent_id.as_deref() == Some(agent),
            "Run profile belongs to a different agent."
        );
        let enabled =
            snapshot["computer"]["keepReady"] == true && command.payload["mode"] != "terminal";
        let slot = self.slot(agent);
        let mut idle = slot.lock().await;
        if let Some(container) = idle.take() {
            if enabled
                && !container.discard
                && snapshot["revision"].as_u64() == Some(container.revision)
            {
                return Ok(Some(container));
            }
            Self::retire(&mut idle, container).await?;
        }
        if !enabled {
            return Ok(None);
        }
        Ok(Some(Container {
            name: format!("open-harness-rust-{}", command.id),
            inputs: engine::config_directory(root)?,
            revision: snapshot["revision"]
                .as_u64()
                .context("Invalid profile revision")?,
            spec: Vec::new(),
            mount_identities: Vec::new(),
            id: String::new(),
            requested: false,
            discard: false,
            hermes: engine::harness(snapshot)? == "hermes",
        }))
    }

    pub async fn finish(&self, agent: &str, container: Container, success: bool) -> Result<()> {
        let slot = self.slot(agent);
        let mut idle = slot.lock().await;
        if success && !container.id.is_empty() {
            match container.park().await {
                Ok(()) => {
                    *idle = Some(container);
                    return Ok(());
                }
                Err(error) => eprintln!("Retiring ready container after cleanup failed: {error}"),
            }
        }
        Self::retire(&mut idle, container).await
    }

    async fn retire(idle: &mut Option<Container>, mut container: Container) -> Result<()> {
        // A Docker timeout is ambiguous. Keep ownership until deletion is confirmed.
        if let Err(error) = container.remove().await {
            container.discard = true;
            *idle = Some(container);
            return Err(error);
        }
        Ok(())
    }

    pub async fn discard_agent(&self, agent: &str) -> Result<()> {
        let slot = self.slot(agent);
        let mut idle = slot.lock().await;
        if let Some(container) = idle.take() {
            Self::retire(&mut idle, container).await?;
        }
        Ok(())
    }

    pub async fn reconcile(&self, wanted: &Value) -> Result<()> {
        let slots = {
            let mut slots = self.slots.lock().unwrap();
            slots.retain(|_, slot| {
                Arc::strong_count(slot) > 1 || slot.try_lock().is_ok_and(|s| s.is_some())
            });
            slots.clone()
        };
        let mut removals = tokio::task::JoinSet::new();
        for (agent, slot) in slots {
            let Ok(mut idle) = slot.try_lock_owned() else {
                continue;
            };
            if idle.as_ref().is_some_and(|c| {
                c.discard || wanted.get(&agent).and_then(Value::as_u64) != Some(c.revision)
            }) {
                let container = idle.take().unwrap();
                removals.spawn(async move { Self::retire(&mut idle, container).await });
            }
        }
        let mut result = Ok(());
        while let Some(outcome) = removals.join_next().await {
            if let Err(error) = outcome? {
                result = Err(error);
            }
        }
        result
    }
}

pub(crate) async fn folder_mounts(
    root: &Path,
    snapshot: &Value,
    ready: Option<&mut Container>,
) -> Result<Vec<String>> {
    let resolved = engine::resolve_folders(root, snapshot).await?;
    if let Some(container) = ready {
        // A path can now name a replacement directory even with an unchanged profile.
        if container.mount_identities != resolved.identities {
            container.spec.clear();
        }
        container.mount_identities = resolved.identities;
    }
    Ok(resolved.flags)
}

impl Container {
    pub fn id(&self) -> &str {
        &self.id
    }

    pub async fn remove(&self) -> Result<()> {
        if !self.id.is_empty() {
            return remove_container(&self.id).await;
        }
        if self.requested {
            // docker run may have reached the daemon before its client timed out.
            // Match our unique creation label, even if another container occupies the name.
            let filter = format!("label=dev.openharness.ready={}", self.name);
            let ids = docker(
                &["ps", "--all", "--quiet", "--no-trunc", "--filter", &filter],
                30,
            )
            .await?;
            for id in ids.split_whitespace() {
                ensure!(valid_id(id), "Invalid Docker container ID.");
                remove_container(id).await?;
            }
        }
        Ok(())
    }

    pub async fn start(&mut self, mut flags: Vec<String>, image: &str) -> Result<()> {
        let image = engine::image_id(image)?;
        flags.extend([
            "--label".into(),
            format!("dev.openharness.ready={}", self.name),
        ]);
        flags.extend(
            [
                "--read-only",
                "--tmpfs",
                "/tmp:rw,nosuid,nodev,mode=1777",
                "--entrypoint",
                "/bin/sleep",
                image,
                "infinity",
            ]
            .map(str::to_owned),
        );
        if !self.id.is_empty() {
            let identity = docker(
                &[
                    "inspect",
                    "--format",
                    "{{.Id}} {{.State.Running}}",
                    &self.id,
                ],
                10,
            )
            .await;
            if self.spec == flags
                && identity.is_ok_and(|info| info.trim() == format!("{} true", self.id))
            {
                return Ok(());
            }
            self.remove().await?;
            self.id.clear();
        }
        // Image-declared volumes would survive the namespace and tmpfs reset.
        let volumes = docker(
            &[
                "image",
                "inspect",
                "--format",
                "{{if .Config.Volumes}}declared{{else}}none{{end}}",
                image,
            ],
            10,
        )
        .await?;
        ensure!(
            volumes.trim() == "none",
            "Keep ready requires a harness image without declared Docker volumes."
        );
        let mut args = vec!["run", "--detach", "--init", "--log-driver", "none"];
        args.extend(flags.iter().map(String::as_str));
        self.requested = true;
        let id = docker(&args, 90)
            .await
            .context("Start the agent's ready container")?;
        let id = id.trim();
        ensure!(
            valid_id(id),
            "Docker did not confirm the ready container identity."
        );
        self.id = id.into();
        self.spec = flags;
        Ok(())
    }

    async fn park(&self) -> Result<()> {
        // Stopping PID 1 reaps the entire PID namespace and unmounts per-job tmpfs.
        // Start the same immutable container only after clearing its mounted job inputs.
        docker(&["stop", "--time", "0", &self.id], 30).await?;
        for item in fs::read_dir(self.inputs.path())? {
            let item = item?;
            if self.hermes {
                // Docker binds these individual files. Keep their inode across runs.
                fs::OpenOptions::new()
                    .write(true)
                    .truncate(true)
                    .open(item.path())?;
            } else if item.file_type()?.is_dir() {
                fs::remove_dir_all(item.path())?;
            } else {
                fs::remove_file(item.path())?;
            }
        }
        docker(&["start", &self.id], 30).await?;
        Ok(())
    }
}

fn valid_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|c| c.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn stop_is_acknowledged_while_a_prior_container_is_being_retired() -> Result<()> {
        let pool = Pool::default();
        let slot = pool.slot("atlas");
        let retiring = slot.lock().await;
        let command: Command = serde_json::from_value(json!({
            "id":uuid::Uuid::new_v4(), "kind":"run", "agentId":"atlas", "payload":{"snapshot":{"id":"atlas"}}
        }))?;
        let stop: Command =
            serde_json::from_value(json!({"id":uuid::Uuid::new_v4(),"kind":"stop","payload":{}}))?;
        let (_shutdown, mut shutdown) = watch::channel(false);
        let (control, mut controls) = mpsc::channel(1);
        let (reply, ack) = tokio::sync::oneshot::channel();
        let root = tempfile::tempdir()?;
        let acquisition = pool.for_run(root.path(), &command, &mut controls, &mut shutdown);
        let cancel = async {
            control
                .send(Control {
                    command: stop,
                    reply,
                })
                .await
                .unwrap();
            assert_eq!(ack.await??["ok"], true);
            drop(retiring);
            Ok::<(), anyhow::Error>(())
        };
        let (result, cancelled) = tokio::time::timeout(std::time::Duration::from_secs(3), async {
            tokio::join!(acquisition, cancel)
        })
        .await?;
        cancelled?;
        assert!(result.is_err_and(|error| error.to_string().contains("stopped before execution")));
        Ok(())
    }
}
