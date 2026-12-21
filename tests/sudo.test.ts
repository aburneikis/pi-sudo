import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import sudoExtension from "../index.ts";

const REAL_SUDO = process.env.PI_SUDO_TEST_REAL === "1";
const PASSWORD = "right";
delete process.env.SUDO_ASKPASS;

if (!REAL_SUDO) {
  const binDir = mkdtempSync(path.join(os.tmpdir(), "pi-sudo-test-"));
  symlinkSync(fileURLToPath(new URL("fake-sudo.sh", import.meta.url)), path.join(binDir, "sudo"));
  process.env.PATH = `${binDir}:${process.env.PATH}`;
  after(() => rmSync(binDir, { recursive: true, force: true }));
}

interface Prompt {
  kind: "password" | "select";
  text: () => string;
  type: (...keys: string[]) => void;
  choose: (choice: string) => void;
  open: boolean;
}

let handlers: Record<string, (event: unknown, ctx: unknown) => unknown>;
let tool: any;
let prompts: Prompt[];
let status: string | undefined;

const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text };
const ui = {
  setStatus: (_key: string, text: string | undefined) => (status = text),
  notify() {},
  custom: (factory: Function) =>
    new Promise((resolve) => {
      const prompt = { kind: "password", open: true } as Prompt;
      const component = factory({ requestRender() {} }, theme, {}, (value: unknown) => {
        prompt.open = false;
        resolve(value);
      });
      prompt.text = () => component.render(200).join("\n");
      prompt.type = (...keys) => keys.forEach((key) => component.handleInput(key));
      prompts.push(prompt);
    }),
  select: (title: string, _choices: string[], { signal }: { signal: AbortSignal }) =>
    new Promise((resolve) => {
      const prompt = { kind: "select", open: true, text: () => title } as Prompt;
      prompt.choose = (choice) => {
        prompt.open = false;
        resolve(choice);
      };
      signal.addEventListener("abort", () => prompt.choose(undefined as never));
      prompts.push(prompt);
    }),
};
const ctx = {
  ui,
  hasUI: true,
  mode: "tui",
  cwd: os.tmpdir(),
  sessionManager: { getSessionId: () => "test", getSessionFile: () => undefined },
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function until<T>(probe: () => T | undefined | false): Promise<T> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const value = probe();
    if (value) return value;
    await sleep(10);
  }
  throw new Error("condition not met in 10s");
}

const nthPrompt = (n: number) => until(() => prompts[n - 1]);
const isRunning = (pattern: string) => spawnSync("pgrep", ["-f", `^${pattern}$`]).status === 0;

let callCount = 0;
function sudo(command: string, options: { timeout?: number; signal?: AbortSignal; onUpdate?: () => void } = {}) {
  const { timeout, signal, onUpdate } = options;
  const id = `call-${++callCount}`;
  const result: Promise<{ text: string; isError: boolean }> = tool
    .execute(id, { command, timeout }, signal, onUpdate, ctx)
    .then(
      (r: any) => ({ text: r.content[0].text, isError: r.isError === true }),
      (error: Error) => ({ text: error.message, isError: true }),
    );
  return Object.assign(result, { id });
}

async function approveFirst(command: string, options = {}) {
  const call = sudo(command, options);
  (await nthPrompt(1)).type(PASSWORD, "\r");
  return call;
}

beforeEach(() => {
  handlers = {};
  prompts = [];
  status = undefined;
  tool = undefined;
  delete process.env.PI_SUDO_CACHE_MINUTES;
  sudoExtension({
    on: (name: string, fn: never) => (handlers[name] = fn),
    registerTool: (definition: unknown) => (tool = definition),
    registerCommand() {},
  } as never);
  handlers.session_start({}, ctx);
});

afterEach(() => handlers.session_shutdown({}, ctx));

test("runs the approved script and returns stdout and stderr without sudo's own output", async () => {
  const call = sudo("echo out; echo err >&2; exit 3");
  const prompt = await nthPrompt(1);
  assert.match(prompt.text(), /command: echo out; echo err >&2; exit 3/);
  prompt.type(PASSWORD, "\r");
  const { text, isError } = await call;
  assert.deepEqual(text.split("\n").slice(0, 2).sort(), ["err", "out"]);
  assert.match(text, /exited with code 3$/);
  assert.doesNotMatch(text, /prompt-|started-/);
  assert.equal(isError, true);
});

test("runs as root", { skip: !REAL_SUDO }, async () => {
  assert.equal((await approveFirst("id -u")).text.trim(), "0");
});

test("the command cannot read the password from stdin", async () => {
  assert.equal((await approveFirst("cat; echo end")).text.trim(), "end");
});

test("escape denies and nothing runs", async () => {
  const call = sudo("echo ran");
  (await nthPrompt(1)).type("\x1b");
  assert.match((await call).text, /user denied/);
});

test("accepts a pasted password and ignores enter on an empty field", async () => {
  const call = sudo("echo ran");
  const prompt = await nthPrompt(1);
  prompt.type("\r");
  assert.equal(prompt.open, true);
  prompt.type(`\x1b[200~${PASSWORD}\x1b[201~`, "\r");
  assert.equal((await call).text.trim(), "ran");
});

