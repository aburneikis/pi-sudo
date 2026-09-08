/**
 * pi-sudo: approve and authenticate sudo commands run by the agent.
 *
 * The bash tool spawns without a tty, so sudo cannot read a password from the
 * terminal. When SUDO_ASKPASS is set, sudo runs that helper instead. This
 * extension points SUDO_ASKPASS at askpass.cjs, which sends the request to a
 * unix socket owned by this extension. The extension shows the sudo command
 * in the TUI, asks for approval and a password, and returns the password to
 * sudo. Nothing in the bash tool is replaced or rewritten, so it works with
 * other extensions that hook bash.
 *
 * Environment:
 *   PI_SUDO_CACHE_MINUTES  keep the approved password in memory for this many
 *                          minutes (default 15, 0 disables caching). Each sudo
 *                          command still needs approval.
 *
 * Commands:
 *   /sudo-forget  drop the cached password.
 */

import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI, ExtensionContext, Theme } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { Container, Key, matchesKey, Text } from "@earendil-works/pi-tui";

interface AskpassRequest {
  prompt: string;
  command: string;
  cwd: string;
}

interface CachedPassword {
  password: string;
  expiresAt: number;
}

const RETRY_WINDOW_MS = 3000;
const CACHE_MINUTES = Number(process.env.PI_SUDO_CACHE_MINUTES ?? "15");
const HELPER_SOURCE = path.join(path.dirname(fileURLToPath(import.meta.url)), "askpass.cjs");
const BRACKETED_PASTE_MARKERS = /\x1b\[20[01]~/g;
const SUDO_NON_INTERACTIVE_FLAG = /\bsudo(\s+-[A-Za-z]*)*\s+(-n|--non-interactive)\b\s*/g;

const SYSTEM_PROMPT_NOTE = [
  "sudo works in the bash tool: the user approves each sudo command and enters the password in the pi UI.",
  "Run sudo commands plainly. Never pass -n or --non-interactive to sudo, and never pipe a password into sudo -S.",
].join(" ");

function stripNonInteractiveFlag(command: string): string {
  return command.replace(SUDO_NON_INTERACTIVE_FLAG, (match) => match.replace(/\s+(-n|--non-interactive)\b/, ""));
}

function parseRequest(raw: string): AskpassRequest {
  try {
    const parsed = JSON.parse(raw) as Partial<AskpassRequest>;
    return { prompt: parsed.prompt ?? "", command: parsed.command ?? "", cwd: parsed.cwd ?? "" };
  } catch {
    return { prompt: raw, command: "", cwd: "" };
  }
}

function describe(request: AskpassRequest): string {
  return request.command || request.prompt.trim() || "sudo";
}

function passwordDialog(
  tui: TUI,
  theme: Theme,
  done: (password: string | undefined) => void,
  request: AskpassRequest,
  hint: string | undefined,
) {
  let value = "";
  const container = new Container();
  const border = () => new DynamicBorder((s: string) => theme.fg("accent", s));
  const label = (name: string, text: string) => new Text(theme.fg("muted", `${name}: `) + text, 1, 0);

  container.addChild(border());
  container.addChild(new Text(theme.fg("accent", theme.bold("sudo authorization")), 1, 0));
  container.addChild(label("command", theme.bold(describe(request))));
  if (request.cwd) container.addChild(label("cwd", request.cwd));
  if (hint) container.addChild(new Text(theme.fg("warning", hint), 1, 0));

  const field = new Text("", 1, 0);
  const promptText = request.prompt.trim() || "password:";
  const refresh = () => field.setText(theme.fg("muted", `${promptText} `) + "*".repeat(value.length) + theme.fg("dim", "_"));
  refresh();
  container.addChild(field);
  container.addChild(new Text(theme.fg("dim", "enter approve  esc deny  ctrl+u clear"), 1, 0));
  container.addChild(border());

  return {
    render: (width: number) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data: string) => {
      if (matchesKey(data, Key.enter)) return done(value);
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) return done(undefined);
      if (matchesKey(data, Key.backspace)) {
        value = value.slice(0, -1);
      } else if (matchesKey(data, Key.ctrl("u"))) {
        value = "";
      } else {
        const printable = data.replace(BRACKETED_PASTE_MARKERS, "").replace(/[\x00-\x1f\x7f]/g, "");
        if (!data.startsWith("\x1b")) value += printable;
      }
      refresh();
      tui.requestRender();
    },
  };
}

