import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";

const STDIO_GRACE_MS = 250;

/**
 * Runs as root around the command. pi may not signal root processes, so stdin is the lifeline: when pi closes it
 * (timeout, abort, or pi itself dying), the wrapper kills the command's process group.
 * The marker tells pi that sudo accepted the password. The command only starts once pi answers it.
 */
const ROOT_WRAPPER = `
exec 3<&0 </dev/null
printf %s "$1" >&2
read -r -u 3 _ || exit 1
setsid /bin/bash -c "$2" 3<&- &
command=$!
{ read -r -u 3 _; kill -KILL -- "-$command"; } >/dev/null 2>&1 &
watcher=$!
{ wait "$command"; code=$?; kill "$watcher"; } 2>/dev/null
exit "$code"
`;

export type RootOutcome =
  | { kind: "exited"; exitCode: number; passwordUsed: boolean }
  | { kind: "stopped" }
  | { kind: "rejected" }
  | { kind: "failed"; message: string };

export interface RootOptions {
  cwd: string;
  password: string;
  signal: AbortSignal;
  onStart: () => void;
  onData: (data: Buffer) => void;
}

export function runAsRoot(command: string, options: RootOptions): Promise<RootOutcome> {
  const { cwd, password, signal, onStart, onData } = options;
  const nonce = randomBytes(16).toString("hex");
  const prompt = `prompt-${nonce}`;
  const marker = `started-${nonce}`;

  return new Promise((resolve) => {
    // -k ignores and does not save sudo's own login, so an approval here never unlocks sudo elsewhere.
    const child = spawn(
      "sudo",
      ["-k", "-S", "-p", prompt, "--", "/bin/bash", "-c", ROOT_WRAPPER, "pi-sudo", marker, command],
      { cwd, detached: true, stdio: ["pipe", "pipe", "pipe"] },
    );
    let started = false;
    let sudoOutput = Buffer.alloc(0);
    let promptCount = 0;

    const closeLifeline = () => child.stdin.end();
    const settle = (outcome: RootOutcome) => {
      signal.removeEventListener("abort", closeLifeline);
      child.stdout.destroy();
      child.stderr.destroy();
      closeLifeline();
      resolve(signal.aborted ? { kind: "stopped" } : outcome);
    };

    const readSudoOutput = (data: Buffer) => {
      sudoOutput = Buffer.concat([sudoOutput, data]);
      const prompts = sudoOutput.toString().split(prompt).length - 1;
      if (prompts > promptCount) {
        promptCount = prompts;
        if (prompts === 1) child.stdin.write(`${password}\n`);
        else closeLifeline();
      }
      const markerAt = sudoOutput.indexOf(marker);
      if (markerAt === -1 || signal.aborted) return;
      started = true;
      onStart();
      child.stdin.write("go\n");
    };

    child.stdin.on("error", () => {});
    child.stdout.on("data", onData);
    child.stderr.on("data", (data) => (started ? onData(data) : readSudoOutput(data)));
    child.on("error", (error) => settle({ kind: "failed", message: error.message }));

    const finish = (code: number | null) => {
      if (started) return settle({ kind: "exited", exitCode: code ?? 1, passwordUsed: promptCount > 0 });
      if (promptCount > 1) return settle({ kind: "rejected" });
      const message = sudoOutput.toString().replaceAll(prompt, "").trim();
      settle({ kind: "failed", message: message || `sudo exited with code ${code}` });
    };
    child.on("close", finish);
    // Background processes left by the command can hold the output pipes open forever.
    child.on("exit", (code) => setTimeout(() => finish(code), STDIO_GRACE_MS));

    signal.addEventListener("abort", closeLifeline, { once: true });
    if (signal.aborted) closeLifeline();
  });
}
