import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { resolvePr } from "../extensions/lib/github-pr.ts";
import registerComments from "../extensions/gh-pr-comments.ts";

const repoUrl = "https://github.com/org/repo";
const pr = (number, branch = `matt/pr-${number}`) => ({
  number, title: `PR ${number}`, url: `${repoUrl}/pull/${number}`,
  author: { login: "matt" }, state: "OPEN", headRefName: branch, headRefOid: `sha-${number}`,
});

async function fixture(t, overrides = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-pr-selection-"));
  const originalPath = process.env.PATH;
  const config = {
    repository: { nameWithOwner: "org/repo", url: repoUrl },
    prs: [pr(42, "matt/a"), pr(43, "matt/b")],
    ...overrides,
  };
  const update = async () => writeFile(join(dir, "config.json"), JSON.stringify(config));
  await update();
  await writeFile(join(dir, "gh"), `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const dir = path.dirname(process.argv[1]);
const c = JSON.parse(fs.readFileSync(path.join(dir, 'config.json'), 'utf8'));
const args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify({args}) + '\\n');
const out = (value) => console.log(typeof value === 'string' ? value : JSON.stringify(value));
const fail = (message) => { console.error(message); process.exit(1); };
if (c.ghFails) fail('authentication failed');
if (args[0] === 'repo') out(c.repository);
else if (args[0] === 'pr' && args[1] === 'view') {
  const target = args[2] === '--json' ? c.branch : args[2];
  const found = c.prs.find(pr => String(pr.number) === target || pr.url === target || pr.headRefName === target);
  if (!found) fail('PR not found: ' + target);
  out(found);
} else if (args[0] === 'pr' && args[1] === 'list') {
  if (c.listFails) fail('network unavailable');
  const mine = args.includes('--author') && args[args.indexOf('--author') + 1] === '@me';
  out(c.prs.filter(pr => pr.state === 'OPEN' && (!mine || pr.author.login === 'matt')));
} else if (args[0] === 'api' && args[1] === 'user') {
  out({login:'matt'});
} else if (args[0] === 'api') out({data:{repository:{pullRequest:{
  comments:{nodes:[{author:{login:'alice'},body:'Standalone feedback'}]},
  reviews:{nodes:[{author:{login:'bob'},body:'Review feedback',state:'COMMENTED'}]},
  reviewThreads:{nodes:[]}
}}}});
else fail('unexpected gh arguments: ' + args.join(' '));
`, { mode: 0o755 });
  // Only the GitHub CLI is available to the extension.
  process.env.PATH = dir;
  const entries = [];
  const commands = new Map();
  const notifications = [];
  const statuses = [];
  let pickerCalls = 0;
  const pi = {
    registerCommand: (name, command) => commands.set(name, command.handler),
    appendEntry: (customType, data) => entries.push({type:"custom", customType, data}),
    events: { emit() {} },
  };
  const ctx = {
    cwd: dir, hasUI: true, mode: "tui",
    sessionManager: { getBranch: () => entries },
    ui: {
      notify: (message, level) => notifications.push({message, level}),
      custom: factory => new Promise(resolve => {
        pickerCalls++;
        const picker = factory({requestRender() {}}, ctx.ui.theme, {}, resolve);
        for (const key of config.pickerKeys ?? ["\r"]) picker.handleInput(key);
      }),
      theme: { fg: (_color, text) => text, bold: text => text },
      setStatus: (_key, value) => statuses.push(value),
    },
  };
  t.after(async () => {
    process.env.PATH = originalPath;
    await rm(dir, { recursive: true, force: true });
  });
  return {
    config, update, entries, pi, ctx, notifications, statuses,
    command: (name, args = "") => commands.get(name)(args, ctx),
    pickerCalls: () => pickerCalls,
    calls: async () => (await readFile(join(dir, "calls.jsonl"), "utf8")).trim().split("\n").map(JSON.parse),
  };
}

test("explicit PR overrides branch inference and persists repository-scoped selection", async t => {
  const f = await fixture(t);
  const result = await resolvePr(f.pi, f.ctx, {target:"#42", interactive:true});
  assert.equal(result.pr.number, 42);
  assert.equal(f.entries.at(-1).data.url, `${repoUrl}/pull/42`);
  assert.equal(f.entries.at(-1).data.repositoryUrl, repoUrl);
  assert.equal((await f.calls()).some(c => c.args[1] === "list"), false);
  f.config.branch = "matt/b";
  await f.update();
  assert.equal((await resolvePr(f.pi, f.ctx)).pr.number, 42);
});

