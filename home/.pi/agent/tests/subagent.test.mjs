import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, delimiter } from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { stripVTControlCharacters } from "node:util";
import { streamChild } from "../extensions/subagent/stream.ts";
import subagent, { registerSubagent } from "../extensions/subagent/index.ts";

const parent = { provider: "one", id: "parent", reasoning: true };
const other = { provider: "two", id: "family/child", reasoning: true };
const task = "Review the parser; do not edit.";
function setup({ tools = ["read", "edit", "write", "custom", "subagent"], simulate = async accept => accept(final("Review complete.")) } = {}) {
	let tool;
	const calls = [];
	const usage = [];
	registerSubagent({
		appendUsage: record => usage.push(record),
		registerTool: (definition) => { tool = definition; },
		getActiveTools: () => tools,
	}, async (args, cwd, signal, accept) => {
		calls.push({ args, cwd, signal });
		await simulate(accept);
	});
	const ctx = { model: parent, thinkingLevel: "medium", cwd: "/parent/workspace", modelRegistry: { getAll: () => [parent, other] } };
	return { calls, tool, usage, run: (params = { task }, signal, update) => tool.execute("call", params, signal, update, ctx) };
}

for (const [params, model, thinking] of [
	[{}, parent, "medium"], [{ thinking: "off" }, parent, "off"],
	[{ model: "two/family/child" }, other, "medium"], [{ model: "two/family/child", thinking: "high" }, other, "high"],
]) {
	test(`spawn one child with ${JSON.stringify(params)} overrides`, async () => {
		const { calls, run } = setup();
		const signal = new AbortController().signal;
		const answer = await run({ task, ...params }, signal);
		assert.equal(answer.content[0].text, "Review complete.");
		assert.equal(calls.length, 1);
		const { args, ...options } = calls[0];
		const value = (flag) => args[args.indexOf(flag) + 1];
		assert.equal(value("--provider"), model.provider);
		assert.equal(value("--model"), model.id);
		assert.equal(value("--thinking"), thinking);
		assert.ok(args.includes("--no-session"));
		assert.equal(value("--tools"), "read,edit,write,custom");
		assert.equal(value("--exclude-tools"), "subagent");
		assert.equal(args.at(-1), `Task from parent:\n${task}`);
		assert.equal(options.cwd, "/parent/workspace");
		assert.equal(options.signal, signal);
	});
}

test("a child never registers the subagent tool", (t) => {
	const previous = process.env.PI_SUBAGENT_CHILD;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_SUBAGENT_CHILD;
		else process.env.PI_SUBAGENT_CHILD = previous;
	});
	process.env.PI_SUBAGENT_CHILD = "1";
	subagent({ registerTool: () => assert.fail("registered a nested subagent tool") });
});

test("no inherited tools does not enable the CLI defaults", async () => {
	const { calls, run } = setup({ tools: ["subagent"] });
	await run();
	assert.ok(calls[0].args.includes("--no-tools"));
});

test("no process for invalid settings, an empty brief, or a cancelled request", async () => {
	const { calls, run } = setup();
	await assert.rejects(run({ task, model: "absent" }), /Unknown sub-agent model/);
	await assert.rejects(run({ task, thinking: "max" }), /does not support max/);
	await assert.rejects(run({ task: " " }), /needs a task/);
	await assert.rejects(run({ task }, AbortSignal.abort()), /aborted/i);
	assert.equal(calls.length, 0);
});

test("live TUI receives deltas, retains tools on expansion, and accounts for each completed turn once", async () => {
	initTheme("dark", false);
	const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 1, cost: { total: 0.01 } };
	const { run, tool, usage: recorded } = setup({ simulate: async emit => {
		emit(final("Earlier note", { provider: "one", model: "parent", usage }));
		emit({ type: "tool_execution_start", toolName: "read", args: { path: "parser.ts" } });
		emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Typing" }, usage });
		await new Promise(resolve => setTimeout(resolve, 100));
		emit(final("Final line\n1\n2\n3\n4\n5\n6", { provider: "one", model: "parent", usage }));
	} });
	assert.equal(tool.exposure, "model-only");
	const updates = [];
	const result = await run(undefined, undefined, u => updates.push(u.details));
	assert.match(updates.at(-1).log, /→ read parser\.ts\nTyping/);
	assert.equal(updates.at(-1).usage.output, 10);
	assert.equal(result.details.usage.output, 10);
	assert.equal(recorded.length, 2);
	const render = expanded => stripVTControlCharacters(tool.renderResult(result, { expanded }, { fg: (_, s) => s }, {}).render(120).join("\n"));
	assert.doesNotMatch(render(false), /Earlier note/);
	assert.match(render(true), /→ read parser\.ts/);
	assert.match(render(true), /Final line/);
	assert.match(render(true), /\$0\.0200/);
});

test("JSONL transport streams a real subprocess before exit and propagates cancellation", { timeout: 5000 }, async t => {
	const dir = await mkdtemp(join(tmpdir(), "subagent-stream-"));
	const path = process.env.PATH;
	t.after(async () => { process.env.PATH = path; await rm(dir, { recursive: true, force: true }); });
	await writeFile(join(dir, "pi"), `#!/usr/bin/env node
process.stdout.write(JSON.stringify({type:'test', child:process.env.PI_SUBAGENT_CHILD})+'\\n');
setInterval(() => {}, 1000);`, { mode: 0o755 });
	process.env.PATH = `${dir}${delimiter}${path}`;
	const controller = new AbortController();
	let seen;
	await assert.rejects(streamChild([], dir, controller.signal, event => { seen = event; controller.abort(); }), /aborted/i);
	assert.deepEqual(seen, { type: "test", child: "1" });
});

function final(text, extra) {
	return { type: "message_end", message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", ...extra } };
}

test("child errors retain activity; partial or missing answers are not successes", async () => {
	for (const [simulate, message] of [
		[() => { throw Error("provider unavailable"); }, /provider unavailable/],
		[emit => emit(final("partial", { stopReason: "length" })), /length/],
		[() => {}, /no answer/],
	]) {
		const result = await setup({ simulate }).run();
		assert.equal(result.isError, true);
		assert.equal(result.details.phase, "Failed");
		assert.match(result.content[0].text, message);
	}
});
