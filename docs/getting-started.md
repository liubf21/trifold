**English** | [简体中文](getting-started.zh-CN.md) · [Back to README](../README.md)

# Plan a new feature for a to-do list

Follow the [quick start](../README.md#quick-start), leave the terminal open and visit [Trifold](http://127.0.0.1:4319). **You don't need an AI tool for the first step.** If you already have goals, Trifold leaves them alone. You can [start your own goal](#start-your-own-goal) instead.

## 1. Make a choice without AI

If you have no goals at startup, Trifold creates **Starter · Add a to-do feature**. Each card is one step. Your choice feeds two independent steps: designing the user flow and writing test cases. The final ticket needs both results.

![The feature choice on the left feeds the user flow and test cases in the middle. Both lead to the development ticket on the right.](assets/getting-started-en.png)

Click **Make a choice**. Pick **Complete multiple tasks** or enter your own feature, then click **Save decision**. Skip **Save & run**.

<img src="assets/getting-started-choice-en.png" width="300" alt="The mobile decision panel with the first feature selected. You can save even with no local AI tools.">

Close the panel. Your choice appears on the first card. **Run ready (2)** means two steps have the information they need. You can stop here to avoid model calls. On a small screen, drag the blank canvas or switch to **List** to see all cards.

## 2. Write the development ticket with AI

Check the top of the sidebar (open the top-left menu on mobile). **One configured tool is enough.** The screenshot uses sample tool data. If none are detected, select **Setup tips** or see [troubleshooting](#troubleshooting).

**Runs can use paid credits.** Switching the interface language does not translate saved work. The example asks agents to reply in the language of your chosen feature without accessing files or running commands. Expand **View or edit original instructions** to inspect the stored brief. These instructions don't enforce read-only permissions. Check that you trust the working directory before running.

1. Click **Run ready (2)** to design the user flow and write test cases in parallel. To try just one, open its card and click **Run**.
2. Once both finish, click **Run ready (1)** to combine both results into a ticket. Leave **Auto-advance** off for now. Enabling it can start paid work immediately.
3. Open **Write the development ticket**. Look under **Details → Results & artifacts** for the draft. Open **Session** to inspect the work. If you see **Review**, answer the question first.

## Start your own goal

1. Choose **New goal** in the sidebar. Enter “Write a weekly update” and pick a trusted folder. An empty folder is fine. Put this week's actual work in **Goal background**, then click **Create**.
2. In the top box, try: **Group the notes in the goal background into progress and risks, then use both to write a 100-word weekly update. Don't invent numbers.**
3. Click **Preview changes**. This calls AI and may use credits, but doesn't run the proposed steps. Check the order and tools, then choose **Apply changes** or **Cancel**. To plan by hand, use **New point**, enter the instructions and select **Create point**.
4. Open the first card, check its instructions and tool, then click **Run**. Steps that need its output wait for it to finish. If you later edit a completed step's instructions, affected results show **Stale**. Unrelated work can stand.

## Troubleshooting

From the checkout, run `node bin/trifold.mjs doctor` to [check local prerequisites](agent-playbook.md#cold-start-and-handoff). It doesn't start a model run or verify your account balance.

- **No tools detected:** Install and configure one of `codex`, `agy`, `claude` or `dsh` on the machine running Trifold. Check it in your terminal, then go to **Settings → Local tools → Recheck**. Restart Trifold from a new terminal if you changed PATH or other environment variables.
- **Tool detected but a card is offline:** When created, the example uses the first executable found in the order above, with Codex as a placeholder if none are found. Open each affected card and switch the tool at the top. The selector beside the planning input doesn't change existing cards.
- **Tool detected but a run fails:** Check the card's error and your login. [Claude Code](agent-playbook.md#12-context-compilation--kv-cache-reuse-get-apipointsidcontext) requires macOS and version 2.1.314 or later in the default workspace-write mode. [DSH](agent-playbook.md#deepseek-harness-dsh) requires `@deepseek-ai/dsh` 0.2.2-rc.1 or later (0.3.0-rc.2 recommended) and uses its headless profile. The default route needs `DEEPSEEK_API_KEY` in the server environment. Never put keys in a card.
