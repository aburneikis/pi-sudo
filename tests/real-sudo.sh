#!/bin/sh
set -e
cd "$(dirname "$0")/.."
docker build -q -t pi-sudo-test - <<'DOCKERFILE'
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y sudo procps
RUN useradd -m tester && echo tester:right | chpasswd
RUN printf 'tester ALL=(ALL) ALL\nDefaults use_pty\n' > /etc/sudoers.d/tester
USER tester
DOCKERFILE
docker run --rm --init -v "$PWD:/src:ro" -v "$(realpath node_modules):/src/node_modules:ro" -w /src \
  -e PI_SUDO_TEST_REAL=1 pi-sudo-test node --test tests/sudo.test.ts
