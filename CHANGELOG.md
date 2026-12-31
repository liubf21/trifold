# Changelog

All notable changes to Trifold are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses semantic-style pre-1.0 versioning (`0.x.y`).

## [Unreleased]

### Added
- Follow (pin) any Point from Overview or the Point drawer (`Point.pinned` / `PATCH /api/points/:pointId`) to keep an unclosed line visible in Overview past the recent-completions window until unpinned, archived, or superseded by downstream progress; pinned Points also show a pin marker on graph cards and in list view.
- Overview's recent-completions window is now configurable (`1h`, `2h` default, `6h`, `24h`, `3d`, `7d`) directly in Overview and in **Settings → Interface**, backed by `GET /api/inbox?recentHours=` and persisted locally in the browser.
- Branch from an earlier Codex or Claude Code Point when its completed turn and the installed CLI support it. The new session excludes later turns, but the workspace is not rolled back.
- Fold all trees on the graph or fold one branch by hovering over a Point or focusing it with the keyboard. Click **+N** to expand the branch or the card to open details. Fold a Task with its arrow to keep progress and alerts in one row. **Settings → Appearance → Default graph folding** sets the browser default; choices saved for a Goal take precedence. Opening a hidden Point or previewing a plan reveals the affected paths.
- In **Settings**, choose which MCP servers and connectors workers load for each harness. Claude Code, Codex and DSH offer **All** (the default), **Custom** and **None**. AGY and Cursor use their own configurations. Changes apply only to new sessions. Existing sessions keep their original selection.

### Changed
- Native imports now create a chain of Points, one per user query. Choose **Single snapshot** or send `granularity: "single"` to keep one Point per session. Session totals are recorded once, on the last Run.
- Overview's Recently done list now covers the last 2 hours instead of the last hour.

### Fixed
- `trifold <command> --help` (or `-h`) now prints that command's usage instead of failing with `Unknown option '--help'`.
- When a worker exits, its run timer stops immediately. If a tool keeps output pipes open, Trifold waits up to five seconds for remaining output, or half a second during stop or shutdown. A cut-off reply needs a completion signal before it can finish the Point.
- Workers no longer inherit `TRIFOLD_DATA_DIR`, `TRIFOLD_PORT` or `TRIFOLD_HOST`. A server started inside a worker refuses to open `~/.trifold`, so it can no longer mark the parent server's live Runs as failed.
- The context plan and timeline say that Trifold tries to inherit a session. They no longer claim that the KV cache was reused; check the Run metrics for that.
- A reply that contains a raw U+2028 or U+2029 line separator is no longer lost.
- Codex sessions can still be resumed or forked, and their usage is still counted correctly, after Codex compresses the session file.
- A run that ends on a tool call or only reports progress now asks whether to use its last text or continue, instead of finishing the Point. The previous conclusion stays until you decide. The planner rejects a draft that ends this way. The timeline also shows failed AGY tools and their errors.
- When a worker adds a prerequisite to its own Point, auto-advance now runs the prerequisite and then reruns the Point with the new input. Previously the Goal could stall.
- Opening a plan's details right as a new plan arrives keeps them open and moves the keyboard focus into them. On a slow machine they could close again or leave the focus on the button.
- When a worker uses both `commit` and `ask-human` in one run, the second call is still refused, but the error now says that nothing was saved, why, and what to do next. Before, it wrongly said the run no longer matched.
- Stopped and timed-out Claude Code, Codex and AGY runs keep partial token counts, including reported zeros. Counters that cannot be attributed to the current run stay unknown.

## [0.13.0] - 2026-12-22

