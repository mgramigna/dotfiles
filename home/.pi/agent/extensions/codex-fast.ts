import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, Text } from "@earendil-works/pi-tui";
import { readPreferences, saveFastMode } from "../shared/preferences.ts";

const statusKey = "06-codex-fast";

function supportsFastMode(ctx: ExtensionContext): boolean {
  return ctx.model?.provider === "openai" || ctx.model?.provider === "openai-codex";
}

export default function (pi: ExtensionAPI) {
  let enabled = false;

  pi.registerEntryRenderer<{ enabled: boolean }>("codex-fast-status", (entry, _options, theme) =>
    new Text(theme.fg("dim", `Codex Fast mode ${entry.data?.enabled ? "enabled" : "disabled"} across sessions.`), 0, 1),
  );

  function updateStatus(ctx: ExtensionContext) {
    if (ctx.mode !== "tui") return;
    const status = enabled && supportsFastMode(ctx)
      ? `${ctx.ui.theme.fg("warning", "⚡")} ${ctx.ui.theme.fg("dim", "fast")}`
      : undefined;
    ctx.ui.setStatus(statusKey, status);
  }

  pi.on("session_start", (_event, ctx) => {
    try {
      enabled = readPreferences().codexFast?.enabled === true;
    } catch (error) {
      enabled = false;
      ctx.ui.notify(String(error), "warning");
    }
    updateStatus(ctx);
  });

  pi.on("model_select", (_event, ctx) => updateStatus(ctx));

  function setEnabled(value: boolean, ctx: ExtensionContext) {
    try {
      saveFastMode(value);
    } catch (error) {
      ctx.ui.notify(`Could not save Codex Fast mode: ${String(error)}`, "error");
      return;
    }
    enabled = value;
    updateStatus(ctx);
    pi.appendEntry("codex-fast-status", { enabled });
  }

  pi.registerCommand("fast", {
    description: "Enable or disable Codex Fast mode across sessions",
    getArgumentCompletions(prefix) {
      const options = [
        { value: "on", label: "on", description: "Use priority processing for Codex requests" },
        { value: "off", label: "off", description: "Use standard processing for Codex requests" },
      ];
      return options.filter((option) => option.value.startsWith(prefix));
    },
    handler: async (args, ctx) => {
      if (args === "on") setEnabled(true, ctx);
      else if (args === "off") setEnabled(false, ctx);
      else ctx.ui.notify("Usage: /fast on|off", "warning");
    },
  });

  pi.registerShortcut(Key.ctrlShift("r"), {
    description: "Toggle Codex Fast mode",
    handler: (ctx) => setEnabled(!enabled, ctx),
  });

  pi.on("before_provider_request", (event, ctx) => {
    if (!enabled || !supportsFastMode(ctx)) return;
    if (typeof event.payload !== "object" || event.payload === null || Array.isArray(event.payload)) return;

    return { ...event.payload, service_tier: "priority" };
  });
}