test("a rejected password is not cached and is asked again", async () => {
  const call = sudo("echo ran");
  (await nthPrompt(1)).type("wrong", "\r");
  const retry = await nthPrompt(2);
  assert.equal(status, undefined);
  assert.match(retry.text(), /rejected/);
  retry.type(PASSWORD, "\r");
  assert.equal((await call).text.trim(), "ran");
});

test("a cached password still needs approval", async () => {
  await approveFirst("true");
  assert.equal(status, "sudo");
  const approved = sudo("echo ran");
  const approval = await nthPrompt(2);
  assert.equal(approval.kind, "select");
  approval.choose("Approve");
  assert.equal((await approved).text.trim(), "ran");
  const denied = sudo("echo ran");
  (await nthPrompt(3)).choose("Deny");
  assert.match((await denied).text, /user denied/);
});

test("parallel calls ask one at a time", async () => {
  const first = sudo("echo one");
  const second = sudo("echo two");
  const prompt = await nthPrompt(1);
  await sleep(100);
  assert.equal(prompts.length, 1);
  prompt.type("\x1b");
  (await nthPrompt(2)).type(PASSWORD, "\r");
  assert.match((await first).text, /user denied/);
  assert.equal((await second).text.trim(), "two");
});

test("the timeout starts after approval", async () => {
  const call = sudo("echo ran", { timeout: 0.5 });
  const prompt = await nthPrompt(1);
  await sleep(800);
  assert.equal(prompt.open, true);
  prompt.type(PASSWORD, "\r");
  assert.equal((await call).text.trim(), "ran");
});

test("a timeout kills the command and its children", async () => {
  const { text } = await approveFirst("echo before; sleep 4711; echo after", { timeout: 0.5 });
  assert.match(text, /before\s+Command timed out after 0.5 seconds$/);
  await until(() => !isRunning("sleep 4711"));
});

test("abort kills a running command", async () => {
  const abort = new AbortController();
  const call = approveFirst("sleep 4712", { signal: abort.signal });
  await until(() => isRunning("sleep 4712"));
  abort.abort();
  assert.match((await call).text, /aborted/);
  await until(() => !isRunning("sleep 4712"));
});

test("abort closes an open dialog", async () => {
  const abort = new AbortController();
  const call = sudo("echo ran", { signal: abort.signal });
  const prompt = await nthPrompt(1);
  abort.abort();
  assert.match((await call).text, /aborted/);
  assert.equal(prompt.open, false);
});

test("a background process does not keep the call open", async () => {
  const startedAt = Date.now();
  assert.equal((await approveFirst("sleep 5 & echo ran")).text.trim(), "ran");
  assert.ok(Date.now() - startedAt < 4000);
});

test("the displayed time leaves out the wait for approval", async () => {
  const state = {};
  let call: ReturnType<typeof sudo>;
  const context = () => ({ state, toolCallId: call.id, invalidate() {}, durationMs: 60_000, isPartial: false });
  call = sudo("true", { onUpdate: () => call && tool.renderCall({ command: "true" }, theme, context()) });
  const prompt = await nthPrompt(1);
  await sleep(1200);
  assert.equal((state as any).startedAt, undefined);
  const approvedAt = Date.now();
  prompt.type(PASSWORD, "\r");
  await call;
  assert.ok((state as any).startedAt >= approvedAt);
});

test("the cached password expires on its own, and 0 disables the cache", async () => {
  process.env.PI_SUDO_CACHE_MINUTES = "0.005";
  await approveFirst("true");
  assert.equal(status, "sudo");
  await until(() => status === undefined);
  process.env.PI_SUDO_CACHE_MINUTES = "0";
  const call = sudo("true");
  (await nthPrompt(2)).type(PASSWORD, "\r");
  await call;
  assert.equal(status, undefined);
});

test("terminal escapes in the command are shown, not executed", async () => {
  sudo("echo \x1b[2K").catch(() => {});
  const prompt = await nthPrompt(1);
  assert.ok(!prompt.text().includes("\x1b[2K"));
  assert.match(prompt.text(), /\\u\{1b\}\[2K/);
  prompt.type("\x1b");
});

test("sudo in bash is refused with a pointer to the tool", { skip: !REAL_SUDO }, async () => {
  await approveFirst("true");
  const { status: code, stderr } = spawnSync("bash", ["-c", "sudo id"], {
    encoding: "utf8",
    detached: true,
    env: { ...process.env, DISPLAY: ":0" },
  } as never);
  assert.equal(code, 1);
  assert.match(String(stderr), /Use the sudo tool instead/);
});

test("without a UI there is no tool, and shutdown restores the environment", () => {
  handlers.session_shutdown({}, ctx);
  assert.equal(process.env.SUDO_ASKPASS, undefined);
  tool = undefined;
  handlers.session_start({}, { ...ctx, hasUI: false });
  assert.equal(tool, undefined);
  assert.throws(() => execFileSync(process.env.SUDO_ASKPASS!, { stdio: "ignore" }));
});