### Added
- Paste images into a Point's prompt, an edit or a decision's answer. No harness refuses them, but the model you use must be able to read images. An image shows in the text as a short label such as `[Image 1]` with a thumbnail that opens larger, and the worker gets it when the Point runs. PNG, JPEG, GIF and WebP up to 10 MiB are kept in the data directory, never in your repository.
- Replies, results and decision reviews show local images as thumbnails and open the files they name. Trifold serves only regular files up to 25 MiB inside a local Goal's workspace. Paths on a remote host can be copied.
- Move a Task to another Goal from its edit form, with `trifold move <taskId> --goal <id>` or `POST /api/tasks/:taskId/move`. Its Points, their dependencies on each other and their Run history go with it. Dependencies on other Tasks are removed, finished Points outside that built on it go stale, and the next run of a moved Point starts a fresh session.
- Model and effort are separate choices for every harness, in Settings, on a Point, in the create dialog, in plan previews and in the CLI. Each model offers only its own effort levels, and Cursor and DSH can be set too. Settings keep an effort per harness (`defaultEfforts`), with one control that sets all of them.
- Each Run records the effort it used next to its model (`Run.effort`). Finished Points show what their last Run used, not the current settings. Older Runs say it was not recorded.
- AI plans can suggest a higher effort for hard new Points, with a reason. The effort of each new Point can be changed in the preview.
- Support `fork_upstream` for AGY via a two-step flow: a short-lived `agy acp` process executes ACP `session/fork` against the local conversation store to obtain an isolated conversation ID, then Trifold runs the turn with `agy --conversation <forkedId> -p=...` (failing closed if the installed AGY binary does not advertise ACP `session/fork`), and update `scripts/bench-kv-cache.mjs` to include the AGY fork arm.
- Persist structured `Run.freshReason` (and `PointContextPlan.freshReason`) on `fresh` launches, derive `UsageSummary.compactionFallbacks` and `UsageSummary.freshReasons` from persisted `Run.freshReason` (while staying fail-closed for `compaction_unverifiable` and legacy `null` records), append a fallback system event when inheritance downgrades to `fresh`, and display fresh-session cause breakdowns in the usage ledger and Point drawer.
- The address keeps the Goal, view, open Point, its tab and timeline filter, so refreshing, Back and Forward, and shared links return to the same place. A link to a missing Goal or Point opens the default view with a notice.
- While a decision's question is scrolled out of view in its details, the action bar shows Back to question, which scrolls to it and puts the cursor in the answer box.
- `PATCH /api/points/:pointId` takes an optional `baseUpdatedAt`, the `updatedAt` of the Point an edit was made on, and answers `409` with the stored Point, writing nothing, if the Point changed since. Without it the last write wins, as before.
- Preview a graph change without writing it: `trifold apply --preview` or `POST /api/goals/:goalId/preview-patch`. It lists the finished Points that would become stale or ask for a decision again. Pass the returned ID when applying and Trifold refuses if the change would no longer have the same effect.
- A graph patch can remove things: `remove_edge` and `delete_point` join the four existing operations, for `trifold apply`, `apply-patch` and AI plans. A plan never deletes a human-locked, running or launching Point, and a plan that removes anything is never applied without review. The preview lists the Points that would lose an input, which are not marked stale, and how many run records would be deleted with their Points.
- The web UI draws a plan preview on the graph before it is applied: new, changed and removed Points and dependencies are marked, and so are the Points that would go stale, need a decision again or lose an input. A side panel lists each change with what it was before, what a locked Point keeps, and how many dependencies and run records a deletion takes. A moved Point is drawn in its new Task and says which Task it was in; a new, edited or archived Task is marked on its lane, the panel shows a Task's title and description before and after, and the Points of an archived Task are named. A bar under the graph holds the counts, Cancel and Apply, and warns when auto-advance could start new Points.
- A graph patch can move a Point to another Task of the same Goal with `move_point`, including a Task created earlier in the same patch, so a plan can split a Task. Edges stay, nothing becomes stale, and a running Point is not moved.
- A graph patch can also edit a Task's title or description (`update_task`) and archive a Task (`archive_task`), with the rules of the manual edit. A new description outdates the Task's finished Points, and the preview lists them. A plan that archives a Task is never applied without review.
- Adjust a plan preview without asking the model again: take out or restore any change, and rewrite the title and brief of a new or changed Point. Taking out a new Point or Task also takes out the changes that use it, and the panel says why. Each adjustment is checked again at no model cost and gets a new preview ID. A Point whose brief you rewrote is not locked when applied.
- Say more to a plan preview: with a preview on screen, a new sentence revises that plan instead of starting over, keeping what it does not reject (`previous` on `POST /api/goals/:goalId/plan`). Each follow-up is one more planner call. Cancel gives back the words the plan started from.
- Stop an AI plan while it is being generated: the planner process is killed and no preview is left. A preview shows how long the plan took and the tokens and cost the harness reported; counts it did not report are left out, not shown as zero.
- A plan preview opens with its list of changes closed, so the graph has the whole width, and the view moves to the Points the plan touches. The list is narrower, has a width of its own that can be dragged, and the bar says how many Points a plan deletes and how many Tasks it archives.
- A graph patch can delete a Task with `delete_task`: the Task goes with every Point in it, their edges and Run history, under the rules of `delete_point`. One human-locked, running or launching Point refuses the patch, a plan that deletes a Task is never applied without a preview, and a preview is refused once the Task's Points change. The planner deletes when asked to delete and archives when asked to archive. The graph, the bar and the list of changes name what is deleted and say it cannot be restored.
- A Goal has a run limit: how many of its Points run at once while it auto-advances, 1 to 16, 3 by default and for existing Goals. Set it in Goal settings, with `trifold edit <goalId> --max-concurrency N` or `maxConcurrency` on `POST` and `PATCH /api/goals`. New Goals take the value in Settings (`trifold settings --max-concurrency N`).
- Single-request context window telemetry (`Run.usage.contextTokens` and, when explicitly reported, `contextWindow`): captured from Codex rollouts (`last_token_usage` / `model_context_window`), Claude Code main-thread turns and `modelUsage`, DSH final step usage, and AGY native transcripts, and shown in per-Run telemetry without being summed into cumulative ledgers.

