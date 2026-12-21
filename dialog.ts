import type { Theme } from "@earendil-works/pi-coding-agent";
import { DynamicBorder } from "@earendil-works/pi-coding-agent";
import type { TUI } from "@earendil-works/pi-tui";
import { Container, decodePrintableKey, Key, matchesKey, Text } from "@earendil-works/pi-tui";

const PASTE_START = "\x1b[200~";
const PASTE_END = "\x1b[201~";

export interface PasswordRequest {
  command: string;
  cwd: string;
  hint?: string;
}

/** Terminal escapes in a command could otherwise redraw the dialog and hide what is being approved. */
export function escapeControls(text: string): string {
  return text.replace(/(?![\n\t])[\p{Cc}\p{Cf}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

function typedText(data: string): string {
  const text = data.startsWith(PASTE_START)
    ? data.replace(PASTE_START, "").replace(PASTE_END, "")
    : (decodePrintableKey(data) ?? (data.startsWith("\x1b") ? "" : data));
  return text.replace(/\p{Cc}/gu, "");
}

export function passwordDialog(
  tui: TUI,
  theme: Theme,
  done: (password: string | undefined) => void,
  { command, cwd, hint }: PasswordRequest,
) {
  let value = "";
  const container = new Container();
  const border = () => new DynamicBorder((s: string) => theme.fg("accent", s));
  const label = (name: string, text: string) => new Text(theme.fg("muted", `${name}: `) + text, 1, 0);

  container.addChild(border());
  container.addChild(new Text(theme.fg("accent", theme.bold("run as root")), 1, 0));
  container.addChild(label("cwd", escapeControls(cwd)));
  container.addChild(label("command", theme.bold(escapeControls(command))));
  if (hint) container.addChild(new Text(theme.fg("warning", hint), 1, 0));

  const field = new Text("", 1, 0);
  const refresh = () =>
    field.setText(theme.fg("muted", "password: ") + "*".repeat([...value].length) + theme.fg("dim", "_"));
  refresh();
  container.addChild(field);
  container.addChild(new Text(theme.fg("dim", "enter approve  esc deny  ctrl+u clear"), 1, 0));
  container.addChild(border());

  return {
    render: (width: number) => container.render(width),
    invalidate: () => container.invalidate(),
    handleInput: (data: string) => {
      if (matchesKey(data, Key.enter)) return value ? done(value) : undefined;
      if (matchesKey(data, Key.escape) || matchesKey(data, Key.ctrl("c"))) return done(undefined);
      if (matchesKey(data, Key.backspace)) {
        value = [...value].slice(0, -1).join("");
      } else if (matchesKey(data, Key.ctrl("u"))) {
        value = "";
      } else {
        value += typedText(data);
      }
      refresh();
      tui.requestRender();
    },
  };
}
