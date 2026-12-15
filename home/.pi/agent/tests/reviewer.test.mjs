import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { visibleWidth } from "@earendil-works/pi-tui";
import { createAgentSession, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import reviewer from "../extensions/reviewer/index.ts";
import { completeOptions, defaultScope, parseOptions } from "../extensions/reviewer/options.ts";
import { conversationExcerpt } from "../extensions/reviewer/context.ts";
import { renderSubmission, validateSubmission } from "../extensions/reviewer/protocol.ts";
import { runReview } from "../extensions/reviewer/runner.ts";
import { createProgress, renderProgress, resultComponent, inspectionActivity, singleLine } from "../extensions/reviewer/ui.ts";
import { workspaceStamp } from "../extensions/reviewer/workspace.ts";

const submission = (fields = {}) => ({ reviewedScope: "The requested proposal, section 2", coverage: "complete", findings: [], limitations: [], verdict: "I found no defensible issues.", ...fields });
const finding = { title: "Missing tenant constraint", severity: "P1", confidence: "VERIFIED", location: "example.ts:2", evidence: "Only the ID is constrained", falsification: "No caller or database tenant guard", failureMode: "A user supplies another tenant's ID", exposure: "Any authenticated caller can supply an ID; frequency unknown", disposition: "BLOCK", rationale: "Constrain by tenant ID to prevent cross-tenant access" };
const toolCall = (name, input, index = 0) => ({ index, id: `call-${index}`, type: "function", function: { name, arguments: JSON.stringify(input) } });
const answer = (fields = {}) => ({ tool_calls: [toolCall("reviewer_submit", submission(fields))] });
const theme = { fg: (_color, text) => text, bold: (text) => text };
const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
async function waitFor(check) {
  for (let i = 0; i < 300; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 10)); }
  assert.fail("Timed out waiting for reviewer state");
}

test("leading options preserve free-form requests and default to current model/high", () => {
  assert.deepEqual(parseOptions(""), { scope: defaultScope, thinking: "high", context: false });
  assert.deepEqual(parseOptions('--model provider/model --thinking=xhigh --context PR 12 -- with "quotes"'), { model: "provider/model", thinking: "xhigh", context: true, scope: 'PR 12 -- with "quotes"' });
  assert.equal(parseOptions("status").control, "status");
  assert.equal(parseOptions("-- status").scope, "status");
  assert.equal(parseOptions("commit abc --thinking low").scope, "commit abc --thinking low");
  for (const args of ["--wat", "--model", "--model --thinking high", "--model short-id", "--thinking=", "--thinking higher", "--context=yes", "--thinking low --thinking high"]) assert.throws(() => parseOptions(args), args);
});

test("autocomplete covers options, models, reasoning, controls and targets without dropping prefixes", () => {
  const models = ["provider/alpha", "provider/beta", "other/model"];
  const values = (prefix) => completeOptions(prefix, models)?.map((item) => item.value);
  assert.ok(values("").includes("status"));
  assert.ok(values("--m").includes("--model "));
  assert.deepEqual(values("--model provider/a"), ["--model provider/alpha "]);
  assert.deepEqual(values("--context --thinking h"), ["--context --thinking high "]);
  assert.deepEqual(values("--thinking=med"), ["--thinking=medium "]);
  assert.deepEqual(values("--thinking high --model=other/"), ["--thinking high --model=other/model "]);
  assert.ok(values("--model provider/alpha --th").includes("--model provider/alpha --thinking "));
  assert.ok(!values("--context ").some((value) => value.endsWith("--context ")));
  assert.ok(!values("--thinking high ").some((value) => value.endsWith("--thinking ")));
  assert.deepEqual(values("--context comm"), ["--context commit "]);
  assert.equal(completeOptions("-- --thinking", models), null);
  assert.equal(completeOptions("Review the idea --m", models), null);
});