### Changed
- A harness with no effort set in Trifold now uses the level its CLI is set to, or the model's own default. Before, every run used `high`. A level you saved, or set with `TRIFOLD_DEFAULT_EFFORT`, still applies.
- The dialog to create or continue a Point is a window you can drag and minimize while you use the graph, the details and the other views. What you typed stays until you create the Point, switch Goals or discard it. Below 780 px it is docked at the bottom.
- Each Task's lane is as wide as its own cards instead of the widest Task, and columns are closer together.
- Settings show the whole path of each harness, with the home folder written as `~`.
- Trifold reads the model each CLI is set to, shows it by name instead of "CLI default", and passes it explicitly at launch.
- Cursor runs use a private copy of its configuration, so a run no longer changes the default model you chose in Cursor.
- A saved decision is kept as a record of its own (`decisions` on the Point) and no longer added to the brief and the result. The Point's details list them under Your decisions, newest first, with long questions and answers cut to a few lines until opened. Workers read the latest answer to each question once, in full, after the brief, and later Points read it with the Point's result. Briefs and results that already hold earlier decisions are left as they are.
- The Point panel is quieter. Details and Session are text tabs with a line under the current one, and Replies, Key steps and All events are a row of text. Section headings are smaller, with a thin line between sections.
- The Replies view of a session is grouped by turn: each instruction or answer is followed by the replies it led to. A turn opens and closes from its heading, which gives its number, duration and time, and a status only while it runs, waits for you or did not finish. Turns start closed and a closed turn loads nothing; the one that is running opens by itself, and a search with all turns closed opens the latest. The latest turn is shown from its start when you or a search open it. When a new turn starts, the one before it closes. A message has one line with who spoke, its number, its time and raw JSON, and what you said sits in a grey block.
- The current result shows the Point's version beside its heading while the Point is done; a result left from an earlier version shows none, in the details and in the session. The result's source and time moved to the right of its heading.
- A result no longer lists its highlights under its text, in the details, in a decision's inputs to review or in the session. Highlights are still recorded and passed to downstream agents.
- A decision waiting for you is a white card with a thin border and a small orange dot, in the details, the goal inbox and the overview. Beside the session it is one line that leads to the details, where it is answered. The note about a decision you just saved has a grey background instead of a dashed border.
- Errors in a graph patch name the operation and the field, instead of only `Invalid graph patch`.
- Run ready follows auto-advance. With auto-advance off it starts every ready Point, like running them one by one; before, it stopped at three. With auto-advance on it fills the Goal's run limit and the rest start as runs finish. `run-ready` without `--max`, and `POST /api/goals/:goalId/run-ready` without `maxConcurrency`, follow the same rule; an explicit value must be 1 to 16. The response adds `maxConcurrency`, `runningCount` and `queuedCount`.

