import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

const directory = mkdtempSync(join(tmpdir(), "codex-fast-test-"));
const previous = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = directory;
const { default: extension } = await import("../extensions/codex-fast.ts");
if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
else process.env.PI_CODING_AGENT_DIR = previous;

test("commands and shortcut leave durable fast-mode messages without prompting the model", async () => {
  try {
    const entries = [];
    const notifications = [];
    let command;
    let shortcut;
    let renderer;
    extension({
      registerEntryRenderer(type, render) {
        assert.equal(type, "codex-fast-status");
        renderer = render;
      },
      appendEntry(type, data) { entries.push({ type, data }); },
      on() {},
      registerCommand(name, definition) { command = definition.handler; },
      registerShortcut(key, definition) { shortcut = definition.handler; },
    });
    const ctx = {
      mode: "tui",
      model: { provider: "openai" },
      ui: {
        theme: { fg: (color, text) => text },
        setStatus() {},
        notify: (...args) => notifications.push(args),
      },
    };

    const path = join(directory, "preferences.json");
    const settings = { advisor: { model: "provider/model" }, typescriptLsp: { enabled: false } };
    writeFileSync(path, JSON.stringify(settings));
    await command("on", ctx);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), { ...settings, codexFast: { enabled: true } });
    await command("off", ctx);
    await shortcut(ctx);
    assert.deepEqual(entries, [true, false, true].map((enabled) => ({
      type: "codex-fast-status", data: { enabled },
    })));
    assert.deepEqual(notifications, []);
    for (const enabled of [true, false]) {
      const component = renderer({ data: { enabled } }, {}, ctx.ui.theme);
      assert.match(component.render(100).join("\n"), new RegExp(`Codex Fast mode ${enabled ? "enabled" : "disabled"} across sessions\\.`));
    }
    writeFileSync(path, "{");
    await shortcut(ctx);
    assert.equal(readFileSync(path, "utf8"), "{");
    assert.match(notifications.at(-1)[0], /Could not save/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