test("accepts same-repository URLs, rejects cross-repository URLs", async t => {
  const f = await fixture(t);
  assert.equal((await resolvePr(f.pi, f.ctx, {target:`${repoUrl}/pull/43#discussion`})).pr.number, 43);
  const result = await resolvePr(f.pi, f.ctx, {target:"https://github.com/other/repo/pull/42"});
  assert.equal(result.kind, "error");
  assert.equal(f.entries.at(-1).data.url, `${repoUrl}/pull/43`);
});

test("background discovery reports ambiguity without prompting or persisting", async t => {
  const f = await fixture(t);
  assert.equal((await resolvePr(f.pi, f.ctx)).kind, "ambiguous");
  assert.equal(f.pickerCalls(), 0);
  assert.equal(f.entries.length, 0);
  const calls = await f.calls();
  assert.equal(calls.filter(c => c.args[0] === "pr" && c.args[1] === "view").length, 1);
  assert.equal(calls.filter(c => c.args[1] === "list").length, 1);
});

test("interactive discovery picks an open PR and remembers it", async t => {
  const f = await fixture(t, {pickerKeys:["4", "3", "\r"]});
  assert.equal((await resolvePr(f.pi, f.ctx, {interactive:true})).pr.number, 43);
  assert.equal(f.pickerCalls(), 1);
  assert.equal(f.entries.at(-1).data.url, `${repoUrl}/pull/43`);
});

test("the current branch PR auto-resolves, but background refresh does not pin it", async t => {
  const f = await fixture(t, {branch:"matt/a"});
  assert.equal((await resolvePr(f.pi, f.ctx)).pr.number, 42);
  assert.equal(f.entries.length, 0);
  assert.equal((await resolvePr(f.pi, f.ctx, {interactive:true})).pr.number, 42);
  assert.equal(f.pickerCalls(), 0);
  assert.equal(f.entries.length, 1);
});

test("clear, reload, session tree changes, and repository changes do not leak selection", async t => {
  const f = await fixture(t);
  await resolvePr(f.pi, f.ctx, {target:"42"});
  await resolvePr(f.pi, f.ctx, {target:"43"});
  const last = f.entries.pop();
  assert.equal((await resolvePr(f.pi, f.ctx)).pr.number, 42);
  f.entries.push(last);
  assert.equal((await resolvePr(f.pi, f.ctx)).pr.number, 43);
  await resolvePr(f.pi, f.ctx, {clear:true});
  assert.equal((await resolvePr(f.pi, f.ctx)).kind, "ambiguous");
  await resolvePr(f.pi, f.ctx, {target:"42"});
  const original = f.ctx.cwd;
  f.ctx.cwd = join(original, "other");
  await mkdir(f.ctx.cwd);
  assert.equal((await resolvePr(f.pi, f.ctx)).kind, "ambiguous");
  f.ctx.cwd = original;
  f.config.repository = {nameWithOwner:"other/repo",url:"https://github.com/other/repo"};
  await f.update();
  assert.equal((await resolvePr(f.pi, f.ctx)).kind, "ambiguous");
});

test("gh infers the branch without a target or repository override", async t => {
  const f = await fixture(t, {branch:"matt/a"});
  assert.equal((await resolvePr(f.pi, f.ctx)).pr.number, 42);
  const calls = await f.calls();
  assert.deepEqual(calls[1].args.slice(0, 3), ["pr", "view", "--json"]);
  assert.ok(!calls[1].args.includes("--repo"));
});

test("a closed branch PR never auto-selects the only other open PR", async t => {
  const f = await fixture(t, {branch:"matt/a", prs:[{...pr(42,"matt/a"), state:"MERGED"}, pr(43)], pickerKeys:["\x1b"]});
  assert.equal((await resolvePr(f.pi, f.ctx, {interactive:true})).kind, "cancelled");
  assert.equal(f.pickerCalls(), 1);
  assert.equal(f.entries.length, 0);
});

test("PR selection always opens the picker even when the current branch has a PR", async t => {
  const f = await fixture(t, {branch:"matt/a", pickerKeys:["4", "3", "\r"]});
  registerComments(f.pi);
  await f.command("pr-select");
  assert.equal(f.entries.at(-1).data.url, pr(43).url);
  assert.equal((await f.calls()).some(c => c.args[0] === "pr" && c.args[1] === "view"), false);
});