### Fixed
- A worker that keeps running after `ask-human` is stopped after 30 seconds, so your answer goes through. Before, answering could fail with `409` until you pressed Stop. The session is kept and resumes from there.
- `PATCH /api/points/:pointId` refuses malformed fields with `400` and writes nothing. Before, some returned `500` or were saved. Deleting an edge updates only its own Goal, and static files are checked against symlinks that lead out of the folder.
- `trifold serve --watch` sees a backend file changed while the first server is starting. An automatic resume no longer starts slightly before its wait is over.
- Harness checks that are still running are ended when the server exits, instead of being left behind.
- A card reached by keyboard is no longer hidden behind the panel it opens.
- A ready wave no longer starts Points that were not selected when it began, if the graph changes while it checks the harnesses.
- Text typed into a Point's brief, result or title is kept whatever order a save, its answer and an update from elsewhere arrive in. The details took up the saved text a moment after showing it and dropped an edit made in between; an open editor was closed, with its text lost, when the saved text changed; a result typed in while it saved was dropped. A save that is refused leaves the draft and its pasted images to save again, and a title that could not be saved comes back in its editor. A title saves once at a time: it cannot be edited again while it saves, so an older save can no longer land on top of a newer title, and an edit dropped with Esc is not written back later. An image replaced elsewhere under the same name does not change under a brief being edited: the thumbnails are the draft's own images, the ones a save writes, and the draft keeps its Save even when the words come to match. A save answered late can no longer write over a newer one, also after the details were closed and opened again, from another tab or after a reload: each save names the saved Point it was made on, and the server refuses it with a notice if the Point changed since. An edit begun before the same text was saved elsewhere, in another tab or by a worker, stays an edit of the older text: the details show the newer text under the draft and ask whether to drop the draft or write it over the newer text, and nothing is written over unasked. After a title could not be saved, leaving its box or closing the notice no longer saves it again; Enter does.
- Run ready no longer says no Point is ready when every slot is taken. The button is disabled and shows how many are running against the limit, and after a click the notice says how many started and how many are queued.
- Suppress duplicate terminal assistant messages in streaming sessions while retaining the final answer across trailing tools and interleaved steps, and preserve complete planner responses.
- After you answer a decision, its details show the saved decision once. Before, it appeared in both the result and its highlights.
- Answering a decision keeps your answer in view while the run resumes, including the moment its first reply is saved. Before, the session jumped to the end and showed the waiting hint again. After a reconnect the session also reloads replies it missed.
- A change made right after you switch Goals, or go to the overview and back, is no longer missed. The page keeps one live connection instead of opening a new one each time, and reads everything once more when that connection opens: on page load and after the server restarts. Before, the graph and an open Point could stay out of date until something else changed.
- Answering a decision shows the resumed run at once. Before, the Point looked undecided until the graph reloaded, and opening its session in that moment loaded the run that had asked as if it were the current one.
- Long inputs to review in a decision open as a short preview that you can expand, so the question stays close. The files they name stay visible.
- Stopping a plan while it is generated no longer starts it again. The Stop button became the submit button under the same click, so the form was sent a second time and a preview still arrived.
- A plan that archives a Task and deletes Points of it no longer says those Points can be restored. The graph and the list say which go with the Task and which are deleted.
- Antigravity (AGY) `inputTokens` now includes cache reads and writes so KV Cache hit rates and uncached input counts are comparable with other harnesses, resumed/appended AGY runs subtract pre-launch cumulative session totals once when transcripts exist, and AGY CLI `transcript.jsonl` files under `~/.gemini/antigravity-cli/brain` are discovered alongside `~/.gemini/antigravity/brain`. Existing stored AGY runs are intentionally left untouched; the normalized accounting applies to new runs and imports.
- With every change of a plan taken out, the list of changes stays open so one can be restored. Before, it closed and the plan could only be cancelled.
- The plan's own summary is shown in full, next to what was asked, and is marked as written earlier once a change is taken out or rewritten. The planner is told to say first what it left out and where it did something other than asked.
- The browser asks before a reload drops a plan that is being generated or is not applied yet.
- A selected Point draws the dependencies that lead away from it in the downstream colour, as hovering does. Before, both directions had one colour, so two Points on one chain highlighted the same lines the same way.
- A click on the empty canvas clears the selection and closes the Point's panel. Before, it did nothing while the panel was open, so the highlighted lineage could only be cleared with the panel's Close button or Esc.
- Links in a collapsed reply preview open in a new tab without expanding the row. Before, the preview showed them as plain text.
- A human decision shows the Points it reviews, with their result, files and links, in the goal Inbox and the global inbox as well as in its details. Before, the inbox showed only the question.
- A plan preview in the web UI now says how many finished Points it would outdate, and why a plan cannot be applied. Before, the first was always empty and the second only appeared after clicking Apply.
- Applying a plan no longer overwrites a title, harness or model that changed after the preview. The preview is checked again at no model cost. A refused plan keeps your instruction.

## [0.12.0] - 2026-12-19

