import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { Type, type Static } from "typebox";
import { Value } from "typebox/value";

export const preferencesPath = join(getAgentDir(), "preferences.json");
const model = Type.String({ pattern: "^[^/\\s]+/\\S+$" });
const toggle = Type.Optional(Type.Object({ enabled: Type.Optional(Type.Boolean()) }));
const Preferences = Type.Object({
	models: Type.Optional(Type.Object({ small: Type.Optional(model) })),
	advisor: Type.Optional(Type.Object({
		model: Type.Optional(model),
		thinking: Type.Optional(Type.Enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const)),
		maxContextEntries: Type.Optional(Type.Integer({ minimum: 0 })),
		systemPrompt: Type.Optional(Type.String({ pattern: "\\S" })),
	})),
	sessionTitle: toggle,
	codexFast: toggle,
	typescriptLsp: toggle,
});

export function readPreferences(): Static<typeof Preferences> {
	try {
		const prefs: unknown = JSON.parse(readFileSync(preferencesPath, "utf8"));
		if (!Value.Check(Preferences, prefs)) throw new Error("Check the format against preferences.example.json");
		return prefs;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
		throw new Error(`${preferencesPath}: ${error}`);
	}
}

export function saveFastMode(enabled: boolean) {
	// Re-read before writing so a toggle never replaces unrelated edits or malformed JSON.
	const prefs = readPreferences();
	prefs.codexFast = { ...prefs.codexFast, enabled };
	const temp = `${preferencesPath}.${process.pid}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify(prefs, null, 2) + "\n", { mode: 0o600 });
		renameSync(temp, preferencesPath);
	} finally {
		rmSync(temp, { force: true });
	}
}
