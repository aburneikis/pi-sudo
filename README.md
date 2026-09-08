# pi-sudo

Approve and authenticate `sudo` commands that the agent runs through the bash tool, from inside the pi TUI.

## How it works

The bash tool spawns commands without a tty, so `sudo` cannot read a password from the terminal. When `SUDO_ASKPASS` is set and no tty is present, sudo runs that helper program instead.

1. On session start the extension creates a private temp dir with a unix socket and a tiny askpass wrapper, and sets `SUDO_ASKPASS` and `PI_SUDO_SOCKET` in pi's environment. Every bash tool call inherits them.
2. When `sudo` needs a password it runs `askpass.cjs`, which reads the calling sudo command line from `/proc/<ppid>/cmdline` and sends it, the prompt and the cwd to the socket.
3. The extension shows a dialog with the exact sudo command and a masked password field. Enter approves, Esc denies.
4. The password is returned to sudo. Nothing is written to disk, and the bash tool is not replaced or the command rewritten, so this coexists with other extensions that hook `tool_call` or bash.

The password is cached in memory for `PI_SUDO_CACHE_MINUTES` (default 15). While cached, each sudo call still shows an Approve / Deny / Forget prompt with the command. If sudo rejects a cached password and retries, the cache is dropped and the dialog asks again.

Without a UI (`-p`, json mode) every sudo password request is denied.

## Install

Add to `~/.pi/agent/settings.json`:

```json
{ "packages": ["../../Code/pi-sudo"] }
```

## Commands

- `/sudo-forget` drop the cached password.

## Environment

- `PI_SUDO_CACHE_MINUTES` cache lifetime in minutes, `0` disables caching.

## Notes

- Linux only for command display (`/proc`). On other systems the dialog falls back to the sudo prompt text.
- Commands that already have a sudo timestamp (for example `sudo -n`) do not need a password and do not trigger the dialog.