### Added
- Support [supervised graceful reload](./docs/agent-playbook.md#33-safe-rebuild--restart-after-code-edits) via `trifold serve --supervised` and `trifold reload [--yes] [--wait [--timeout <seconds>]]` (plus `POST /api/server/reload` and POSIX `SIGHUP`), draining active work before swapping to a replacement process without disabling `autoAdvance`, and exposing `reloadable`, `reloading`, `generation`, and `lastReloadError` on `GET /api/health`.
- Group the single-session native import tab by folder (matching batch import): normalize trailing slashes, pin and expand the active Goal's folder by default with a `Current folder` / `当前目录` badge, collapse other folders with an expand/collapse-all toggle, and preserve explicit per-folder expand state across filter changes.
- Global inbox now shows recently completed (last hour, showing the 3 newest per Goal by default with an expand toggle for the rest) unarchived frontier Points under each Goal—hiding completed upstreams once a downstream progresses—ordered after active items, with completion-only Goals listed below active ones.
- Active workers can run `create-task` (CLI and MCP) to add empty Tasks within their own Goal, verified against the active Run and recorded as `graph_op` events without consuming `maxAutoSpawns` quota.
- Active workers can run `archive-task` and `restore-task` (CLI and MCP) within their own Goal, verified against the active Run and recorded as `graph_op` events.
- Support [unattended automatic resume](./docs/agent-playbook.md#unattended-recovery) for DSH (`--session-id`) after temporary failures, the run time limit, graceful shutdowns and crashes, preserving DSH structured error codes (`dsh: RATE_LIMIT:`, `dsh: SERVER:`, `dsh: TRANSPORT:`, `dsh: TIMEOUT:`, `dsh: STREAM_CLOSED:`) and guarding against permanent errors (`QUOTA`, `AUTH`, `CONTEXT_WINDOW_EXCEEDED`, `INVALID_REQUEST`). **Upgrade note:** on the first server start after upgrading, any existing failed or interrupted DSH Point in an active Task of a Goal with `autoAdvance` enabled (whose last Run has a matching session, a temporary error or interruption, and was not stopped by a person) can resume immediately because its backoff has already elapsed; turn off `autoAdvance` or stop those Points first if you do not want old failures resumed. Cursor remains excluded from unattended resume due to pre-checkpoint session loss on `--resume`.

### Changed
- Align Task swimlanes as stacked full-width horizontal lanes on a deterministic right-extending integer grid with shared column alignment, and improve swimlane header color distinction and spacing.
- Adapt sidebar docking and graph framing for laptop viewports: lower the docked sidebar breakpoint to 1280 px, keep compact sidebar peek transient, set the split-view breakpoint to 780 px, and preserve viewport and drawer focus across automatic sidebar collapse.
- Drive stale-context refresh propagation from a structured `Point.staleCodes` enum (with a one-time SQLite backfill) instead of parsing display text in `staleReason`.
- Collapse cross-Task return edges (`to.col <= from.col`) into clickable source/target badges (button for one, selector for multiple) in the top badge row above each card and expand them as smooth dashed overlay arcs on hover or selection (preserving full focus lineage); polish forward edge routing with `LANE_HEADER_HEIGHT`-aligned header and badge clearance, distance-based channel separation clamped inside each Task lane, straight same-row spine anchoring with spread fan-out/fan-in ports, and crossing halos on highlighted edges.
- Restore developer-oriented terminology in the web UI (such as 轨迹, 洁净, 分叉, 续接, 静默, Prompt, 增量/Sync Delta, 派生, 锁定, 未观测, 待拍板, 原生 Session, 预编译, L0, 控制面, 适读, and 意图与要求) while keeping clearer tooltips, aligning English labels (such as `Overview`, `Inbox`, and `Create and run now`), and fixing small copy mismatches.
- Redesign the web workspace. The sidebar holds Goals and Tasks, folds away and can be resized, as can the Point panel. Task boxes fit their cards, and lines between Points are all drawn one way. The graph, list and review board share one toolbar, and planning has its own bar below them.
- The first column of the graph keeps its order when connections to its right change. Point cards show the tool's logo, and its model when you point at the card.
- A lock on a Point means that AI edits to the graph keep its title and prompt. It never stops the Point from running. Turn it on or off beside the prompt.
- Settings show the model each tool uses by default, when it is known, and save the limit for new Goals without a separate button.
- Settings have a list of pages on the left and one explained row per setting: Run, Tools & models, Appearance, and Service & data. Tool readiness and default models share one page, and theme and language are also in Settings.
- Use one name for each thing in the Chinese interface. The glossary changes no API value or CLI output.
- Create and edit Goals in one dialog. The limit on Points that workers may add now sits with the Goal it belongs to.
- Ask for confirmation in the app's own dialog instead of the browser's. Show the connection status and data folder in Settings, and warn in the sidebar only while reconnecting.
- Show each tool's logo beside its name. The logos ship with the package.
- The sidebar, first Goal form and browser tab share a new folded T logo that adapts to light and dark backgrounds.

### Fixed
- Allow submitting **Save & run** while the asking worker is still exiting: the server waits up to 45 seconds for the active run to finish before resuming with the decision (returning 409 on timeout and keeping the drawer **Stop** button enabled during the wait).
- Serialize settings updates and fail closed when `GET /api/health` is unavailable, leaving Run-tab defaults unselected and disabled with an alert instead of displaying fallback values.
- Align stale-run and save-only labels with their actual scope (`Run ready (incl. stale)` / `运行就绪点（含过期点）`, `Save & finish step` / `只保存并结束本步`) and note when auto-advance is enabled.
- The decision reply box in pending confirmations now grows automatically as you type (up to a scrollable cap) and no longer shrinks when a long question fills the card pinned above a session log.
- The language selectors in the sidebar and in Settings always show the same choice.
- Each Goal keeps its own plan preview. Applying a preview clears its draft even if you switch Goals and back.
- The planning bar says that Enter generates a preview and Shift+Enter adds a line. Applying a preview no longer clears words typed after that preview was generated.
- A Point waiting for your decision now shows what its direct inputs concluded, with their highlights and files, above the question. The question scrolls with the details instead of staying fixed over them.
- Improve web workspace rendering performance after the redesign: scope sidebar/drawer resize CSS variables to their panel element instead of `:root`, cancel and skip overlapping glide animations during continuous resize, apply canvas pan/zoom transforms directly to the DOM with cached card previews and stable SVG edge ordering, isolate hover layout inside Point cards, keep planning bar drafts and live output stream updates out of root `App` state, and avoid copying `pointsById` per expanded sidebar Point row.
- Composite canvas pan, dot-grid background, and live-run dot pulse on GPU layers and toggle `data-panning` directly on the DOM to avoid React re-renders while panning.
- Keep the Create Point modal footer buttons in a consistent order (`Cancel`, `Create without running`, `Create & run` / `取消`、`仅创建`、`创建并运行`) across both new-point and continue entry points, while keeping the default submit button and `⌘/Ctrl+Enter` behavior unchanged.
- Point cards name only the model when you point at them, since the logo already says which tool it is, and a long model name no longer pushes the logo outside the card.
- Jumping from the global inbox to a Point now re-fits the graph viewport onto that Point instead of restoring a stale cached viewport, and accounts for the open right-hand Point drawer so the jumped node is never hidden behind it.
- Keep pinned Goals in fixed pin order (earliest pinned first) instead of reordering them on later edits or `autoAdvance` toggles, preserving existing pinned order on upgrade.
- Hide archived Tasks and their Points from the Move Point destination selector and upstream/downstream link pickers (in both the Point drawer and Create Point modal).
- With auto-advance on, a normal server restart no longer starts an unfinished DSH (without an opened session) or Cursor run over from scratch. The Point stays `failed` until you run it again, as after a crash, and automatic starts in that Goal wait until then.
- Preserve real `stderr` failure messages on non-zero Cursor runs without a `result` frame, and append `stderr` detail under `Missing completed DSH final` for truncated DSH runs without letting unrelated warnings trigger auto-resume.
- Each session event in the Point panel is one line again: number, kind, what happened and time. A long run can be scanned without scrolling past two or three lines per event.

## [0.11.0] - 2026-12-17

### Removed
- **Breaking:** `trifold run` and `trifold answer` no longer accept `--force`. Remove it from scripts. The HTTP API no longer uses `force` or returns `WORKSPACE_CONFLICT`. Manual starts no longer prompt for confirmation when another worker is in the same directory or a Git operation is in progress. Use separate files or worktrees for parallel edits.

### Added
- Check `activePlannerCount` and `launchingCount` alongside `activeRunCount` in `GET /api/health` before a [server restart](./docs/agent-playbook.md#restarting-the-host-server-from-a-hosted-point).
- Discover Codex bundled with VS Code or VS Code Server and AGY in its local install directory. On Windows, use native executables, standard npm shims or [compatible batch launchers](./docs/agent-playbook.md#harness-limits).

### Changed
- Open the Goal title menu to view the background, workspace paths and usage together, edit the background or browse SSH sessions.

### Fixed
- Keep SSH target and directory settings out of local workers when the server inherits them.
- Prevent two workers from writing to the same native session, including while a downstream append is starting. If an answer would resume a busy session, the question stays open.
- On Windows, Stop and timeouts now attempt to terminate the worker's process tree, not just its launcher.
- Cancel pending previews and graph refreshes before deleting a Point or Task to avoid transient 404s.
- Compute blocked-Point readiness and topological graph layout in linear time for large graphs.

## [0.10.0] - 2026-12-17

### Changed
- **Breaking change from #32:** `POST /api/points/:id/run` always returns 409 on `needs_human`, even with `refuseNeedsHuman: false` or `force: true`. Use `answer` instead. An answer to a closed or not-yet-due gate returns 409.
- **Auto-advance can start paid work while a human decision is pending.** A human gate now blocks only its downstream Points. To hold an entire wave, link the gate to every entry Point or turn auto-advance off. A failed Point in an active Task still pauses automatic starts across the Goal.
- Decision IDs now include the Task description. If the brief or inputs change during editing, the UI preserves the draft for the same question and requires confirmation against the updated context.
- Choose the default harness for new Points and AI planning in Settings. Trifold starts with Codex and no longer silently substitutes another available harness. Existing bindings are unchanged. Set a default worker-spawn limit for new Goals without changing existing quotas.
- Run [focused checks locally](./CONTRIBUTING.md#make-a-change). CI now targets Ubuntu, macOS and Windows on Node 22.18.0 and 24, including offline package installation and three browser sizes. Windows uses portable test and browser subsets. The [tag workflow](./CONTRIBUTING.md#release) checks the version and runs CI before building a draft GitHub Release. Publishing the release submits the same tarball to npm for separate approval with 2FA.

### Added
- **A server restart can start paid work** for Goals with auto-advance enabled. Codex, AGY and Claude Code can [resume their session](./docs/agent-playbook.md#unattended-recovery) up to twice after a temporary failure, the two-hour time limit or interruption. Archived Tasks and manually stopped Points are excluded.
- [Operate Goals from the CLI](./docs/agent-playbook.md#1-operator-workflow): create and edit graphs, preview runs and deletions, control dispatch, inspect settings and answer the current question by ID. `wait` distinguishes idle from done and exits 124 on timeout. Workers keep the same six MCP tools.
- Archive and restore Tasks in the UI or with `archive-task` and `restore-task`. Archived Tasks leave planning and ready waves without stopping live Runs or losing history. Unfinished inputs still block their consumers. Worker questions and reopened decisions remain visible when due in `status` and `wait` after archival.
- Set a reasoning effort per Point for manual and automatic runs on supported harnesses. A one-run override takes precedence.
- See live work, failures and human decisions across unarchived Goals in the global inbox. Cards, lists and the drawer show the latest activity, elapsed time and a quiet-time indicator after a minute without events.
- Inspect [usage by Goal, Task and Point](./docs/agent-playbook.md#read-the-ledger), including reported costs, token-weighted cache hit rates and actual launch strategies. Missing measurements stay unknown rather than counting as zero.
- Manual local starts and answer-and-rerun now warn about live work in the same directory or Git merge, rebase and index-lock markers. Confirm the conflict before retrying with `--force`.

### Fixed
- Reuse native sessions across a continuous chain of completed appends instead of starting fresh just because earlier Points retain the same session ID. Competing branches and unfinished owners still prevent inheritance.
- Saving a worker decision after inputs changed retains the answer but marks the Point stale, blocking downstream work. An outdated question ID still returns 409. A human-only decision made after upgrade reopens for confirmation if its inputs change. Waves and automatic resumes check the whole upstream chain.
- Reject premature or replayed decisions and prevent a direct run from bypassing a human gate. Planned gates wait for their inputs before requesting a decision.
- Save edited Point instructions before running. A failed save keeps the draft and cancels the launch. Completed Points no longer show a stale Stop button.
- Keep plan previews tied to their original Goal, refresh the Goal list without a page reload, and warn before running with unfinished inputs. The new Goal form requires a working directory.
- Explain Claude Code's macOS-only workspace sandbox on Linux and Windows and detect the native Windows executable.

## [0.9.1] - 2026-12-16

### Added
- Run, resume, append and import local [Cursor Agent](./docs/agent-playbook.md#cursor-agent) sessions with `cursor-agent` (CLI and editor transcripts; native `--resume` binds only when a matching CLI chat store exists for the workspace). Cursor does not support native forks in Trifold.
- Import interactive preset and legacy V0–V3 [DeepSeek Harness (`dsh`)](./docs/agent-playbook.md#deepseek-harness-dsh) transcripts alongside V4 headless sessions (only matching-workspace plain V4 headless sessions bind `nativeSessionId` for `--session-id` resume).
- Use `npm start -- --watch` or `trifold serve --watch` to [reload the backend](./docs/agent-playbook.md#33-safe-rebuild--restart-after-code-edits) after workers and planners finish. Only deferred auto-advance requests are reconsidered, and they can start paid work.
- Remove sessions from an import preview, append a batch to the current Goal, or import several sessions individually without reopening the dialog.
- Start an empty Goal manually or with AI planning. Review affected Points before changing the Goal background.
- Added a [security policy](./SECURITY.md), [code of conduct](./CODE_OF_CONDUCT.md), pull request template and Dependabot configuration.

### Changed
- The npm package now runs on Node.js 22.18+ in the 22.x line as well as Node.js 24+.
- Deleting a Point, Task or Goal now removes unshared Trifold event logs and locks after the database commit. Cleanup is best-effort and leaves native sessions and workspace files untouched.
- The inbox and Point details now highlight **Save decision** for planned approvals and **Save & run** for agent questions. To answer an agent without rerunning it, choose **Save & finish step**. Auto-advance can still start other ready Points.
- The starter Goal now walks through **Add a to-do feature**. The sidebar has a compact language picker, and the [English](./docs/getting-started.md) and [Chinese](./docs/getting-started.zh-CN.md) guides cover first runs and CLI readiness.
- Collapse the desktop sidebar or mobile planner for more space. Cards and lists show clearer summaries, errors and unfinished prerequisites.

### Fixed
- Read all frames of compressed DSH and Codex sessions on older Node.js versions so imports and compaction detection no longer miss later events.
- New and follow-up Points only offer tools and models available under the current permissions. If a selection disappears, Trifold requires a new choice before running. Manual creation still works without a ready tool.
- List runs and individual stale reruns in Review now use automatic session selection. Terminal resume commands use the selected historical Run rather than the current Point binding.
- Editing a planned human gate no longer pauses auto-advance before its inputs are ready or makes the gate go stale when a prerequisite is added.
- Fixed drawer overlap in split views, clipped controls and untranslated default task names in the English UI.
- Verified `~/.cursor/sandbox.json` and `<workspace>/.cursor/sandbox.json` for sandboxed Cursor runs, suppressed auto-advance during Goal/Task/Point deletion cascades, added `bind` timeouts and Node 24.0/24.1 compatibility to `serve --watch`, preserved read-only planning when only workers are sandbox-restricted, blocked concurrent runs from inheriting a still-live upstream session, unified `needs_human` run confirmation across the list and drawer, dropped duplicate-target edges on batch append, and counted open worker questions in the Goal background impact check.

## [0.9.0] - 2026-12-16

### Added
- **Compaction-aware context handoffs:** Detects native context compaction across Claude Code, Codex, and Antigravity (AGY), records compaction events in the session timeline, and automatically falls back from `auto` inheritance to a `fresh` session with L0 summary cards and on-demand `read-session`.
- **DeepSeek Harness (`dsh`) support:** Added `dsh` as a fourth native harness covering CLI detection, headless execution, stream parsing, resume, session import, UI selection, and isolated tests.
- **`npx trifold` packaging & cold-start diagnostics:** Added npm package bundling (`prepack` + `files` allowlist), one-line `npx trifold` startup that opens the local web UI, and `trifold doctor [--json]` environment checks for humans and agents.
- **New-user onboarding & illustrated guides:** Added bilingual illustrated getting-started guides ([EN](./docs/getting-started.md) / [zh-CN](./docs/getting-started.zh-CN.md)) and starter Goal setup that adapts to locally installed harnesses.
- **Remote SSH session browsing & directory picker:** Added read-only remote session discovery/import and a remote directory browser with slow-connection guidance.
- **Model-aware reasoning effort & two-page settings:** Resolved default reasoning effort against model capabilities and reorganized Settings into clearer pages.

### Fixed
- Enforced minimum Claude Code sandbox version (`>= 2.1.314` on macOS) and unbound native sessions on harness switch.
- Stopped active agent subprocess groups gracefully on server shutdown and fixed native server startup on Windows.
- Revalidated SSH launches after pre-flight checks and tightened Codex/AGY workspace write boundaries.

## Earlier Milestones (Pre-0.9)

- **V0.8:** Bounded worker self-evolution (`spawn-point`, `link`, `Goal.maxAutoSpawns` quota) and Claude Code native harness support.
- **V0.7:** Local native session organization and batch import into structured Goals.
- **V0.6:** Goal pinning/archiving, same-Goal and cross-Goal Point moves with history preservation, and Markdown/KaTeX rendering.
- **V0.5:** Optional Goal `autoAdvance` (off by default), compact inherited worker prompts, and portable `skills/trifold/SKILL.md`.
- **V0.4:** Transactional causal consistency (`Point.version` / `upstreamVersions` snapshot validation), human lock sovereignty, progressive L0/L1/L2 cross-session reads, and KV-cache reuse strategies.
