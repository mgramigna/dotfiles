import assert from "node:assert/strict";
import { test } from "node:test";

import register from "../extensions/typescript-lsp/index.ts";

function setup() {
  const commands = new Map();
  const shortcuts = new Map();
  const tools = new Map();
  const statuses = [];
  const notifications = [];
  register({
    on() {},
    registerCommand: (name, command) => commands.set(name, command),
    registerShortcut: (key, shortcut) => shortcuts.set(key, shortcut),
    registerTool: (tool) => tools.set(tool.name, tool),
  });
  const ctx = {
    cwd: process.cwd(),
    ui: {
      theme: { fg: (_color, text) => text },
      setStatus: (_key, text) => statuses.push(text),
      notify: (text) => notifications.push(text),
    },
  };
  const command = commands.get("typescript-lsp");
  const diagnostics = async () => (await tools.get("typescript_lsp_diagnostics").execute()).content[0].text;
  return { command, shortcuts, statuses, notifications, ctx, diagnostics };
}

test("diagnostics can be enabled again after disabling in the same session", async () => {
  const { command, ctx, diagnostics, statuses, notifications } = setup();
  await command.handler("disable", ctx);
  assert.match(await diagnostics(), /diagnostics are disabled/);
  await command.handler("enable", ctx);
  assert.doesNotMatch(await diagnostics(), /diagnostics are disabled/);
  assert.match(statuses.at(-1), /ts-lsp: ok/);
  assert.match(notifications.at(-1), /enabled for this session/);
  assert.ok(command.getArgumentCompletions("en").some((item) => item.value === "enable"));
});

test("Ctrl+Shift+L toggles diagnostics off and on and shares state with the command", async () => {
  const { command, shortcuts, ctx, diagnostics } = setup();
  const shortcut = shortcuts.get("ctrl+shift+l");
  assert.ok(shortcut);
  await shortcut.handler(ctx);
  assert.match(await diagnostics(), /diagnostics are disabled/);
  await shortcut.handler(ctx);
  assert.doesNotMatch(await diagnostics(), /diagnostics are disabled/);
  await command.handler("disable", ctx);
  await shortcut.handler(ctx);
  assert.doesNotMatch(await diagnostics(), /diagnostics are disabled/);
});
