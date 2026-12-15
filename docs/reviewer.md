# Pi reviewer

`/review` runs an independent adversarial review in the background. It accepts free-form requests covering diffs, commits, branches, PRs, files, designs and ideas. It runs independently of the generic `subagent` tool.

## Asking the parent to run the reviewer

“Run my reviewer on this diff” authorizes one `code_review` tool call. “Review this diff” asks the parent to review it directly. This distinction is a prompt rule, not a confirmation dialog.

The tool runs the same reviewer as `/review`, but the parent waits for the report. Expand the tool call to see the report, live inspection activity, tokens and cost. It inherits the parent model and thinking level unless you ask for an override. The child gets the scope, not a copy of the parent conversation.

The tool and slash commands share the active review slot, cancellation and `/review-comment` picker. Code Mode cannot invoke the tool, and generic child sessions do not register the reviewer's tools or commands.

## Commands

```text
/review
/review current diff, focusing on tenant isolation
/review commit abc123 for rollback regressions
/review PR https://github.com/example/project/pull/123
/review branch feature/scheduling against main
/review --context the caching proposal we discussed
/review --model openai-codex/gpt-6.1-sol --thinking xhigh current diff
/review status
/review hide
/review cancel
/review help
```

With no request, `/review` inspects staged, unstaged and untracked changes. Only one review can run at a time.

The default model is the current session's model at invocation time, with `high` reasoning. Overrides apply only to that review, not the main session. An unavailable or unauthenticated model fails rather than silently falling back. Models that do not support the requested reasoning level use their supported level; the panel and report show the effective level.

Options must precede the request:

| Option | Meaning |
| --- | --- |
| `--model provider/model-id` | Override the reviewer model. |
| `--thinking level` | Override reasoning: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `--context` | Attach recent user and assistant text for proposals or references to the conversation. |
| `--` | End option parsing. Also use it to review a request literally named `status`, `hide`, `cancel` or `help`. |

`--model=value` and `--thinking=value` also work. Tab completion covers options, available model IDs, reasoning levels, controls and common review targets. Once the free-form request starts, its text is left alone.

`--context` copies at most 24,000 characters of recent text from the current session branch, captured when invoked. It excludes tool results, thinking and images. Older material may be omitted. Without it, the reviewer receives the request and repository context, not the main agent's conversation or conclusions. For a long proposal, point it to a file instead.

## Background UI

The live panel shows the target, model, reasoning, recent inspection tools, current activity, elapsed time, turns, token usage and cost. `hide` hides the panel without cancelling; `status` restores it.

The finished report is a collapsible conversation entry. Press `Ctrl+O` to expand it. If the main agent is still responding, the panel shows that the saved report is waiting. The extension appends it when the main agent settles. It never steers an ongoing response, requests another model turn or automatically applies fixes.

Changing session branches, switching sessions or reloading cancels running work and discards undelivered results, so a report cannot land on the wrong branch. Saved artifacts remain available. `/review status` shows the latest in-memory status until navigation or reload; persisted report entries remain in the session.

TUI and RPC commands return immediately. Print and JSON modes wait for the report. RPC exposes progress through `/review status`, not a terminal widget.

## Post findings to a PR

Run `/review-comment [--test] [PR URL]` after reading the latest report on the current session branch. Press Enter to toggle a finding. Choose **Continue** and confirm the findings and destination. If the review request included a GitHub PR URL, the command uses it; otherwise, pass the URL or paste it when asked.

Confirmation asks the main agent to follow the `leaving-pr-comments` skill for wording, disclosure, Markdown preview and verification. The agent checks the current PR diff, skips stale, duplicate or unanchorable findings and posts only selected inline comments with `gh`. If the skill is missing, the agent should stop before posting. The extension never posts automatically.

Add `--test` to ask for a drop-in regression test for each confirmed bug. The test goes in a collapsed block with the existing spec location, a focused command and the assertion expected to fail. The agent can run it on the exact PR head in a disposable checkout when practical. An unrun test is labeled **Not run**, not confirmed red. The background reviewer remains source-only.

## Review behavior and limits

The reviewer challenges assumptions and tries to disprove each finding. It reports severity, confidence (`VERIFIED`, `HUNCH` or `QUESTION`), who can trigger the issue, likely exposure and the consequences of shipping. The separate disposition tells the implementer what to do:

- **BLOCK**: a verified failure worth holding the change for. Make the smallest correction that addresses it.
- **DEFER**: ship without the fix. The reviewer says when to revisit it.
- **ACCEPT**: leave the code alone. The reviewer explains why the risk costs less than the fix.

For example, a rare retry that loses a saved record can block. A retry that briefly shows an old label and corrects itself on refresh may be worth accepting. A finding does not authorize edits. For a re-review, include the previous blockers, accepted decisions and the fix diff in the request so the reviewer can check the fix without starting a new audit.

Each finding includes a location, evidence and counterevidence checked. Design locations can cite sections or quoted claims.

Unavailable or partial scopes are marked incomplete, not clean. A model that stops without submitting a report also produces an incomplete review. Reviews have a 20-minute deadline, and individual bash inspection commands have a 30-second limit.

The isolated SDK session loads only inspection tools and its report-submission tool. It does not load extensions, skills, prompt templates or MCP servers. Trusted repository context files are available; untrusted project context is not loaded. Model configuration and credentials must be available to the isolated runtime; parent-only runtime providers may be unavailable.

Inspection is source-only. The prompt forbids writes, delegation, tests, typechecks, linters and builds. Bash still has normal operating-system permissions, so this is not a read-only sandbox. The no-nesting rule excludes the reviewer tool from child sessions; it is not an operating-system restriction on launching processes.

The reviewer reads a live workspace. Best-effort checks compare checkout HEAD, staged/unstaged diffs and untracked files before and after inspection. Large untracked files are checked by metadata only, and non-Git directories or inspection failures are disclosed. These checks can miss changes made and reverted between checks. A workspace-change warning means the report must not be treated as approval of the final working tree.

Artifacts are saved privately under `~/.pi/agent/reviewer/runs/review-*`:

- `request.json`, including conversation excerpts only when requested.
- `report.md` and `result.json`.
- `session.json`, the reviewer inspection transcript.

This state directory is ignored by this dotfiles repository, including when `~/.pi/agent` is a Stow symlink. Artifacts may contain sensitive source or conversation material; do not publish them blindly.

## Implementation and checks

The extension is `home/.pi/agent/extensions/reviewer/`. Pi discovers its `index.ts` automatically. Use `/reload` after installing it.

```bash
cd home/.pi/agent
npm run typecheck
npm test
```
