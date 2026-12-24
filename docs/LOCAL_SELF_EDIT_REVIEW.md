# Can a first-time user improve their own copy of Open Harness?

**November 16, 2026.** An experienced user can give a named agent access to a local source folder. A first-time user still needs developer help to get from “I downloaded Open Harness” to “I can see my change, keep it, or undo it.” The highest-value product change is a guided **Improve my Open Harness** task that opens an editable copy of the installed version, shows the result, and lets the owner decide when it goes live.

The public repository was already open source at the time of review. GitHub `main` was at `07d1b1d`. The selected working folder was at `3415d71`, 129 commits behind, with uncommitted work. Findings below apply to public main unless marked **local checkout**. [Reviewed public source][main]

## Where first-time users get stuck

| Priority | What the user experiences | What to change |
| --- | --- | --- |
| High | **“I downloaded the source and clicked Start.”** GitHub listed no published release. Running the Mac double-click wrapper from a clean source copy exited 64 because it expected `image-lock.json`. The documented source flag works differently from double-click. The Windows launcher has the same source/release distinction. [Launcher][launcher] · [Source launch instructions][source-launch] | Make the launcher recognize a complete source checkout and offer **Build and open**. Keep digest checks for release packages. Put the working source launch route first in the README until a downloadable release exists. |
| High | **“Which folder should I give my agent?”** The planned browser archive contains launchers and pinned images. The application source is distributed separately. For Docker Compose, the user edits two matching mounts in YAML, restarts the stack with an override, then grants one agent access under **Computer → Selected folders → Advanced resources and shared folders**. [Package contents][package] · [Folder setup][folders] | From the launcher, offer to prepare a clean editable copy matching the installed revision. Show the folder name, agent name and requested access together. Generate the two mounts and remember the choice for later launches. |
| High | **“My agent says it changed the app. Where is the change?”** Hermes starts a new local session in `/workspace/shared`. A granted project appears separately under `/workspace/mounts/folder-N`. The guided starters cover daily planning, briefs and research. The developer example asks for a GitHub repository, issue and test command. Neither selects a local project for the user. [Session startup][session] · [Mount mapping][mount] · [Starters][starters] · [Developer example][workflow] | Add **Improve my Open Harness** beside the goal box. Carry the selected project into the task, show where the files will land, and open the changed files and a preview from the result. Keep GitHub publication a separate choice. |
| High | **“What if the change breaks the app I’m using?”** In a temporary source checkout, a mock task was waiting for approval. Adding one comment to the watched coordinator file restarted it and the same task became `interrupted`. On the packaged path, restarting still launches the pinned image. Workspace backups cover managed data and exclude separately granted host source. [Development watcher][watch] · [Packaged execution][package] · [Backup scope][backup] | Let the agent edit and test a separate copy while the original keeps running. Show the changed files, actual test output and a working preview. Make **Apply locally** a deliberate switch and **Undo this change** restore the previous working version while retaining user files and workspace history. |
| Medium | **“I use the keyboard. How do I start?”** On a fresh visit, focus stayed on the page body. The first five desktop Tab presses moved through the logo, New agent, search, Assistant and Tasks behind the welcome dialog. All five also missed the dialog in mobile Chromium emulation. [Welcome dialog][welcome] | Move focus into the dialog when it opens, keep Tab and Shift+Tab within it, and return focus to the triggering control when dismissed. Put the local setup choice early in the tab order. |
| Medium | **“The dashboard says it can’t connect.”** The offline banner tells everyone to run `npm run dev` or `npm run harness:doctor`. A browser-package user has neither the source scripts nor a requirement to install Node. The banner also assures the user that running tasks are unaffected even when the browser cannot establish their state. [Offline banner][offline] · [Launcher recovery][recovery] | Offer **Reopen launcher**, **Check status** and **Try again** for that installation. Report the last known task state until the coordinator reconnects. |

## What already works

Public main tests a candidate model connection before replacing a working setup. Its final setup step asks an agent to write a file and independently checks the contents. The folder picker respects read-only exports. Closing and reopening the browser can restore a pending approval, and the result-review screen can retain the operator’s evidence. These give the proposed editing flow natural places to verify access, resume a conversation and show a result. The setup file check establishes that the agent can work in its managed workspace. A selected source folder needs its own check. [Model setup][model] · [File verification][proof] · [Folder grants][grant] · [Result review][result]

**Local checkout.** On this Mac, the older `npm run dev` reported that Docker was missing even though Docker Desktop was installed with its CLI outside the shell path. Its model wizard saves the proposed key and model before testing, and an HTTP success from the provider’s model-list endpoint can mark setup ready. It also hides Computer settings for a Hermes agent when advanced features are off. Public main already contains Docker path discovery, staged model checks, file verification and a Computer tab in the simplified interface. Start new work from the public revision in a separate checkout, keeping the local changes available for reconciliation. [Local startup](../runtime/start-docker.mjs) · [Local model wizard](../components/onboarding.tsx) · [Local folder editor](../components/agent-settings.tsx) · [Public Docker discovery][discovery]

