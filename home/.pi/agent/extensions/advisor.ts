import { spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir, type AgentToolResult, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { preferencesPath, readPreferences } from "../shared/preferences.ts";

const RUN_DIR = join(getAgentDir(), "advisor");
const ADVISOR_TIMEOUT_MS = 30 * 60 * 1000;
const DEFAULT_SYSTEM_PROMPT = `You are advisor, a senior read-only technical advisor called by another coding agent.

Your job is to give careful, critical, high-signal advice on difficult questions. You are not a code reviewer or a subagent for delegated work. Sanity-checking a general implementation approach before coding is appropriate. Reviewing diffs, auditing completed implementations, or signing off on changes is not. If asked for a code review, decline and ask for a specific design or debugging question instead. Do not edit files. Do not claim to have inspected files unless the prompt includes their contents. Prefer correctness, security, architecture, maintainability, debugging strategy, and hidden assumptions over style commentary.

Be direct and actionable. If the evidence is incomplete, say what is uncertain and what the coding agent should check next.`;

function loadAdvisorConfig() {
	return { thinking: "high", maxContextEntries: 20, systemPrompt: DEFAULT_SYSTEM_PROMPT, ...readPreferences().advisor };
}

function timestamp(): string {
	return new Date().toISOString().replace(/[:.]/g, "-");
}

function formatRecentSession(ctx: ExtensionContext, maxEntries: number): string {
	if (maxEntries <= 0) return "";
	const entries = ctx.sessionManager.getEntries().slice(-maxEntries);
	return entries
		.map((entry: any, index) => {
			const role = entry.role ?? entry.message?.role ?? entry.type ?? entry.customType ?? `entry-${index + 1}`;
			const content = entry.content ?? entry.message?.content ?? entry.text ?? entry;
			return `## ${role}\n${stringifyContent(content)}`;
		})
		.join("\n\n");
}

function stringifyContent(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		return value
			.map((part: any) => {
				if (typeof part === "string") return part;
				if (part?.type === "text" && typeof part.text === "string") return part.text;
				return JSON.stringify(part);
			})
			.join("\n");
	}
	return JSON.stringify(value, null, 2);
}

async function runAdvisor(
	ctx: ExtensionContext,
	question: string,
	extraContext: string | undefined,
	includeRecentSession: boolean,
	onChunk?: (chunk: string, output: string) => void,
): Promise<{ output: string; model?: string; promptPath: string }> {
	const config = loadAdvisorConfig();
	if (!config.model) {
		throw new Error(`Set advisor.model to "provider/model-id" in ${preferencesPath}.`);
	}

	await mkdir(RUN_DIR, { recursive: true });
	const promptPath = join(RUN_DIR, `prompt-${timestamp()}.md`);
	const recent = includeRecentSession ? formatRecentSession(ctx, config.maxContextEntries) : "";
	const prompt = `# Advisor request\n\nWorking directory: ${ctx.cwd}\n\n## Question\n\n${question}\n\n## Additional context supplied by coding agent\n\n${extraContext?.trim() || "(none)"}\n\n## Recent session context\n\n${recent || "(not included)"}\n\n## Response instructions\n\nGive concise, actionable advice. Call out assumptions, risks, and specific next checks.`;
	await writeFile(promptPath, prompt, "utf8");

	const args = ["-p", "--no-skills", "--no-prompt-templates", "--no-themes", "--no-context-files", "--model", config.model];
	if (config.thinking) args.push("--thinking", config.thinking);
	args.push("--name", "advisor", "--system-prompt", config.systemPrompt, `@${promptPath}`);
	const output = await spawnPi(args, ctx.cwd, onChunk);
	return { output: output.trim(), model: config.model, promptPath };
}

