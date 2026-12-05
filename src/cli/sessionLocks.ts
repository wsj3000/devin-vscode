import * as fs from "fs";
import * as path from "path";
import { devinDataDir } from "../settings/configService";

// The Devin CLI guards each session with an advisory lock file at
// `<data dir>/devin/cli/session_locks/<id>.lock`, whose contents are the PID of
// the process that owns it. Resuming a session held by a live process fails
// with "... cannot be resumed because it is currently running.". The CLI never
// cleans these files, so thousands of stale ones accumulate; the mere presence
// of a `.lock` file therefore means nothing, only whether its PID is alive and
// holding it.

// Where the CLI keeps its own state, including `sessions.db`, the store every
// session lives in. Writing to it is the only outward sign the CLI gives that the
// session list has changed, from any process.
export function cliDataDir(): string {
  return path.join(devinDataDir(), "cli");
}

export function sessionLocksDir(): string {
  return path.join(cliDataDir(), "session_locks");
}

export function lockPath(sessionId: string): string {
  return path.join(sessionLocksDir(), `${sessionId}.lock`);
}

// A PID is "alive" if signal 0 succeeds, or fails with EPERM (the process
// exists but is owned by another user). ESRCH means it is gone.
export function isPidAlive(pid: number): boolean {
  if (!pid || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

function readPid(file: string): number | null {
  try {
    const pid = parseInt(fs.readFileSync(file, "utf8").trim(), 10);
    return Number.isFinite(pid) ? pid : null;
  } catch {
    return null;
  }
}

export interface LockOwner {
  locked: boolean; // a live process currently owns the lock
  pid?: number; // the owning PID when locked
}

// Whether a session is currently held by a live process (any process, this one
// or another). Used to decide whether resuming needs a take-over.
export function lockOwner(sessionId: string): LockOwner {
  const pid = readPid(lockPath(sessionId));
  if (pid != null && isPidAlive(pid)) {
    return { locked: true, pid };
  }
  return { locked: false };
}

// Remove a session's lock file (take-over / stale reclaim). Best effort.
export function removeLock(sessionId: string): void {
  try {
    fs.rmSync(lockPath(sessionId), { force: true });
  } catch {
    // already gone / not writable
  }
}

// Whether a lock owner is an agent left behind by a previous window: its parent is
// an extension host that is not this one. Code-server starts a new extension host on
// a browser refresh while the old one lives on for a while, and its agent keeps the
// session locked. Linux only, where the owner's parent is read from /proc.
export function leftoverWindowAgent(pid: number): boolean {
  if (process.platform !== "linux") {
    return false;
  }
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    if (ppid === process.pid) {
      return false;
    }
    return fs.readFileSync(`/proc/${ppid}/cmdline`, "utf8").includes("--type=extensionHost");
  } catch {
    return false;
  }
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ESRCH") {
      throw err;
    }
  }
}

async function waitForExit(pid: number, ms: number): Promise<boolean> {
  for (let waited = 0; waited < ms; waited += 100) {
    if (!isPidAlive(pid)) {
      return true;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return !isPidAlive(pid);
}

// Stop a process: SIGTERM, then SIGKILL if it is still alive after a grace period.
export async function endProcess(pid: number): Promise<void> {
  signal(pid, "SIGTERM");
  if (await waitForExit(pid, 5000)) {
    return;
  }
  signal(pid, "SIGKILL");
  await waitForExit(pid, 2000);
}

// Remove lock files whose owning PID is no longer alive. Returns how many were
// swept. Safe: a dead-PID lock is garbage the CLI would overwrite anyway, and
// a live owner (including EPERM) is left untouched.
export function sweepStaleLocks(log?: (line: string) => void): number {
  const dir = sessionLocksDir();
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return 0; // no locks dir yet
  }
  let removed = 0;
  for (const name of entries) {
    if (!name.endsWith(".lock")) {
      continue;
    }
    const file = path.join(dir, name);
    const pid = readPid(file);
    // Only remove when we can positively read a dead PID; skip unreadable or
    // still-owned locks.
    if (pid != null && !isPidAlive(pid)) {
      try {
        fs.rmSync(file, { force: true });
        removed++;
      } catch {
        // not writable; leave it
      }
    }
  }
  if (removed && log) {
    log(`[locks] swept ${removed} stale session lock(s)`);
  }
  return removed;
}
