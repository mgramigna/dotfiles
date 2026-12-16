import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";

import { autocompleteSelect } from "../../shared/autocomplete-select";

const execFileAsync = promisify(execFile);
const SELECTION_ENTRY = "github-pr-selection";
export const PR_SELECTION_CHANGED = "github-pr-selection-changed";
const PR_FIELDS = "number,title,url,state,headRefOid,headRefName,author";

interface PrView {
	author: { login: string } | null;
	number: number;
	title: string;
	url: string;
	state: "OPEN" | "CLOSED" | "MERGED";
	headRefOid: string;
	headRefName: string;
}

export interface GitHubPr extends PrView {
	cwd: string;
	repository: string;
	repositoryUrl: string;
}

interface Selection {
	cwd?: string;
	gitRoot?: string; // Older sessions recorded the checkout root.
	repositoryUrl: string;
	url: string | null;
}

interface Repository {
	nameWithOwner: string;
	url: string;
}

export type PrResolution =
	| { kind: "selected"; pr: GitHubPr }
	| { kind: "ambiguous" }
	| { kind: "cancelled" }
	| { kind: "error"; message: string };

async function ghJson<T>(args: string[], cwd: string): Promise<T> {
	const { stdout } = await execFileAsync("gh", args, {
		cwd,
		maxBuffer: 10 * 1024 * 1024,
		timeout: 30_000,
	});
	return JSON.parse(stdout) as T;
}

function selectedUrl(ctx: ExtensionContext, repositoryUrl: string): string | null {
	let url: string | null = null;
	for (const entry of ctx.sessionManager.getBranch()) {
		if (entry.type !== "custom" || entry.customType !== SELECTION_ENTRY) continue;
		const selection = entry.data as Selection;
		if ((selection?.cwd ?? selection?.gitRoot) === ctx.cwd && selection.repositoryUrl === repositoryUrl) {
			url = selection.url;
		}
	}
	return url;
}

function saveSelection(pi: ExtensionAPI, ctx: ExtensionContext, selection: Selection): void {
	if (selectedUrl(ctx, selection.repositoryUrl) === selection.url) return;
	pi.appendEntry(SELECTION_ENTRY, selection);
	pi.events.emit(PR_SELECTION_CHANGED, ctx);
}

function normalizeTarget(target: string, repository: Repository): string {
	if (/^#?\d+$/.test(target)) return target.replace(/^#/, "");
	const url = new URL(target);
	const repoUrl = new URL(repository.url);
	const match = url.pathname.match(/^\/(.+\/.+)\/pull\/(\d+)\/?$/);
	if (url.protocol !== "https:" || url.host !== repoUrl.host ||
		match?.[1]?.toLowerCase() !== repository.nameWithOwner.toLowerCase()) {
		throw new Error("Use a PR number or a PR URL from this repository");
	}
	return match[2]!;
}

/** Reads the active session branch each time, so reloads, forks and tree navigation restore selection. */
export async function resolvePr(
	pi: ExtensionAPI,
	ctx: ExtensionContext,
	options: { target?: string; interactive?: boolean; reselect?: boolean; clear?: boolean } = {},
): Promise<PrResolution> {
	const { cwd } = ctx;
	try {
		const repository = await ghJson<Repository>(["repo", "view", "--json", "nameWithOwner,url"], cwd);
		if (options.clear) {
			saveSelection(pi, ctx, { cwd, repositoryUrl: repository.url, url: null });
			return { kind: "cancelled" };
		}
		const enrich = (pr: PrView): GitHubPr => ({
			...pr, cwd, repository: repository.nameWithOwner, repositoryUrl: repository.url,
		});
		const isMine = async (pr: PrView) => {
			const viewer = await ghJson<{ login: string }>([
				"api", "user", "--hostname", new URL(repository.url).hostname,
			], cwd);
			return pr.author?.login.toLowerCase() === viewer.login.toLowerCase();
		};
		const remember = (pr: GitHubPr): PrResolution => {
			if (options.interactive || options.target) {
				saveSelection(pi, ctx, { cwd, repositoryUrl: repository.url, url: pr.url });
			}
			return { kind: "selected", pr };
		};

		const target = options.target?.trim();
		const saved = options.reselect ? null : selectedUrl(ctx, repository.url);
		const ref = target ? normalizeTarget(target, repository) : saved;
		if (ref) {
			const pr = await ghJson<PrView>([
				"pr", "view", ref, "--repo", repository.url, "--json", PR_FIELDS,
			], cwd);
			if (!(await isMine(pr))) {
				return { kind: "error", message: `You didn't create PR #${pr.number}. Use /pr-select to choose one of yours.` };
			}
			return remember(enrich(pr));
		}
		if (!options.reselect) {
			// With no target or --repo, gh resolves the PR for the checked-out branch.
			const current = await ghJson<PrView>(["pr", "view", "--json", PR_FIELDS], cwd).catch(() => undefined);
			if (current?.state === "OPEN" && await isMine(current)) {
				normalizeTarget(current.url, repository);
				return remember(enrich(current));
			}
		}

		// Repository-wide results may be unrelated to this checkout. Always ask, even for one PR.
		const candidates = (await ghJson<PrView[]>([
			"pr", "list", "--state", "open", "--author", "@me", "--limit", "100", "--repo", repository.url, "--json", PR_FIELDS,
		], cwd)).map(enrich);

		if (candidates.length === 0) {
			return { kind: "error", message: "You have no open PRs in this repository." };
		}
		if (!options.interactive || !ctx.hasUI) return { kind: "ambiguous" };

		const labels = candidates.map((pr) => `#${pr.number} ${pr.headRefName}: ${pr.title}`);
		const title = "Select one of your PRs for this Pi session";
		const choice = ctx.mode === "tui"
			? await autocompleteSelect(ctx, {
				title,
				items: candidates.map((pr, index) => ({ value: pr.url, label: labels[index]! })),
				maxVisible: 12,
				noMatchText: "No matching PRs",
			})
			: await ctx.ui.select(title, labels);
		const selected = candidates.find((pr, index) => ctx.mode === "tui" ? pr.url === choice : labels[index] === choice);
		return selected ? remember(selected) : { kind: "cancelled" };
	} catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		return { kind: "error", message: `Cannot resolve GitHub PR: ${detail.slice(0, 400)}. Use /pr-select <number or URL>.` };
	}
}

export async function requirePr(pi: ExtensionAPI, ctx: ExtensionContext, target?: string): Promise<GitHubPr | null> {
	const result = await resolvePr(pi, ctx, { target, interactive: true });
	if (result.kind === "selected") return result.pr;
	if (result.kind === "error") ctx.ui.notify(result.message, "error");
	if (result.kind === "ambiguous") ctx.ui.notify("Select a PR with /pr-select <number or URL>.", "warning");
	return null;
}