test("conversation context is bounded, opt-in material without tools, thinking, images or other branches", () => {
  const ctx = { sessionManager: { getBranch: () => [
    { type: "message", message: { role: "toolResult", content: [{ type: "text", text: "SECRET_TOOL" }] } },
    { type: "message", message: { role: "user", content: [{ type: "text", text: "Proposal: use queues" }, { type: "image", data: "SECRET_IMAGE" }] } },
    { type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "SECRET_THINKING" }, { type: "text", text: "Workers retry twice" }] } },
  ] } };
  const excerpt = conversationExcerpt(ctx);
  assert.match(excerpt, /Proposal: use queues/);
  assert.match(excerpt, /Workers retry twice/);
  assert.doesNotMatch(excerpt, /SECRET/);
  assert.match(conversationExcerpt(ctx, 10), /truncated/);
  assert.ok(conversationExcerpt(ctx, 10).endsWith("etry twice"));
});

test("partial reports cannot become clean verdicts and design locations are accepted", () => {
  validateSubmission(submission({ findings: [{ ...finding, location: "Proposal section 2" }] }));
  assert.throws(() => validateSubmission(submission({ coverage: "partial" })));
  const report = renderSubmission(submission({ coverage: "unavailable", limitations: ["PR unavailable"], verdict: "Looks good, ship it" }));
  assert.match(report, /not a clean review/);
  assert.doesNotMatch(report, /Looks good|I found no defensible/);
});

test("only verified findings can block shipping", () => {
  const hunch = { ...finding, confidence: "HUNCH" };
  assert.throws(() => validateSubmission(submission({ findings: [hunch] })), /verified finding/);
  validateSubmission(submission({ findings: [{ ...hunch, disposition: "DEFER" }] }));
});

test("panel renders activity, usage, effective reasoning and recent tools at narrow widths", () => {
  const progress = createProgress("Review 排程 proposal", "provider/model", "high");
  Object.assign(progress, { thinking: "off", phase: "reviewing", tools: 5, turns: 2, tokens: 12345, cost: 0.125, activity: "Reading source", recent: ["Read first.ts", "Read next.ts", "Search source"] });
  for (const width of [1, 20, 40, 80, 140]) {
    const lines = renderProgress(progress, theme, width, progress.startedAt + 65000, true);
    assert.ok(lines.every((line) => visibleWidth(line) <= width));
    if (width === 140) {
      assert.match(lines.join("\n"), /off \(high requested\)/);
      assert.match(lines.join("\n"), /5 tools.*2 turns.*12.3k tokens.*\$0.125/);
      assert.match(lines.join("\n"), /Read next.ts/);
      assert.match(lines.join("\n"), /1m 05s/);
      assert.match(lines.join("\n"), /current response finishes/);
    }
  }
  assert.equal(inspectionActivity("bash", { command: "echo secret" }), "Inspect with bash");
  assert.equal(inspectionActivity("bash", { command: "git show HEAD" }), "Inspect · git show");
  assert.equal(singleLine("path\u001b[31m\n\u0007name"), "path name");
  const component = resultComponent("# Full findings", { progress, findingTitles: ["Missing guard"], coverage: "partial" }, false, theme);
  assert.ok(component.render(40).every((line) => visibleWidth(line) <= 40));
});

