**English** | [简体中文](getting-started.zh-CN.md) · [Back to README](../README.md)

# Plan a new feature for a to-do list

Follow the [quick start](../README.md#quick-start), leave the terminal open and visit [Trifold](http://127.0.0.1:4319). **You don't need an AI tool for the first step.** If you already have goals, Trifold leaves them alone. You can [start your own goal](#start-your-own-goal) instead.

## 1. Make a choice without AI

If you have no goals at startup, Trifold creates **Starter · Add a to-do feature**. Each card is one step. Your choice feeds two independent steps: designing the user flow and writing test cases. The final ticket needs both results.

![The feature choice on the left feeds the user flow and test cases in the middle. Both lead to the development ticket on the right.](assets/getting-started-en.png)

Click **Make a choice**. Pick **Complete multiple tasks** or enter your own feature, then click **Save decision**. Skip **Save & run**.

<img src="assets/getting-started-choice-en.png" width="300" alt="The mobile decision panel with the first feature selected. You can save even with no local AI tools.">

Close the panel. Your choice appears on the first card. **Run ready (2)** means two steps have the information they need, not that an AI tool is installed. You can stop here to avoid model calls.

On a small screen, switch to **List** and use **Plan** to hide the planning input without losing your draft. Tap the goal title to see the full name, folder and reported usage.

From 780 pixels wide, Point details open beside the current view. On narrower screens, details fill the workspace. When both panes fit, the graph tries to show the selected Point and one direct input together at your current zoom.

At 1200–1439 pixels, opening details temporarily hides the sidebar. You can reopen it to browse. Selecting another Point hides it again, and closing details restores your previous sidebar choice. If you hide the sidebar while browsing, it stays hidden until you expand it outside details or reload the page.

## 2. Write the development ticket with AI

Check **Harness** at the bottom of the sidebar (open the top-left menu on mobile). **One configured tool is enough.** The screenshot uses sample tool data. If none are detected, select **Setup tips** or see [troubleshooting](#troubleshooting).

**Runs can use paid credits.** Switching the interface language does not translate saved work. The example asks agents to reply in the language of your chosen feature without accessing files or running commands. Expand **View or edit original prompt** to inspect the stored brief. These instructions don't enforce read-only permissions. Check that you trust the working directory before running.

1. Click **Run ready (2)** to design the user flow and write test cases in parallel. To try just one, open its card and click **Run**.
2. Once both finish, click **Run ready (1)** to combine both results into a ticket. Leave **Auto-advance** off for now. Enabling it can start paid work immediately.
3. Open **Write the development ticket**. Look under **Details → Current result** for the draft. Open **Session** to inspect the work. If you see **Review**, answer the question first.

## Start your own goal

1. Choose **New goal** in the sidebar. Enter “Write a weekly update” and pick a trusted folder. An empty folder is fine. Put this week's actual work in **Goal background**, then click **Create**.
2. In the planning bar at the bottom, try: **Group the notes in the goal background into progress and risks, then use both to write a 100-word weekly update. Don't invent numbers.**
3. Click **Preview changes**. This calls AI and may use credits, but doesn't run the proposed steps. Review the proposed graph. Use **Show changes** to inspect or remove individual changes before choosing **Apply changes** or **Cancel**. To plan by hand, use **New point**, enter the instructions and select **Create without running**.
4. Open the first card, check its instructions and tool, then click **Run**. Steps that need its output wait for it to finish. If you later edit a completed step's instructions, affected results show **Stale**. Unrelated work can stand.

Use **Goal settings** at the top right to review or edit the instructions shared across steps. Before saving a change, check how many completed steps will become **Stale** and need to run again.

### Before you run

- **New point** and **Add next point** list only tools ready under the current permissions. If your tool or model disappears, choose again. With no ready tools you can still save a step. It defaults to Codex and won't run immediately.
- **Check the primary button before pressing ⌘/Ctrl+Enter.** When adding a next point with a valid tool and finished inputs, the shortcut selects **Create & run**. Choose **Create without running** to save it instead.
- **Run** in List and **Rerun** on a stale card in **Inbox** use automatic session selection. If the button says **Rerun anyway**, finish the listed inputs first. Running anyway can spend credits on another stale result.
- The inbox and step details highlight the same action. For a planned approval, **Save decision** completes the step without running AI on it. When an agent asks a question mid-run, **Save & run** is primary. It continues the step with your answer and may use credits. Choose **Save & finish step** to record the answer without continuing.
- **Auto-advance** starts existing ready steps, never creates new ones. Saving without running ends a branch that has no downstream steps. Other branches may still start.

## Bring in past sessions

Open **Import sessions → Batch import** in the sidebar. Select up to 50 local sessions and choose **By folder (no AI)**. **Group with AI** sends session excerpts to the selected tool and may use credits.

In the preview, use **×** to remove a session without losing other edits or calling AI again. Check the remaining links and follow-ups: removing a required session also removes the dependent suggestion. **New goal** is the default. **Append to current goal** adds tasks without changing the goal’s background or folder. Check the destination and any pending follow-ups before confirming, especially if **Auto-advance** is on. Duplicate sessions in that goal are skipped, but new tasks and follow-ups can still be created. Don't repeat a successful import.

To import into a specific task, use **Current goal**. Your search stays open until you choose **Done**. [SSH sessions](agent-playbook.md#ssh-session-browsing-and-snapshots) are separate: importing saves one local snapshot, not a resumable session.

**Deleting a point** removes its Trifold run history and cleans up its local logs. It does not delete the tool's original session or undo workspace changes. After the last linked point is deleted, the session may reappear in the import list. It is not imported automatically.

## Troubleshooting

Run `npx trifold doctor` to [check local prerequisites](agent-playbook.md#cold-start-and-handoff). From a source checkout, use `node bin/trifold.mjs doctor` instead. Neither command starts a model run or verifies your account balance.

- **No tools detected:** Install and configure one of `claude`, `codex`, `agy`, `dsh` or `cursor-agent` on the machine running Trifold. Check it in your terminal, then go to **Settings → Harness and model → Recheck**. Restart Trifold from a new terminal if you changed PATH or other environment variables.
- **Tool blocked:** Check the reason in **Settings → Harness and model**. Prefer fixing the setup over switching to **Full access**: this removes sandbox and approval protections for workers across all goals.
- **Tool ready but a card is offline:** The example picks the first executable it finds in [detection order](../shared/types.ts), before checking permissions or versions. If it finds none, it uses Codex as a placeholder. Open each affected card and switch the tool under **Run settings**. The planning selector doesn't change existing cards.
- **Tool detected but a run fails:** Check the card's error and your login. [Claude Code](agent-playbook.md#12-context-compilation--kv-cache-reuse-get-apipointsidcontext) requires macOS and version 2.1.314 or later in the default workspace-write mode. [DSH](agent-playbook.md#deepseek-harness-dsh) requires `@deepseek-ai/dsh` 0.2.2-rc.1 or later (0.3.0-rc.2 recommended) and uses its headless profile. The default route needs `DEEPSEEK_API_KEY` in the server environment. Never put keys in a card.
- **[Cursor Agent](agent-playbook.md#cursor-agent):** Run `cursor-agent login`, check `cursor-agent status` and review the workspace trust prompt in Cursor CLI. If your Cursor executable has another name, set `TRIFOLD_CURSOR_BIN` to its path before starting Trifold. The editor alone is not enough.
