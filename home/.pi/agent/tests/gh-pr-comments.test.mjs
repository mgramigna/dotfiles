import assert from "node:assert/strict";
import { mkdtemp, writeFile, chmod, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import register from "../extensions/gh-pr-comments.ts";

test("shows top-level PR conversation comments alongside review comments", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-pr-comments-"));
  const oldPath = process.env.PATH;
  try {
    const gh = join(dir, "gh");
    await writeFile(gh, `#!/bin/sh
case "$*" in
  'api user --hostname github.com' ) echo '{"login":"matt"}' ;;
  'pr view 42 --repo https://github.com/org/repo --json '* ) echo '{"author":{"login":"matt"},"number":42,"title":"Example","url":"https://github.com/org/repo/pull/42","state":"OPEN","headRefOid":"sha-42","headRefName":"matt/example"}' ;;
  'repo view --json nameWithOwner,url' ) echo '{"nameWithOwner":"org/repo","url":"https://github.com/org/repo"}' ;;
  'api graphql '* ) echo '{"data":{"repository":{"pullRequest":{"comments":{"nodes":[{"author":{"login":"alice"},"body":"Standalone feedback","url":"https://github.com/org/repo/pull/42#issuecomment-1","createdAt":"2026-01-01T00:00:00Z"}]},"reviews":{"nodes":[{"author":{"login":"bob"},"body":"Review feedback","state":"COMMENTED"}]},"reviewThreads":{"nodes":[]}}}}}' ;;
esac
`);
    await chmod(gh, 0o755);
    process.env.PATH = `${dir}:${oldPath}`;
    let handler;
    register({
      registerCommand: (_name, command) => { handler = command.handler; },
      appendEntry: () => {},
      events: { emit: () => {} },
    });
    let rendered = "";
    const ctx = {
      cwd: process.cwd(),
      hasUI: true,
      sessionManager: { getBranch: () => [] },
      ui: {
        notify: () => {},
        custom: async (factory) => {
          const component = factory({ requestRender() {} }, {
            fg: (_color, text) => text,
            bold: (text) => text,
          }, { matches: () => false }, () => {});
          rendered = component.render(120).join("\n");
          return null;
        },
      },
    };
    await handler("42", ctx);
    assert.match(rendered, /Standalone feedback/);
    assert.match(rendered, /Review feedback/);
  } finally {
    process.env.PATH = oldPath;
    await rm(dir, { recursive: true, force: true });
  }
});