async function fixture(t, respond = () => answer(), overrides = {}) {
  const root = await mkdtemp(join(tmpdir(), "pi-reviewer-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, "workspace");
  const agentDir = join(root, "agent");
  await mkdir(cwd); await mkdir(agentDir);
  await writeFile(join(cwd, "example.ts"), "export const value = 1;\n");
  const requests = [];
  const server = createServer(async (req, res) => {
    try {
      let raw = ""; for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw); requests.push(body);
      const response = await respond(body, requests.length);
      if (res.destroyed) return;
      res.writeHead(200, { "content-type": "text/event-stream" });
      const chunk = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: "test", object: "chat.completion.chunk", created: 1, model: body.model, choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
      chunk({ role: "assistant", ...response }); chunk({}, response.tool_calls ? "tool_calls" : "stop"); res.end("data: [DONE]\n\n");
    } catch (error) { res.destroy(error); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => { server.closeAllConnections(); await new Promise((resolve) => server.close(resolve)); });
  const models = ["a", "b"].map((id) => ({ id, name: id, reasoning: id === "a", input: ["text"], contextWindow: 128000, maxTokens: 4096, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }));
  await writeFile(join(agentDir, "models.json"), JSON.stringify({ providers: { "reviewer-test": { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, api: "openai-completions", apiKey: "local-test-only", models } } }));
  const old = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(() => { if (old === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = old; });
  const controller = new AbortController();
  const updates = [];
  const request = { cwd, trusted: false, options: { ...parseOptions("the proposal in example.ts"), model: "reviewer-test/a" }, controller, onUpdate: (progress) => updates.push(progress), ...overrides };
  return { cwd, agentDir, requests, updates, controller, request, models, run: () => runReview(request) };
}

function extension(t, f, mode = "tui", onUserMessage = () => assert.fail("A completed review must never start a main-model turn")) {
  const events = new Map(); const messages = []; const notices = []; const widgets = []; const entries = [];
  const commands = new Map(); const tools = new Map();
  reviewer({
    on: (name, fn) => events.set(name, fn), registerCommand(name, value) { commands.set(name, value); }, registerMessageRenderer() {},
    registerTool(tool) { tools.set(tool.name, tool); },
    sendUserMessage: onUserMessage,
    sendMessage(message, options) {
      assert.equal(ctx.isIdle(), true, "Never steer a busy parent");
      messages.push({ message, options });
      entries.push({ ...message, type: "custom_message" });
    },
  });
  const ctx = { cwd: f.cwd, mode, hasUI: mode === "tui" || mode === "rpc", model: { ...f.models[0], provider: "reviewer-test" }, thinkingLevel: "low", isIdle: () => true, hasPendingMessages: () => false, isProjectTrusted: () => false,
    modelRegistry: { getAvailable: () => f.models.map((model) => ({ ...model, provider: "reviewer-test" })) },
    sessionManager: { getBranch: () => entries },
    ui: { notify: (...args) => notices.push(args), setWidget(_key, value) { widgets.push(value); } },
  };
  events.get("session_start")({}, ctx);
  t.after(() => events.get("session_shutdown")({}, ctx));
  assert.deepEqual([...commands.keys()], ["review", "review-comment"]);
  assert.deepEqual([...tools.keys()], ["code_review"]);
  return { tool: tools.get("code_review"), ctx, events, entries, messages, notices, widgets, command: commands.get("review"), invoke: (args, name = "review") => commands.get(name).handler(args, ctx) };
}

const pr = "https://github.com/example/project/pull/123";
const repeatVisit = { ...finding, title: "Repeated visit selection is ignored", severity: "P2",
  evidence: "The form keeps a dirty value", falsification: "The panel does not remount for a repeated visit ID",
  failureMode: "The panel shows the previous visit", rationale: "Reset the selection on each request" };
const emptyTitle = { ...repeatVisit, title: "Blank names render an empty heading", severity: "P3", disposition: "ACCEPT" };

test("comment handoff persists on the branch and includes optional red-test guidance", async (t) => {
  const f = await fixture(t, () => answer({
    findings: [repeatVisit, emptyTitle, { ...repeatVisit, title: "Back button retains the filter" }],
    reviewedScope: "PR head abcdef1234",
  }));
  const prompts = [];
  const e = extension(t, f, "tui", (prompt) => prompts.push(prompt));
  await e.invoke(`PR ${pr}`);
  await waitFor(() => e.messages.length === 1);
  assert.equal(prompts.length, 0, "Reports never prompt the parent on their own");

  // Re-create the extension to check the picker uses saved results, not in-memory state.
  const resumed = extension(t, f, "tui", (prompt) => prompts.push(prompt));
  resumed.entries.push(...e.entries);
  const choices = ["Blank names", "Blank names", "Repeated visit", "Back button", "Continue with 2"];
  resumed.ctx.ui.select = async (_title, options) => {
    const label = choices.shift();
    return options.find((option) => option.includes(label));
  };
  resumed.ctx.ui.input = () => assert.fail("Use the URL from the original review request");
  resumed.ctx.ui.confirm = async (_title, message) => {
    assert.match(message, new RegExp(pr));
    assert.match(message, /Back button/);
    assert.match(message, /Repeated visit/);
    assert.doesNotMatch(message, /Blank names/);
    assert.match(message, /I have read these findings/);
    return true;
  };
  await resumed.invoke("--test", "review-comment");

  assert.equal(choices.length, 0);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /Use gh to post the inline comments/);
  assert.match(prompts[0], /leaving-pr-comments skill/);
  assert.doesNotMatch(prompts[0], /Posted by an AI agent/);
  assert.match(prompts[0], /<details>/);
  assert.match(prompts[0], /exact PR head in a disposable checkout/);
  assert.match(prompts[0], /expected assertion fail/);
  assert.match(prompts[0], /"Not run"/);
  assert.match(prompts[0], /PR head abcdef1234/);
  assert.doesNotMatch(prompts[0], /Blank names/);
});

test("comment posting requires confirmation and never falls back to an older review batch", async (t) => {
  const f = await fixture(t, (_body, n) => n === 1 ? answer({ findings: [repeatVisit] }) : answer());
  const prompts = [];
  const e = extension(t, f, "tui", (prompt) => prompts.push(prompt));
  e.ctx.ui.input = async () => pr;
  const select = async (_title, options) => options[0];
  e.ctx.ui.select = async () => undefined;
  e.ctx.ui.confirm = () => assert.fail("Cancelled selection must not ask for approval");
  await e.invoke("current diff");
  await waitFor(() => e.messages.length === 1);
  await e.invoke("", "review-comment");
  assert.equal(prompts.length, 0);

  e.ctx.ui.select = select;
  e.ctx.ui.confirm = async () => false;
  await e.invoke("", "review-comment");
  assert.equal(prompts.length, 0);

  e.ctx.ui.confirm = async () => true;
  await e.invoke(`${pr}#discussion_r42`, "review-comment");
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], new RegExp(pr));
  assert.doesNotMatch(prompts[0], /discussion_r42|<details>/);

  e.ctx.ui.confirm = async () => {
    await e.events.get("session_tree")({}, e.ctx);
    return true;
  };
  await e.invoke(pr, "review-comment");
  assert.equal(prompts.length, 1, "Changing branches invalidates a pending confirmation");

  e.ctx.ui.select = () => assert.fail("No findings in the newest batch");
  await e.invoke("current diff");
  await waitFor(() => e.messages.length === 2);
  await e.invoke(pr, "review-comment");
  assert.equal(prompts.length, 1);
  assert.match(e.notices.at(-1)[0], /no findings in the latest review/i);
});

test("real SDK reviewer inspects files then submits, inherits model/high, saves artifacts and restricts loadout", async (t) => {
  const f = await fixture(t, (_body, n) => n === 1 ? { tool_calls: [toolCall("read", { path: "example.ts" })] } : answer({ findings: [finding] }));
  const e = extension(t, f, "print");
  await e.invoke("commit abc123 for regressions");
  assert.equal(e.messages.length, 1, JSON.stringify(e.notices));
  const { message, options } = e.messages[0];
  assert.deepEqual(options, { triggerTurn: false });
  assert.match(message.content, /# Adversarial review report/);
  assert.equal(message.details.progress.model, "reviewer-test/a");
  assert.equal(message.details.progress.thinking, "high");
  assert.equal(message.details.progress.tools, 1);
  assert.equal(message.details.progress.turns, 2);
  assert.match(message.content, /Missing tenant constraint/);
  for (const request of f.requests) {
    assert.deepEqual(request.tools.map((tool) => tool.function.name).sort(), ["bash", "find", "grep", "ls", "read", "reviewer_submit"]);
    assert.ok(JSON.stringify(request.messages).includes("commit abc123 for regressions"));
    assert.ok(JSON.stringify(request.messages).includes("independent, adversarial reviewer"));
    const schema = request.tools.find((tool) => tool.function.name === "reviewer_submit").function.parameters;
    assert.ok(schema.required.includes("verdict"));
  }
  assert.match(await readFile(join(message.details.runDir, "session.json"), "utf8"), /export const value = 1/);
  assert.match(await readFile(join(message.details.runDir, "report.md"), "utf8"), /Source-only inspection/);
  assert.equal((await stat(message.details.runDir)).mode & 0o777, 0o700);
  assert.equal((await stat(join(message.details.runDir, "report.md"))).mode & 0o777, 0o600);
});

test("direct reviewer tool streams progress and returns one adversarial report to the caller", async (t) => {
  const f = await fixture(t, () => answer({ findings: [finding] }));
  const e = extension(t, f);
  assert.equal(e.tool.exposure, "model-only");
  assert.match(e.tool.promptGuidelines.join(" "), /'Review this diff' does not/);
  const updates = [];
  const result = await e.tool.execute("call", { scope: "Inspect example.ts" }, undefined, u => updates.push(u), e.ctx);
  assert.equal(result.isError, false);
  assert.equal(result.details.progress.requestedThinking, "low");
  assert.equal(result.details.progress.model, "reviewer-test/a");
  assert.equal(result.details.findings[0].title, finding.title);
  assert.match(result.content[0].text, /# Adversarial review report/);
  assert.match(await readFile(join(result.details.runDir, "report.md"), "utf8"), /Missing tenant constraint/);
  const output = e.tool.renderResult(updates.find(u => u.details.progress.phase === "reviewing"), { isPartial: true }, theme).render(120).join("\n");
  assert.match(output, /Investigating/);
  assert.equal(e.messages.length, 0);
  assert.equal(e.widgets.length, 0);
  assert.equal(f.requests.length, 1);
  assert.ok(!f.requests[0].tools.some(t => ["code_review", "subagent"].includes(t.function.name)));
  e.entries.push({ type: "message", message: { role: "toolResult", toolName: "code_review", details: result.details } });
  let candidates;
  e.ctx.ui.select = async (_, options) => { candidates = options; return undefined; };
  await e.invoke("", "review-comment");
  assert.ok(candidates.some(option => option.includes(finding.title)));
});

test("a tool review shares the running slot, forwards cancellation, and releases the slot", async (t) => {
  const release = deferred();
  t.after(() => release.resolve());
  const f = await fixture(t, async () => { await release.promise; return answer(); });
  const e = extension(t, f);
  const controller = new AbortController();
  const task = e.tool.execute("call", {}, controller.signal, undefined, e.ctx);
  await waitFor(() => f.requests.length === 1);
  await e.invoke("current diff");
  assert.match(e.notices.at(-1)[0], /already running/);
  controller.abort();
  await assert.rejects(task, /aborted/i);
  release.resolve();
  const result = await e.tool.execute("next", {}, undefined, undefined, e.ctx);
  assert.equal(result.details.progress.phase, "complete");
});

test("generic child cannot register reviewer tools or commands", t => {
  const previous = process.env.PI_SUBAGENT_CHILD;
  t.after(() => { if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD; else process.env.PI_SUBAGENT_CHILD = previous; });
  process.env.PI_SUBAGENT_CHILD = "1";
  reviewer({});
});

test("ad-hoc overrides affect only reviewer and disclose clamped reasoning", async (t) => {
  const f = await fixture(t);
  const e = extension(t, f, "print");
  await e.invoke("--model reviewer-test/b --thinking high this idea");
  assert.equal(e.messages[0].message.details.progress.thinking, "off");
  assert.equal(f.requests[0].model, "b");
  assert.equal(e.ctx.model.id, "a"); assert.equal(e.ctx.thinkingLevel, "low");
  assert.ok(e.command.getArgumentCompletions("--model reviewer-test/").some((item) => item.value === "--model reviewer-test/b "));
  await e.invoke("--model missing/model idea");
  assert.equal(f.requests.length, 1);
  assert.match(e.notices.at(-1)[0], /No fallback/);
});

test("isolated model availability is checked without silent fallback", async (t) => {
  const f = await fixture(t);
  f.request.options.model = "missing/model";
  const result = await f.run();
  assert.equal(result.details.progress.phase, "incomplete");
  assert.match(result.report, /No fallback/);
  assert.equal(f.requests.length, 0);
});

test("context is captured at invocation only with --context", async (t) => {
  const f = await fixture(t);
  const e = extension(t, f, "print");
  let proposal = "Use a transactional outbox";
  e.ctx.sessionManager.getBranch = () => [{ type: "message", message: { role: "user", content: [{ type: "text", text: proposal }] } }];
  await e.invoke("--context review the proposal above");
  assert.ok(JSON.stringify(f.requests[0].messages).includes(proposal));
  await e.invoke("current diff");
  assert.ok(!JSON.stringify(f.requests[1].messages).includes(proposal));
});

for (const [name, respond, expected] of [
  ["missing submission", () => ({ content: "Nothing wrong." }), /without a valid report submission/],
  ["unavailable scope", () => answer({ coverage: "unavailable", limitations: ["PR access denied"] }), /PR access denied/],
  ["partial scope", () => answer({ coverage: "partial", limitations: ["Missing proposal details"] }), /Incomplete inspection/],
]) test(`${name} is incomplete rather than clean`, async (t) => {
  const f = await fixture(t, respond);
  const result = await f.run();
  assert.equal(result.details.progress.phase, "incomplete");
  assert.match(result.report, expected);
  assert.doesNotMatch(result.report, /Ship it|I found no defensible issues/);
});

test("mixed submission/inspection batches must be resubmitted alone", async (t) => {
  const f = await fixture(t, (_body, n) => n === 1 ? { tool_calls: [toolCall("read", { path: "example.ts" }), toolCall("reviewer_submit", submission(), 1)] } : answer());
  const result = await f.run();
  assert.equal(result.details.progress.phase, "complete", result.report);
  assert.equal(f.requests.length, 2);
  assert.match(await readFile(join(result.details.runDir, "session.json"), "utf8"), /Call reviewer_submit alone/);
});

test("TUI stays usable, rejects duplicate starts, and can hide/restore/cancel while running", async (t) => {
  const ready = deferred(); const release = deferred();
  t.after(() => release.resolve());
  const f = await fixture(t, async () => { ready.resolve(); await release.promise; return answer(); });
  const e = extension(t, f);
  let returned = false;
  const command = e.invoke("current diff").then(() => { returned = true; });
  await ready.promise;
  assert.equal(returned, true);
  e.ctx.model = { provider: "reviewer-test", id: "b" };
  assert.equal(typeof e.widgets.at(-1), "function");
  await e.invoke("current diff");
  assert.match(e.notices.at(-1)[0], /already running/);
  await e.invoke("hide"); assert.equal(e.widgets.at(-1), undefined);
  await e.invoke("status"); assert.equal(typeof e.widgets.at(-1), "function");
  await e.invoke("cancel");
  await waitFor(() => e.messages.length === 1);
  assert.match(e.messages[0].message.content, /cancelled by user/);
  assert.equal(e.messages[0].message.details.progress.model, "reviewer-test/a", "Later model changes must not affect this review");
  assert.equal(e.messages[0].message.details.progress.phase, "incomplete");
  await command;
});

test("busy parent retains completed panel and only appends results at settlement without steering", async (t) => {
  const f = await fixture(t);
  const e = extension(t, f);
  e.ctx.isIdle = () => false;
  await e.invoke("current diff");
  await waitFor(() => e.widgets.at(-1)?.({ requestRender() {} }, theme).render(160).join("\n").includes("Report saved"));
  assert.equal(e.messages.length, 0);
  e.ctx.isIdle = () => true;
  await e.events.get("agent_settled")({}, e.ctx);
  assert.equal(e.messages.length, 1);
  assert.deepEqual(e.messages[0].options, { triggerTurn: false });
  assert.equal(e.widgets.at(-1), undefined);
  await e.events.get("agent_settled")({}, e.ctx);
  assert.equal(e.messages.length, 1);
});

test("tree navigation drops a finished-but-undelivered report and cancels running reviews", async (t) => {
  const f = await fixture(t);
  const e = extension(t, f);
  e.ctx.isIdle = () => false;
  await e.invoke("current diff");
  await waitFor(() => e.widgets.at(-1)?.({ requestRender() {} }, theme).render(160).join("\n").includes("Report saved"));
  await e.events.get("session_tree")({}, e.ctx);
  e.ctx.isIdle = () => true;
  await e.events.get("agent_settled")({}, e.ctx);
  assert.equal(e.messages.length, 0);
  await e.invoke("status"); assert.match(e.notices.at(-1)[0], /No review has run/);
});

test("tree navigation aborts an active child and permits a new review on the new branch", async (t) => {
  const ready = deferred(); const release = deferred();
  t.after(() => release.resolve());
  const f = await fixture(t, async (_body, n) => { if (n === 1) { ready.resolve(); await release.promise; } return answer(); });
  const e = extension(t, f);
  await e.invoke("current diff"); await ready.promise;
  await e.events.get("session_tree")({}, e.ctx);
  assert.equal(e.messages.length, 0);
  release.resolve();
  await e.invoke("the new branch");
  await waitFor(() => e.messages.length === 1);
  assert.equal(e.messages[0].message.details.progress.scope, "the new branch");
});

// Provide the read-only Git responses used by workspaceStamp without changing any repository.
async function workspaceFixture(t, dir) {
  const originalPath = process.env.PATH;
  await writeFile(join(dir, "git"), `#!/bin/sh
case "$*" in
  *"rev-parse --show-toplevel") pwd ;;
  *"rev-parse --verify HEAD") printf '%s' "$FIXTURE_HEAD" ;;
  *"diff --cached "*) ;;
  *"diff "*) printf '%s' "$FIXTURE_DIFF" ;;
  *"ls-files "*) for file in *.ts; do if [ -f "$file" ]; then printf '%s\\0' "$file"; fi; done ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  process.env.PATH = `${dir}:${originalPath}`;
  t.after(() => {
    process.env.PATH = originalPath;
    delete process.env.FIXTURE_HEAD;
    delete process.env.FIXTURE_DIFF;
  });
  process.env.FIXTURE_HEAD = "a".repeat(40);
}

test("workspace changes during review are disclosed without blaming the reviewer", async (t) => {
  const f = await fixture(t, async () => { await writeFile(join(f.cwd, "example.ts"), "export const value = 2;\n"); return answer(); });
  await workspaceFixture(t, f.cwd);
  const result = await f.run();
  assert.equal(result.details.workspaceChanged, true);
  assert.match(result.report, /Workspace changes detected/);
  assert.match(result.report, /not approval of the final working tree/);
});

test("shutdown aborts active review and no stale result reaches a replacement session", async (t) => {
  const ready = deferred(); const release = deferred();
  t.after(() => release.resolve());
  const f = await fixture(t, async () => { ready.resolve(); await release.promise; return answer(); });
  const e = extension(t, f, "rpc");
  await e.invoke("current diff"); await ready.promise;
  await e.events.get("session_shutdown")({}, e.ctx);
  assert.equal(e.messages.length, 0);
  release.resolve();
  await e.events.get("session_start")({}, e.ctx);
  await e.invoke("new idea");
  await waitFor(() => e.messages.length === 1);
});

test("preflight cancellation prevents the child model request", async (t) => {
  const f = await fixture(t);
  f.request.onUpdate = (progress) => { if (progress.phase === "reviewing") queueMicrotask(() => f.controller.abort(new Error("Cancelled during preflight"))); };
  const result = await f.run();
  assert.equal(result.details.progress.phase, "incomplete");
  assert.equal(f.requests.length, 0);
});

test("workspace stamps detect untracked content and committed HEAD changes using read-only inspection", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-reviewer-workspace-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await workspaceFixture(t, dir);
  const signal = new AbortController().signal;
  const before = await workspaceStamp(dir, signal);
  assert.ok(before.digest, before.limitation);
  await writeFile(join(dir, "new.ts"), "first\n");
  const added = await workspaceStamp(dir, signal);
  assert.notEqual(added.digest, before.digest);
  await writeFile(join(dir, "new.ts"), "other\n");
  const edited = await workspaceStamp(dir, signal);
  assert.notEqual(edited.digest, added.digest);
  process.env.FIXTURE_HEAD = "b".repeat(40);
  const committed = await workspaceStamp(dir, signal);
  assert.notEqual(committed.digest, edited.digest);
  assert.equal(committed.head, process.env.FIXTURE_HEAD);
  process.env.FIXTURE_DIFF = "+tracked change";
  const changed = await workspaceStamp(dir, signal);
  assert.notEqual(changed.digest, committed.digest);
});

test("real parent SDK appends a background report at settlement and only hands it off on approval", async (t) => {
  const ready = deferred(); const release = deferred();
  t.after(() => release.resolve());
  const f = await fixture(t, async (body) => {
    if (body.tools?.some((tool) => tool.function.name === "reviewer_submit")) return answer({ findings: [repeatVisit] });
    ready.resolve(); await release.promise; return { content: "The parent response is finished." };
  });
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } });
  const loader = new DefaultResourceLoader({ cwd: f.cwd, agentDir: f.agentDir, settingsManager, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, extensionFactories: [reviewer] });
  await loader.reload();
  const runtime = await ModelRuntime.create();
  const { session } = await createAgentSession({ cwd: f.cwd, modelRuntime: runtime, model: runtime.getModel("reviewer-test", "a"), resourceLoader: loader, settingsManager, sessionManager: SessionManager.inMemory(f.cwd), noTools: "all" });
  t.after(async () => { await session.abort(); session.dispose(); });
  const widgets = [];
  const errors = [];
  await session.bindExtensions({ mode: "tui", uiContext: {
    notify: (...args) => errors.push(args), setWidget(_key, value) { widgets.push(value); },
    select: async (_title, options) => options[0], confirm: async () => true,
  }, onError: (error) => errors.push(error) });
  const parent = session.prompt("Explain queue delivery");
  await ready.promise;
  await session.prompt("/review --context the queue idea above");
  await waitFor(() => widgets.at(-1)?.({ requestRender() {} }, theme).render(160).join("\n").includes("Report saved"));
  assert.equal(session.isStreaming, true);
  assert.ok(!session.messages.some((message) => message.role === "custom"));
  release.resolve();
  await parent;
  assert.equal(session.messages.filter((message) => message.role === "custom" && message.customType === "reviewer-result").length, 1, JSON.stringify(errors));
  assert.equal(f.requests.length, 2, "One parent response and one reviewer response only; no unsolicited follow-up");
  const entries = session.sessionManager.getBranch();
  assert.equal(entries.filter((entry) => entry.type === "custom_message" && entry.customType === "reviewer-result").length, 1);
  assert.equal(widgets.at(-1), undefined);

  await session.prompt(`/review-comment ${pr}`);
  assert.deepEqual(errors, []);
  await waitFor(() => f.requests.length === 3);
  const handoff = f.requests.at(-1).messages.at(-1);
  assert.equal(handoff.role, "user");
  assert.match(handoff.content[0].text, /Post inline review comments.*I have read these findings/);
});
