// SUDO_ASKPASS helper. sudo runs this when it needs a password and has no tty.
// Sends the prompt and the calling sudo command line to the pi-sudo extension
// over a unix socket and prints whatever password comes back.
const net = require("node:net");
const fs = require("node:fs");

const socketPath = process.env.PI_SUDO_SOCKET;
if (!socketPath) {
  process.stderr.write("pi-sudo: PI_SUDO_SOCKET is not set\n");
  process.exit(1);
}

function parentCommandLine() {
  try {
    return fs.readFileSync(`/proc/${process.ppid}/cmdline`).toString("utf8").split("\0").filter(Boolean).join(" ");
  } catch {
    return "";
  }
}

const request = {
  prompt: process.argv[2] ?? "",
  command: parentCommandLine(),
  cwd: process.cwd(),
};

const socket = net.createConnection(socketPath);
let response = "";
socket.on("connect", () => socket.end(JSON.stringify(request)));
socket.on("data", (chunk) => (response += chunk.toString("utf8")));
socket.on("end", () => {
  if (response.length === 0) {
    process.stderr.write("pi-sudo: denied\n");
    process.exit(1);
  }
  process.stdout.write(response);
  process.exit(0);
});
socket.on("error", (err) => {
  process.stderr.write(`pi-sudo: ${err.message}\n`);
  process.exit(1);
});
