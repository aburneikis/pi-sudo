# pi-sudo

Gives the agent a `sudo` tool. You approve each command and enter the password inside the pi TUI.

## How it works

1. The agent calls `sudo` with a script and an optional timeout. The dialog shows the exact script and a masked password field. Enter approves, Esc denies.
2. The script runs as root through the real `sudo`, in one call: one approval covers exactly what the dialog showed.
3. The timeout and the `Elapsed` / `Took` time start once sudo has accepted the password, so they leave out the time spent waiting for you.
4. On a timeout or Esc, or if pi dies, the script is killed. pi may not signal root processes itself, so a small root wrapper does it when pi closes its stdin.

sudo's own login cache is neither used nor updated (`sudo -k`), so an approval never unlocks sudo anywhere else.

A password that sudo accepted is kept in memory for `PI_SUDO_CACHE_MINUTES` (default 15). While it is cached, each command still shows an Approve / Deny / Forget prompt. Nothing is written to disk.

## sudo inside bash

The bash tool is not replaced and its commands are not inspected or changed. pi-sudo sets `SUDO_ASKPASS`, in pi's own environment only, to a script that refuses and points the agent to the `sudo` tool. sudo runs it when it needs a password and has no terminal, so this also covers sudo calls inside scripts, and text that only mentions sudo is never blocked.

- sudo that needs no password (`NOPASSWD`, or a login sudo still remembers) is not refused.
- sudo only runs the script when `DISPLAY` is set. Without it (for example over ssh) sudo in bash still fails, with sudo's own error instead of the pointer to the tool. The same goes for `sudo -n`.
- `!sudo ...` typed by you in pi is refused too. Use a normal terminal.
- Scripts that call sudo themselves have to run completely through the `sudo` tool. Tools that refuse to run as root, such as `yay`, do not work.

Without a UI (`-p`, json mode, most subagents) the `sudo` tool does not exist and sudo in bash is refused.

## Known limitations

This is a confirmation step, not a sandbox: the agent runs as your user.

- While a password is cached, the prompt opens with Approve already selected. If it appears while you are typing, pressing Enter approves the command. Set `PI_SUDO_CACHE_MINUTES=0` to require the password every time.
- `sudo` is looked up through `PATH`. If a directory you can write to, such as `~/.local/bin`, comes before the real sudo, anything running as your user, including the agent, can put a fake `sudo` there and capture your password. Check with `type -a sudo`.

## Install

```
pi install git:github.com/aburneikis/pi-sudo
```

`pi remove git:github.com/aburneikis/pi-sudo` removes everything: pi-sudo changes no other files or settings. Linux only.

## Commands

- `/sudo-forget` drop the cached password.

## Environment

- `PI_SUDO_CACHE_MINUTES` cache lifetime in minutes, `0` disables caching.

## Tests

```
npm install
npm test                  # fake sudo, no root needed
npm run test:real-sudo    # the same tests against real sudo in a Docker container
```
