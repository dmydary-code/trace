<h1 align="center"><img src="dist/logo.svg" width="28" height="32" alt="Fir tree"> Trace</h1>

Trace is a local Git diff viewer for **Codex and Claude Code**. Ask about a line, send the comment to the agent that opened the review, and read its reply under the code. When the agent edits the file, you can inspect the fix and keep reviewing in the same browser tab.

![A reviewer sends a line comment, reads the agent's reply and refreshes the diff to inspect the fix](docs/assets/continuous-review.gif)

## Install and start a review

Install Trace with Homebrew in an environment with Git and your coding agent.

```sh
brew tap dmydary-code/trace https://github.com/dmydary-code/trace.git
brew trust --formula dmydary-code/trace/trace-review
brew install trace-review
```

Run `trace-review install codex` for Codex, `trace-review install claude` for Claude Code, or `trace-review install all` for both. Restart your agent and enable the Trace session hooks (in Codex, open `/hooks`). In Codex, ask **“Use Trace to review my changes.”** In Claude Code, run `/trace:review`.

You can also open Trace from a terminal in the Git repository. The viewer shows the checkout path, branch and comparison base.

```sh
trace-review                                # Working tree against HEAD
trace-review --staged                       # Staged changes only
trace-review --base origin/main --merge-base # Changes since the branch point
```

## Send feedback as you review

1. Click **+** beside a diff line and choose **Add to review** to save a draft. Use **Send now** on one comment to send it immediately, or **Send to agent** in the header to send the drafts together with an optional message.
2. Keep adding comments while the agent works. Its replies appear automatically in the original threads. Use **Reply** for a follow-up. The comment arrows and the dots beside filenames take you back to earlier discussions.
3. After a file changes on disk, click **Refresh diff** to read the new revision. **Back to comment threads** opens the saved diff where you left feedback. Use **Resolve** on a thread once you have checked the fix.
4. Choose **Approve** in the header when you have finished reviewing. Trace records approval for the displayed revision and closes the local viewer. You can reopen the saved diff and its replies later with `trace-review open`.

## Read a diff in context

In **Files**, use the arrows above, between or below hunks to expand unchanged lines. You can read the surrounding function and collapse it again. Existing comments keep their line anchors.

![Expanding the rate table above a changed line and collapsing it again in Files](docs/assets/diff-context.gif)

- **Find Usages** opens when you click an identifier in the diff. Select a match to jump to its line. The search uses the identifier's spelling on the selected side of the diff.
- **Viewed** collapses a file in Files and hides it in Graph. **Reset Viewed** brings viewed files back.
- **Commits** opens a timeline for inspecting individual commits. Each commit has its own **Viewed** mark and **Approve commit** action. Choose **Overall** to review the combined changes against the range baseline.
- **Appearance** controls the light or dark color scheme and the optional New Year lights. Syntax highlighting works offline in both themes.

## Follow code and tests in Graph

**Graph** is available for diffs that include JavaScript, TypeScript, Kotlin or Python source. Select a changed file to reveal its connected files and tests, then select a neighbor to inspect its diff or read its unchanged source in the right-hand pane.

![Selecting a changed file in Graph, revealing a connected file and opening its source](docs/assets/graph-review.gif)

Edge labels show imports, calls and, for supported languages, type references. A **+** or **−** marks a dependency added or removed by the change. Drag nodes, zoom or resize the preview as you explore. **Reset graph** returns to the changed files and keeps your review progress. [Graph controls and language support](docs/graph.md)

## Update

```sh
brew update
brew trust --formula dmydary-code/trace/trace-review
brew upgrade dmydary-code/trace/trace-review
trace-review install all
```

Use the same plugin installation target you chose above, then restart your agent. [CLI options, session hooks and installation details](docs/cli.md)

## License

[MIT](LICENSE) © 2026 dmydary-code. Bundled [fonts](dist/fonts/OFL.txt) and [icons](docs/assets/icons/LICENSE) retain their own licenses.
