// Tests for the session lock helpers (src/cli/sessionLocks.ts): recognising an agent a
// previous window left behind, and ending it.

const test = require("node:test");
const assert = require("node:assert");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn } = require("node:child_process");
const esbuild = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "devin-locks-"));

const outfile = path.join(TMP, "sessionLocks.js");
esbuild.buildSync({
  entryPoints: [path.join(ROOT, "src/cli/sessionLocks.ts")],
  outfile,
  bundle: true,
  platform: "node",
  format: "cjs",
  logLevel: "error",
  alias: { vscode: path.join(__dirname, "vscode-stub.js") }
});
const { leftoverWindowAgent, endProcess, isPidAlive } = require(outfile);

const linuxOnly = { skip: process.platform !== "linux" };

// A stand-in for a window's extension host: its argv carries the marker the real one
// has, and it starts a long lived child, the way the host starts `devin acp`.
const HOST_SCRIPT = `
const { spawn } = require("child_process");
const agent = spawn("sleep", ["30"], { stdio: "ignore" });
console.log(agent.pid);
setInterval(() => {}, 1000);
`;

function startHost() {
  const host = spawn(process.execPath, ["-e", HOST_SCRIPT, "--", "--type=extensionHost"], {
    stdio: ["ignore", "pipe", "inherit"]
  });
  return new Promise((resolve) => {
    host.stdout.once("data", (chunk) => resolve({ host, agentPid: Number(String(chunk).trim()) }));
  });
}

test("an agent started by another window's extension host is a leftover", linuxOnly, async () => {
  const { host, agentPid } = await startHost();
  try {
    assert.strictEqual(leftoverWindowAgent(agentPid), true);
    await endProcess(agentPid);
    assert.strictEqual(isPidAlive(agentPid), false);
  } finally {
    host.kill("SIGKILL");
  }
});

test("an agent started by this process is not a leftover", linuxOnly, async () => {
  const child = spawn("sleep", ["30"], { stdio: "ignore" });
  try {
    assert.strictEqual(leftoverWindowAgent(child.pid), false);
  } finally {
    child.kill("SIGKILL");
  }
});

test("a dead process is not a leftover", linuxOnly, async () => {
  const child = spawn("sleep", ["0"], { stdio: "ignore" });
  await new Promise((resolve) => child.once("exit", resolve));
  assert.strictEqual(leftoverWindowAgent(child.pid), false);
});

test.after(() => fs.rmSync(TMP, { recursive: true, force: true }));