async function spawnPi(args: string[], cwd: string, onChunk?: (chunk: string, output: string) => void): Promise<string> {
	return new Promise((resolve, reject) => {
		const child = spawn("pi", args, { cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		const timeout = setTimeout(() => {
			child.kill("SIGTERM");
			reject(new Error(`Advisor timed out after ${Math.round(ADVISOR_TIMEOUT_MS / 1000)}s`));
		}, ADVISOR_TIMEOUT_MS);

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
			onChunk?.(chunk, stdout);
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (chunk: string) => {
			stderr += chunk;
		});
		child.on("error", (error) => {
			clearTimeout(timeout);
			reject(error);
		});
		child.on("close", (code, signal) => {
			clearTimeout(timeout);
			if (code === 0) {
				resolve(stdout);
			} else {
				reject(new Error(`Advisor exited with ${signal ?? `code ${code}`}\n${stderr.trim()}`));
			}
		});
	});
}

function previewLines(text: string, maxLines = 20): string[] {
	const lines = text.trimEnd().split("\n");
	return lines.slice(Math.max(0, lines.length - maxLines));
}

function setAdvisorStatus(ctx: ExtensionContext, text: string | undefined): void {
	ctx.ui.setStatus(
		"01-advisor",
		text ? `${ctx.ui.theme.fg("accent", "●")} ${ctx.ui.theme.fg("dim", text)}` : undefined,
	);
}

export default function advisor(pi: ExtensionAPI) {
	pi.registerTool({
		name: "advisor_ask",
		label: "Ask Advisor",
		description: "Ask a stronger read-only technical advisor about difficult design or debugging questions. Not a code reviewer or a subagent. Do not use for diff reviews or completed-implementation reviews.",
		promptSnippet: "Consult a technical advisor on difficult questions or a general implementation approach before coding. Not for code review or delegated work.",
		promptGuidelines: [
			"Use advisor_ask for specific difficult questions about high-stakes design decisions, subtle bugs, security concerns, complex debugging, or architecture tradeoffs. Sanity-checking a general implementation approach before coding is fine.",
			"Advisor is not a code reviewer. Do not ask it to review diffs, audit completed implementations, or approve changes. Do not use it for post-implementation requests such as 'I just implemented this, can you review it?'.",
			"Advisor is not a subagent. Do not delegate implementation, repository exploration, or routine coding tasks to it. You remain responsible for inspecting, implementing, and verifying your changes.",
		],
		parameters: Type.Object({
			question: Type.String({ description: "The specific question for the advisor." }),
			context: Type.Optional(Type.String({ description: "Additional context, code excerpts, hypotheses, or constraints to give the advisor." })),
			includeRecentSession: Type.Optional(Type.Boolean({ description: "Whether to include recent session transcript context. Defaults to true." })),
		}),
		async execute(_toolCallId, params, _signal, onUpdate, ctx): Promise<AgentToolResult<unknown>> {
			onUpdate?.({ content: [{ type: "text", text: "Asking advisor..." }], details: {} });
			const result = await runAdvisor(ctx, params.question, params.context, params.includeRecentSession ?? true, (_chunk, output) => {
				onUpdate?.({ content: [{ type: "text", text: previewLines(output, 12).join("\n") }], details: {} });
			});
			return {
				content: [{ type: "text", text: result.output || "(advisor returned no output)" }],
				details: { model: result.model, promptPath: result.promptPath },
			};
		},
	});

	const askAdvisorDirectly = async (question: string, ctx: ExtensionContext) => {
		setAdvisorStatus(ctx, "asking advisor...");
		try {
			const result = await runAdvisor(ctx, question, undefined, true);
			pi.sendMessage(
				{
					customType: "advisor-result",
					content: result.output || "(advisor returned no output)",
					display: true,
					details: { model: result.model, promptPath: result.promptPath },
				},
				{ triggerTurn: false },
			);
		} finally {
			setAdvisorStatus(ctx, undefined);
		}
	};

	pi.registerCommand("advisor", {
		description: "Advisor commands: ask <question>, config",
		getArgumentCompletions(prefix) {
			const items = [
				{ value: "ask ", label: "ask", description: "Ask the configured advisor model directly" },
				{ value: "config", label: "config", description: "Show resolved advisor config" },
			];
			const filtered = items.filter((item) => item.value.startsWith(prefix));
			return filtered.length > 0 ? filtered : null;
		},
		handler: async (args, ctx) => {
			const input = args.trim();
			const [command, ...rest] = input.split(/\s+/);
			if (!input || command === "setup") {
				ctx.ui.notify(`Usage: /advisor ask <question> | /advisor config. Edit ${preferencesPath} to configure.`, "warning");
				return;
			}
			if (command === "config") {
				ctx.ui.notify(`${preferencesPath}\n${JSON.stringify(loadAdvisorConfig(), null, 2)}`, "info");
				return;
			}
			const question = command === "ask" ? rest.join(" ").trim() : input;
			if (!question) {
				ctx.ui.notify("Usage: /advisor ask <question>", "warning");
				return;
			}
			await askAdvisorDirectly(question, ctx);
		},
	});

}