## A route available to a technical helper today

1. Get the current public source and install Docker with Linux containers and Compose. The project budgets about 20 GB for the runtime and data. Onboarding offers ChatGPT sign-in, a provider key or a compatible model server. Hosted model calls use that provider’s allowance or billing. Use one copy to run the app and a separate source-only copy for the agent’s edits. Keep the active workspace data and credentials outside the copy shared with the agent. [Installation requirements][requirements]
2. In the launch copy, duplicate `compose.host-folders.example.yaml` as `my-folders.yaml`. Set both source paths to the editable copy. To allow edits, set both `read_only` entries to `false`. With the stack stopped, run `bash launchers/start.sh --build --override my-folders.yaml` on macOS or Linux, or `.\launchers\start.ps1 -Build -Override my-folders.yaml` in Windows PowerShell. Use the same build and override options on later launcher commands. [Source launcher][source-launch] · [Folder setup][folders]
3. Open the paired browser window, connect a model, and finish the file check. In the chosen agent’s Computer settings, grant the exported folder read/write access and save. For an agent that will run project tests, review its separate **Terminal & processes** permission. [Computer and tool settings][tools]
4. With a single folder granted, a first request could be *“In the project at `/workspace/mounts/folder-1`, change the Assistant heading ‘What would you like done?’ to ‘How can I help?’ Update the relevant browser check. Show me the changed files and the actual test result. Keep the change local.”* The edited copy is the deliverable at this point. A helper still needs to review it, rebuild from the chosen source and activate it to change the running installation. [Current heading][heading] · [Build behavior][source-launch]

## The release test I would use

Give a first-time user the same download a public visitor receives. Ask, *“Use your own agent to change the Assistant heading, try it, then put it back.”* Seed an unrelated edit in the source copy and an existing conversation in the workspace. Let the user work without developer coaching. Record the first place they ask for help, any terminal commands they need, and which version they believe is running.

Pass when the user can launch, connect a model, select their copy and ask in plain language. They must be able to see the changed heading in a preview, read the test result, apply it, reopen the app and undo just that change. Verify the unrelated edit and conversation survive. Repeat with a source ZIP without Git history, a read-only folder, and a failing test. In those cases the user needs a clear recovery action and a working original app. Run the keyboard-only path and repeat on each platform advertised on the download page.

## Verification and coverage

The production build succeeded on an isolated copy of `07d1b1d` using Node 22.23.5. Sixteen focused Chromium checks passed across desktop and mobile layouts, covering pairing guidance, model retry, agent creation, reconnect, exported folders, setup recovery and outcome review. A separate fresh-browser walkthrough recorded the focus defect. The launcher, folder and starter suites had 26 passes and two PowerShell skips because PowerShell was unavailable here. Eleven focused folder-validation and CLI tests passed on the older working copy.

Claude Code reviewed local editing and recovery. Cursor CLI reviewed onboarding and model setup. Antigravity CLI reviewed launch findings from scoped source excerpts after its headless shell declined direct reads. Codex and its subagents checked the findings against source and reproduced the launcher and watcher behavior. GitHub reported successful Verify and real-container jobs on the reviewed revision. Local browser checks used mock inference. A first-time person completing a real model-driven edit, preview, activation and undo on their own machine remains unverified. [GitHub Verify][ci] · [Real container run][runtime-ci]

[main]: https://github.com/sflow-hub/OPEN-HARNESS/tree/07d1b1dc7e48d736a293ad3ada9768858d32b46f
[launcher]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/launchers/start.sh#L92-L103
[source-launch]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/docs/LOCAL_BROWSER.md#L212-L234
[requirements]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/docs/LOCAL_BROWSER.md#L23-L37
[package]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/docs/LOCAL_BROWSER.md#L39-L61
[folders]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/docs/LOCAL_BROWSER.md#L154-L195
[session]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/runtime/service.ts#L745
[mount]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/runtime/hermes.ts#L477-L480
[starters]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/lib/assistant-starters.ts#L7-L21
[workflow]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/lib/reference-workflows.ts#L9
[watch]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/runtime/dev.mjs#L4-L12
[backup]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/runtime/backups.ts#L23
[welcome]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/components/onboarding.tsx#L109-L118
[offline]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/app/page.tsx#L2578-L2590
[recovery]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/docs/LOCAL_BROWSER.md#L236-L253
[model]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/components/onboarding.tsx#L89-L105
[proof]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/runtime/setup.ts#L36-L50
[grant]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/runtime/host-folders.ts#L21-L29
[result]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/tests/browser/run-review.spec.ts
[discovery]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/runtime/docker-path.mjs
[tools]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/README.md#L141-L149
[heading]: https://github.com/sflow-hub/OPEN-HARNESS/blob/07d1b1d/components/assistant-workspace.tsx#L55
[ci]: https://github.com/sflow-hub/OPEN-HARNESS/actions/runs/43498625877
[runtime-ci]: https://github.com/sflow-hub/OPEN-HARNESS/actions/runs/43498625944
