import { spawn } from "node:child_process";
import { once } from "node:events";
import type { Usage } from "@earendil-works/pi-ai";
import type { JsonAgentSessionEvent } from "@earendil-works/pi-coding-agent";

export async function streamChild(args: string[], cwd: string, signal: AbortSignal | undefined, accept: (event: JsonAgentSessionEvent) => void) {
	signal?.throwIfAborted();
	const child = spawn("pi", args, { cwd, env: { ...process.env, PI_SUBAGENT_CHILD: "1" }, stdio: ["ignore", "pipe", "pipe"] });
	// Attach before reading: close/error can arrive before stdout reaches EOF.
	const closed = once(child, "close");
	void closed.catch(() => {});
	let timer: NodeJS.Timeout | undefined;
	const stop = () => {
		if (child.exitCode !== null || child.signalCode !== null || timer) return;
		child.kill("SIGTERM");
		timer = setTimeout(() => child.kill("SIGKILL"), 2000).unref();
	};
	signal?.addEventListener("abort", stop, { once: true });
	let stderr = "";
	child.stderr.setEncoding("utf8").on("data", chunk => { stderr = (stderr + chunk).slice(-8192); });
	let pending = "";
	try {
		for await (const chunk of child.stdout.setEncoding("utf8")) {
			const lines = (pending + chunk).split("\n");
			pending = lines.pop()!;
			if (pending.length > 32 * 1024 * 1024) throw new Error("Sub-agent JSON record exceeded 32 MiB.");
			for (const line of lines) if (line.trim()) accept(JSON.parse(line));
		}
		const [code, killedBy] = await closed;
		signal?.throwIfAborted();
		if (code !== 0) throw new Error(stderr.trim() || `Sub-agent exited with ${killedBy ?? code}.`);
		if (pending.trim()) accept(JSON.parse(pending));
	} finally {
		stop();
		await closed.catch(() => {});
		clearTimeout(timer);
		signal?.removeEventListener("abort", stop);
	}
}

function counts(usage?: Usage) {
	return { input: usage?.input ?? 0, output: usage?.output ?? 0, read: usage?.cacheRead ?? 0, write: usage?.cacheWrite ?? 0, cost: usage?.cost.total ?? 0 };
}

export class Activity {
	private history = "";
	private omitted = false;
	private add(line: string) {
		const text = this.history ? `${this.history}\n${line}` : line;
		this.omitted ||= text.length > 128 * 1024;
		this.history = text.slice(-128 * 1024);
	}
	private blocks: string[] = [];
	private streamedBytes = 0;
	private used = counts();
	private current = counts();
	private turns = 0;
	phase = "Starting";
	answer = "";
	failure = "";

	accept(event: JsonAgentSessionEvent) {
		switch (event.type) {
			case "message_update": {
				const e = event.assistantMessageEvent;
				this.current = counts(event.usage);
				if (e.type === "text_delta") {
					this.streamedBytes += Buffer.byteLength(e.delta);
					if (this.streamedBytes > 1024 * 1024) throw new Error("Sub-agent answer exceeded 1 MiB.");
					this.phase = "Writing";
					this.blocks[e.contentIndex] = (this.blocks[e.contentIndex] ?? "") + e.delta;
				} else if (e.type === "thinking_start" || e.type === "thinking_delta") this.phase = "Thinking";
				else if (e.type === "toolcall_start") this.phase = `Preparing ${e.toolName}`;
				return true;
			}
			case "message_end": {
				const m = event.message;
				if (m.role !== "assistant") return false;
				const u = counts(m.usage);
				for (const k of Object.keys(u) as (keyof typeof u)[]) this.used[k] += u[k];
				this.current = counts();
				this.turns++;
				this.blocks = [];
				this.streamedBytes = 0;
				this.answer = m.content.flatMap(p => p.type === "text" ? [p.text] : []).join("\n");
				if (Buffer.byteLength(this.answer) > 1024 * 1024) throw new Error("Sub-agent answer exceeded 1 MiB.");
				if (this.answer) this.add(this.answer);
				this.failure = ["length", "error", "aborted"].includes(m.stopReason) ? m.errorMessage || `Sub-agent stopped: ${m.stopReason}` : "";
				return true;
			}
			case "tool_execution_start": {
				const args = event.args;
				const arg = args?.command ?? args?.path ?? args?.pattern ?? "";
				this.add(`→ ${event.toolName} ${String(arg).slice(0, 500)}`.trimEnd());
				this.phase = `Running ${event.toolName}`;
				return true;
			}
			case "tool_execution_end":
				if (event.isError) this.add(`✗ ${event.toolName} failed`);
				this.phase = "Working";
				return true;
			default: return false;
		}
	}

	snapshot() {
		const usage = { ...this.used };
		for (const k of Object.keys(usage) as (keyof typeof usage)[]) usage[k] += this.current[k];
		return { phase: this.phase, turns: this.turns, usage, log: [this.omitted ? "[Earlier activity omitted]" : "", this.history, ...this.blocks].filter(Boolean).join("\n") };
	}
}
