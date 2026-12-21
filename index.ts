/**
 * pi-sudo: a sudo tool that runs a command as root after the user approves it and enters the password in the pi UI.
 * sudo inside the bash tool is refused through SUDO_ASKPASS, so the bash tool itself is not touched.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createBashToolDefinition,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_LINES,
  type ExtensionAPI,
  type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { escapeControls, passwordDialog, type PasswordRequest } from "./dialog.ts";
import { runAsRoot } from "./run-as-root.ts";

const DEFAULT_CACHE_MINUTES = 15;
const MAX_TIMER_MS = 2_147_483_647;
const REFUSING_ASKPASS = path.join(path.dirname(fileURLToPath(import.meta.url)), "refuse-askpass.sh");

const DESCRIPTION = [
  "Run a bash script as root. The user approves each call and enters the password in the pi UI.",
  "This is the only way to use sudo: sudo inside the bash tool is refused.",
  "Write the command without sudo, for example `apt-get install -y jq`.",
  "The whole script runs as root in the current working directory, so keep steps that do not need root in the bash tool. Otherwise their files end up owned by root.",
  "There is no terminal or stdin, so use non-interactive flags.",
  "The optional timeout in seconds starts after the user approves.",
  "If the user denies a command, do not retry it: ask how to proceed.",
  `Returns stdout and stderr, truncated to the last ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB. If truncated, the full output is saved to a temp file.`,
].join(" ");

function cacheLifetimeMs(): number {
  const minutes = Number(process.env.PI_SUDO_CACHE_MINUTES ?? DEFAULT_CACHE_MINUTES);
  const valid = Number.isFinite(minutes) ? minutes : DEFAULT_CACHE_MINUTES;
  return Math.min(valid * 60_000, MAX_TIMER_MS);
}

function timeoutMs(seconds: number | undefined): number | undefined {
  if (seconds === undefined) return undefined;
  if (!(seconds > 0 && seconds * 1000 <= MAX_TIMER_MS)) {
    throw new Error(`Invalid timeout: must be between 0 and ${MAX_TIMER_MS / 1000} seconds`);
  }
  return seconds * 1000;
}

export default function (pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  let cachedPassword: string | undefined;
  let cacheExpiry: NodeJS.Timeout | undefined;
  let dialogQueue: Promise<unknown> = Promise.resolve();
  let inheritedAskpass: string | undefined;
  const startTimes = new Map<string, number>();

  const updateStatus = () => ctx?.ui.setStatus("pi-sudo", cachedPassword === undefined ? undefined : "sudo");

  const forget = () => {
    clearTimeout(cacheExpiry);
    cachedPassword = undefined;
    updateStatus();
  };

  const remember = (password: string) => {
    const lifetime = cacheLifetimeMs();
    if (lifetime <= 0 || password === cachedPassword) return;
    clearTimeout(cacheExpiry);
    cachedPassword = password;
    cacheExpiry = setTimeout(forget, lifetime);
    cacheExpiry.unref();
    updateStatus();
  };

  async function askPassword(
    context: ExtensionContext,
    request: PasswordRequest,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const title = `sudo: ${escapeControls(request.command)}`;
    if (context.mode === "tui") {
      return context.ui.custom<string | undefined>(
        (tui, theme, _keybindings, done) => {
          signal.addEventListener("abort", () => done(undefined), { once: true });
          return passwordDialog(tui, theme, done, request);
        },
        { blocked: { kind: "permission", message: title } },
      );
    }
    return context.ui.input(
      [title, request.hint].filter(Boolean).join("\n"),
      "password (input is not masked in this mode)",
      { signal, blockedKind: "permission" },
    );
  }

  /** Resolves to the password to use, or undefined when the user denies the command. */
  async function authorize(
    context: ExtensionContext,
    request: PasswordRequest,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    if (signal.aborted) return undefined;
    if (cachedPassword !== undefined && !request.hint) {
      const known = cachedPassword;
      const choice = await context.ui.select(
        `sudo: ${escapeControls(request.command)}`,
        ["Approve", "Deny", "Forget cached password"],
        { signal, blockedKind: "permission" },
      );
      if (choice === "Approve") return known;
      if (choice !== "Forget cached password") return undefined;
      forget();
    }
    return askPassword(context, request, signal);
  }

  function authorizeInTurn(...args: Parameters<typeof authorize>): Promise<string | undefined> {
    const next = dialogQueue.then(() => authorize(...args));
    dialogQueue = next.catch(() => undefined);
    return next;
  }

  interface ExecOptions {
    onData: (data: Buffer) => void;
    signal?: AbortSignal;
    timeout?: number;
  }

  async function approveAndRun(
    context: ExtensionContext,
    command: string,
    cwd: string,
    { onData, signal: userAbort, timeout }: ExecOptions,
    onStart: () => void,
  ): Promise<{ exitCode: number }> {
    const limit = timeoutMs(timeout);
    const stop = new AbortController();
    const abort = () => stop.abort();
    let deadline: NodeJS.Timeout | undefined;
    let timedOut = false;
    const startClock = () => {
      onStart();
      if (limit === undefined) return;
      deadline = setTimeout(() => {
        timedOut = true;
        abort();
      }, limit);
    };

    userAbort?.addEventListener("abort", abort, { once: true });
    if (userAbort?.aborted) abort();
    try {
      let hint: string | undefined;
      while (true) {
        const password = await authorizeInTurn(context, { command, cwd, hint }, stop.signal);
        if (stop.signal.aborted) throw new Error("aborted");
        if (password === undefined) throw new Error("The user denied this command.");

        const outcome = await runAsRoot(command, { cwd, password, signal: stop.signal, onStart: startClock, onData });
        // The message formats are the ones pi's bash tool expects from its operations.
        if (outcome.kind === "stopped") throw new Error(timedOut ? `timeout:${timeout}` : "aborted");
        if (outcome.kind === "exited") {
          if (outcome.passwordUsed) remember(password);
          return { exitCode: outcome.exitCode };
        }
        if (password === cachedPassword) forget();
        if (outcome.kind === "failed") throw new Error(outcome.message);
        hint = "sudo rejected the password, try again";
      }
    } finally {
      clearTimeout(deadline);
      userAbort?.removeEventListener("abort", abort);
    }
  }

  function registerSudoTool() {
    const bash = createBashToolDefinition(process.cwd());
    const sudo: typeof bash = {
      ...bash,
      promptSnippet: undefined,
      promptGuidelines: undefined,
      name: "sudo",
      label: "sudo",
      description: DESCRIPTION,
      execute: (toolCallId, params, signal, onUpdate, context) => {
        const markStarted = () => {
          startTimes.set(toolCallId, Date.now());
          onUpdate?.({ content: [], details: undefined });
        };
        const rootShell = createBashToolDefinition(context.cwd, {
          operations: {
            exec: (command, cwd, options) => approveAndRun(context, command, cwd, options, markStarted),
          },
        });
        return rootShell.execute(toolCallId, params, signal, onUpdate, context);
      },
      renderCall: (args, theme, context) => {
        context.state.startedAt ??= startTimes.get(context.toolCallId);
        const text = context.lastComponent instanceof Text ? context.lastComponent : new Text("", 0, 0);
        const timeout = args?.timeout ? theme.fg("muted", ` (timeout ${args.timeout}s)`) : "";
        text.setText(theme.fg("toolTitle", theme.bold(`# ${args?.command ?? "..."}`)) + timeout);
        return text;
      },
      renderResult: (result, options, theme, context) =>
        bash.renderResult!(result, options, theme, {
          ...context,
          // pi's own duration includes the time spent waiting for approval.
          durationMs: startTimes.has(context.toolCallId) ? undefined : context.durationMs,
        }),
    };
    pi.registerTool(sudo);
  }

  pi.on("session_start", (_event, context) => {
    ctx = context;
    inheritedAskpass = process.env.SUDO_ASKPASS;
    process.env.SUDO_ASKPASS = REFUSING_ASKPASS;
    if (context.hasUI) registerSudoTool();
  });

  pi.on("session_shutdown", () => {
    forget();
    if (inheritedAskpass === undefined) delete process.env.SUDO_ASKPASS;
    else process.env.SUDO_ASKPASS = inheritedAskpass;
  });

  pi.registerCommand("sudo-forget", {
    description: "Drop the cached sudo password",
    handler: async (_args, context) => {
      forget();
      context.ui.notify("sudo password forgotten", "info");
    },
  });
}