test("branch inference and the picker skip PRs opened by others", async t => {
  const other = {...pr(42), author:{login:"alice"}};
  const f = await fixture(t, {branch:other.headRefName, prs:[other, pr(43)]});
  assert.equal((await resolvePr(f.pi, f.ctx, {interactive:true})).pr.number, 43);
  assert.equal(f.pickerCalls(), 1);
  f.config.prs = [other];
  await f.update();
  const result = await resolvePr(f.pi, f.ctx, {interactive:true, reselect:true});
  assert.equal(result.kind, "error");
  assert.match(result.message, /no open PRs/);
  assert.equal(f.pickerCalls(), 1);
});

test("explicit and saved PRs by others cannot load comments", async t => {
  const f = await fixture(t, {prs:[{...pr(42), author:{login:"alice"}}]});
  registerComments(f.pi);
  await f.command("pr-comments", "42");
  assert.equal(f.entries.length, 0);
  f.pi.appendEntry("github-pr-selection", {cwd:f.ctx.cwd, repositoryUrl:repoUrl, url:pr(42).url});
  await f.command("pr-comments");
  assert.equal(f.notifications.length, 2);
  for (const {message} of f.notifications) assert.match(message, /didn't create PR #42/);
  assert.equal((await f.calls()).some(c => c.args[1] === "graphql"), false);
});

test("GitHub failures do not save a selection", async t => {
  const f = await fixture(t, {ghFails:true});
  assert.equal((await resolvePr(f.pi, f.ctx)).kind, "error");
  f.config.ghFails = false;
  f.config.listFails = true;
  await f.update();
  assert.equal((await resolvePr(f.pi, f.ctx, {interactive:true})).kind, "error");
  assert.equal(f.entries.length, 0);
});

test("a stale saved PR reports an error instead of silently switching to another PR", async t => {
  const f = await fixture(t);
  await resolvePr(f.pi, f.ctx, {target:"42"});
  f.config.prs = [pr(43,"matt/b")];
  await f.update();
  assert.equal((await resolvePr(f.pi, f.ctx)).kind, "error");
  assert.equal(f.pickerCalls(), 0);
});

test("picker cancellation and non-UI discovery do not persist or perform actions", async t => {
  const f = await fixture(t, {pickerKeys:["\x1b"]});
  assert.equal((await resolvePr(f.pi, f.ctx, {interactive:true})).kind, "cancelled");
  f.ctx.hasUI = false;
  assert.equal((await resolvePr(f.pi, f.ctx, {interactive:true})).kind, "ambiguous");
  assert.equal(f.entries.length, 0);
});

test("comments use the explicit PR and include conversation and review feedback", async t => {
  const f = await fixture(t);
  registerComments(f.pi);
  let rendered = "";
  f.ctx.ui.custom = async factory => {
    const component = factory({requestRender() {}}, f.ctx.ui.theme, {matches:()=>false}, ()=>{});
    rendered = component.render(120).join("\n");
    return null;
  };
  await f.command("pr-comments", "43");
  assert.match(rendered, /Standalone feedback/);
  assert.match(rendered, /Review feedback/);
  const call = (await f.calls()).find(c => c.args[1] === "graphql");
  assert.ok(call.args.includes("number=43"));
  assert.ok(call.args.includes("owner=org"));
  assert.equal(f.entries.at(-1).data.url, `${repoUrl}/pull/43`);
});

test("comments extension alone provides PR selection and uses it without a statusline", async t => {
  const f = await fixture(t);
  registerComments(f.pi);
  await f.command("pr-select", "43");
  t.mock.method(f.ctx.ui, "custom", async () => null, {times:1});
  await f.command("pr-comments");
  const calls = await f.calls();
  assert.ok(calls.some(c => c.args[0] === "api" && c.args.includes("number=43")));
  assert.equal(f.pickerCalls(), 0);
  assert.equal(f.statuses.length, 0);
  await f.command("pr-select", "clear");
  assert.equal(f.entries.at(-1).data.url, null);
  await f.command("pr-select");
  assert.equal(f.pickerCalls(), 1);
  assert.equal(f.entries.at(-1).data.url, `${repoUrl}/pull/42`);
});