export default function (pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  let server: net.Server | undefined;
  let runtimeDir: string | undefined;
  let cached: CachedPassword | undefined;
  let lastServed: { command: string; at: number } | undefined;
  let queue: Promise<unknown> = Promise.resolve();

  const updateStatus = () => ctx?.ui.setStatus("pi-sudo", cached ? "sudo cached" : undefined);

  const forget = () => {
    cached = undefined;
    updateStatus();
  };

  const remember = (password: string) => {
    if (CACHE_MINUTES <= 0) return;
    cached = { password, expiresAt: Date.now() + CACHE_MINUTES * 60_000 };
    updateStatus();
  };

  const cachedPassword = (): string | undefined => {
    if (cached && cached.expiresAt <= Date.now()) forget();
    return cached?.password;
  };

  const isRetry = (request: AskpassRequest) =>
    lastServed !== undefined && lastServed.command === request.command && Date.now() - lastServed.at < RETRY_WINDOW_MS;

  async function askPassword(request: AskpassRequest, hint: string | undefined): Promise<string | undefined> {
    if (!ctx) return undefined;
    if (ctx.mode === "tui") {
      return ctx.ui.custom<string | undefined>((tui, theme, _kb, done) => passwordDialog(tui, theme, done, request, hint));
    }
    const title = [`sudo: ${describe(request)}`, hint].filter(Boolean).join("\n");
    return ctx.ui.input(title, "password (input is not masked in this mode)");
  }

  async function authorize(request: AskpassRequest): Promise<string | undefined> {
    if (!ctx?.hasUI) return undefined;

    let hint: string | undefined;
    if (isRetry(request)) {
      forget();
      hint = "previous password was rejected";
    }

    const known = cachedPassword();
    if (known !== undefined) {
      const choice = await ctx.ui.select(`sudo: ${describe(request)}`, ["Approve", "Deny", "Forget cached password"]);
      if (choice === "Approve") return known;
      if (choice !== "Forget cached password") return undefined;
      forget();
    }

    const password = await askPassword(request, hint);
    if (password === undefined) return undefined;
    remember(password);
    return password;
  }

  function serialized(request: AskpassRequest, isAlive: () => boolean): Promise<string | undefined> {
    const next = queue.then(() => (isAlive() ? authorize(request) : undefined));
    queue = next.catch(() => undefined);
    return next;
  }

  function startServer() {
    if (server) return;
    runtimeDir = mkdtempSync(path.join(os.tmpdir(), "pi-sudo-"));
    const socketPath = path.join(runtimeDir, "sock");
    const helperPath = path.join(runtimeDir, "askpass");
    writeFileSync(helperPath, `#!/bin/sh\nexec "${process.execPath}" "${HELPER_SOURCE}" "$@"\n`);
    chmodSync(helperPath, 0o700);

    server = net.createServer({ allowHalfOpen: true }, (socket) => {
      let raw = "";
      let alive = true;
      socket.on("close", () => {
        alive = false;
      });
      socket.on("data", (chunk) => {
        raw += chunk.toString("utf8");
      });
      socket.on("error", () => socket.destroy());
      socket.on("end", async () => {
        const request = parseRequest(raw);
        const password = await serialized(request, () => alive);
        if (password !== undefined) lastServed = { command: request.command, at: Date.now() };
        socket.end(password === undefined ? "" : `${password}\n`);
      });
    });
    server.listen(socketPath);

    process.env.SUDO_ASKPASS = helperPath;
    process.env.PI_SUDO_SOCKET = socketPath;
  }

  function stopServer() {
    server?.close();
    server = undefined;
    if (runtimeDir) rmSync(runtimeDir, { recursive: true, force: true });
    runtimeDir = undefined;
    delete process.env.SUDO_ASKPASS;
    delete process.env.PI_SUDO_SOCKET;
  }

  pi.on("session_start", (_event, context) => {
    ctx = context;
    if (context.hasUI) startServer();
  });

  pi.on("tool_call", (event, context) => {
    ctx = context;
    if (event.toolName !== "bash" || typeof event.input.command !== "string") return;
    event.input.command = stripNonInteractiveFlag(event.input.command);
  });

  pi.on("before_agent_start", (event) => {
    if (!server) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${SYSTEM_PROMPT_NOTE}` };
  });

  pi.on("session_shutdown", () => {
    forget();
    stopServer();
  });

  pi.registerCommand("sudo-forget", {
    description: "Drop the cached sudo password",
    handler: async (_args, context) => {
      forget();
      context.ui.notify("sudo password forgotten", "info");
    },
  });
}
