import * as fs from "fs";
import * as path from "path";
import * as net from "net";
import { spawn, ChildProcessWithoutNullStreams } from "child_process";
import { JsonRpcConnection } from "./connection";
import { TerminalManager } from "./terminal";
import { cliCommand } from "../cli/locate";
import { agentLog, agentSocket, privateDirectory, sessionIndex } from "./persistentPaths";
import { readAgentFile, writeAgentFile } from "./agentFiles";
import { HISTORY_LIMIT_BYTES, ReplayHistory } from "./replayHistory";

const MAX_BUFFERED_OUTPUT = 64 * 1024 * 1024;
const MAX_FRAME = 8 * 1024 * 1024;
const STATUS = "_devin.persist/status";
const STOP = "_devin.persist/stop";
const LOG_LIMIT_BYTES = 5 * 1024 * 1024;
const SLOW_REQUEST_MS = 30_000;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
type Peer = { socket: net.Socket; ready: boolean; replaying?: boolean; deferred: string[]; deferredBytes: number };
type Callback = { method: string; params: any; resolve: (value: unknown) => void; reject: (error: Error) => void; peer?: Peer; id?: number };

// One log per daemon, beside its socket. It only ever holds the current file and the
// one before it, so a broker that runs for days cannot fill the disk.
class DaemonLog {
  private size = 0;

  constructor(private readonly file: string) {
    try { this.size = fs.statSync(file).size; } catch { /* no log yet */ }
    this.rotateIfFull();
  }

  write(tag: string, message: string): void {
    const line = `${new Date().toISOString()} [${tag}] ${message}\n`;
    this.rotateIfFull();
    try {
      fs.appendFileSync(this.file, line, { mode: 0o600 });
      this.size += Buffer.byteLength(line);
    } catch { /* a log that cannot be written must not stop the broker */ }
  }

  private rotateIfFull(): void {
    if (this.size <= LOG_LIMIT_BYTES) return;
    try { fs.renameSync(this.file, `${this.file}.1`); } catch { /* nothing to move */ }
    this.size = 0;
  }
}
let daemonLog: DaemonLog | undefined;

const clip = (text: unknown, length = 300): string => String(text).slice(0, length);

class Agent {
  private child: ChildProcessWithoutNullStreams;
  private rpc: JsonRpcConnection;
  private terminals: TerminalManager;
  private owner?: Peer;
  private peers = new Set<Peer>();
  private callbacks = new Set<Callback>();
  private nextCallback = 1_000_000;
  private init?: Promise<any>;
  private initParams = "";
  private sessionId?: string;
  private opened?: any;
  private sessionParams?: any;
  private history = new ReplayHistory();
  private busy = false;
  private stopping = false;
  private terminalIds: string[] = [];

  constructor(private root: string, private key: string, private cli: string, private args: string[], private cwd: string, private log: DaemonLog) {
    const command = cliCommand(cli, ["acp", ...args]);
    this.child = spawn(command.file, command.args, {
      cwd, env: process.env, stdio: ["pipe", "pipe", "pipe"], shell: command.shell,
      detached: process.platform !== "win32", windowsHide: true
    }) as ChildProcessWithoutNullStreams;
    log.write("agent", `spawned pid=${this.child.pid}`);
    this.terminals = new TerminalManager(process.env, cwd, (terminalId, output, exitStatus) => {
      this.publish("_devin.persist/terminalOutput", { sessionId: this.sessionId, terminalId, output, exitStatus });
    });
    this.rpc = new JsonRpcConnection(this.child,
      (method, params) => this.callback(method, params),
      (method, params) => this.publish(method, params));
    let stderr = "";
    this.child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
      let index: number;
      while ((index = stderr.indexOf("\n")) >= 0) {
        const line = stderr.slice(0, index).trim();
        stderr = stderr.slice(index + 1);
        if (line) log.write("agent-stderr", clip(line, 500));
      }
      if (stderr.length > 8192) { log.write("agent-stderr", clip(stderr, 500)); stderr = ""; }
    });
    this.child.on("error", (error) => void this.shutdown(`agent error: ${clip(error.message)}`));
    this.child.on("exit", (code, signal) => void this.shutdown(`agent exited code=${code} signal=${signal}`));
  }

  // Forward one frontend request and log how it went. Only the method, the id the
  // frontend used, the timing and any error go to the log: never the params or result.
  private forward<T>(id: unknown, method: string, params: unknown, timeoutMs?: number): Promise<T> {
    const started = Date.now();
    this.log.write("request", `${method} id=${id} sent`);
    const slow = setTimeout(() => this.log.write("slow", `${method} id=${id} unanswered after ${Date.now() - started}ms`), SLOW_REQUEST_MS);
    slow.unref?.();
    return this.rpc.request<T>(method, params, timeoutMs).then(
      (result) => {
        clearTimeout(slow);
        this.log.write("response", `${method} id=${id} ok in ${Date.now() - started}ms`);
        return result;
      },
      (error: Error & { code?: number }) => {
        clearTimeout(slow);
        this.log.write("response", `${method} id=${id} error in ${Date.now() - started}ms code=${error.code} ${clip(error.message)}`);
        throw error;
      }
    );
  }

  private send(peer: Peer, message: any): void {
    if (peer.socket.destroyed) return;
    if (peer.socket.writableLength > MAX_BUFFERED_OUTPUT + MAX_FRAME) {
      peer.socket.destroy();
      return;
    }
    peer.socket.write(JSON.stringify(message) + "\n");
  }

  private async writeFrame(peer: Peer, frame: string): Promise<void> {
    if (peer.socket.destroyed) throw new Error("Devin background frontend disconnected during replay.");
    if (peer.socket.write(frame)) return;
    await new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        peer.socket.off("drain", drained);
        peer.socket.off("close", closed);
      };
      const drained = () => { cleanup(); resolve(); };
      const closed = () => { cleanup(); reject(new Error("Devin background frontend disconnected during replay.")); };
      peer.socket.once("drain", drained);
      peer.socket.once("close", closed);
    });
  }

  private publish(method: string, params: any): void {
    const message = { jsonrpc: "2.0", method, params };
    if (method === "session/update" && params?.update?.sessionUpdate === "config_option_update" && this.opened) {
      this.opened.configOptions = params.update.configOptions;
    }
    if (method !== "_devin.persist/terminalOutput" && method !== "_devin.persist/turnEnded" && (this.sessionId || method === "session/update")) {
      this.history.append(message);
    }
    if (this.owner?.ready) {
      if (this.owner.replaying) {
        const frame = JSON.stringify(message) + "\n";
        this.owner.deferredBytes += Buffer.byteLength(frame);
        if (this.owner.deferredBytes > MAX_BUFFERED_OUTPUT) this.owner.socket.destroy();
        else this.owner.deferred.push(frame);
      } else this.send(this.owner, message);
    }
  }

  private dispatch(request: Callback): void {
    if (!this.owner?.ready || this.owner.socket.destroyed) return;
    request.peer = this.owner;
    request.id = ++this.nextCallback;
    this.send(this.owner, { jsonrpc: "2.0", id: request.id, method: request.method, params: request.params });
  }

  private async callback(method: string, params: any): Promise<unknown> {
    switch (method) {
      case "terminal/create": {
        const result = this.terminals.create(params);
        this.terminalIds.push(result.terminalId);
        if (this.terminalIds.length > 50) this.terminalIds.shift();
        this.publish("_devin.persist/terminalCreated", { ...params, ...result });
        return result;
      }
      case "terminal/output": return this.terminals.output(params.terminalId);
      case "terminal/wait_for_exit": return this.terminals.waitForExit(params.terminalId);
      case "terminal/kill": this.terminals.kill(params.terminalId); return {};
      case "terminal/release": this.terminals.release(params.terminalId); return {};
      case "fs/read_text_file": return readAgentFile(params, this.cwd);
      case "fs/write_text_file": {
        const edit = await writeAgentFile(params, this.cwd);
        this.publish("_devin.persist/fileChanged", { sessionId: params.sessionId || this.sessionId, ...edit });
        return {};
      }
      case "_cognition.ai/request_diagnostics":
        if (!this.owner?.ready) return { items: [] };
        break;
    }
    return new Promise((resolve, reject) => {
      const request = { method, params, resolve, reject };
      this.callbacks.add(request);
      this.dispatch(request);
    });
  }

  private status(): any {
    return { pid: process.pid, agentPid: this.child.pid, sessionId: this.sessionId,
      busy: this.busy, runningTerminals: this.terminals.hasRunning(),
      pendingRequests: this.callbacks.size, cli: this.cli, cwd: this.cwd, args: this.args,
      awaitingInput: [...this.callbacks].filter((request) => ["session/request_permission", "_session/elicitation", "elicitation/create"].includes(request.method)).length,
      historyEncoding: "deflate-blocks-v1", historyLimitBytes: HISTORY_LIMIT_BYTES, historyBytes: this.history.compressedBytes,
      historyRawBytes: this.history.rawBytes, historyEvents: this.history.events, historyOverflow: this.history.overflow };
  }

  private snapshot(): any {
    return { ...this.opened, _meta: { ...this.opened?._meta, "devin.persist/busy": this.busy } };
  }

  private claim(peer: Peer): void {
    this.owner = peer;
    for (const request of this.callbacks) {
      request.peer = undefined;
      request.id = undefined;
    }
  }

  private async handle(peer: Peer, message: any): Promise<void> {
    const { id, method } = message;
    const params = message.params || {};
    const reply = (result: unknown) => id !== undefined && this.send(peer, { jsonrpc: "2.0", id, result });
    try {
      if (!method) {
        const request = [...this.callbacks].find((r) => r.peer === peer && r.id === id);
        if (request) {
          this.callbacks.delete(request);
          if (message.error) request.reject(new Error(message.error.message || "Client request failed"));
          else request.resolve(message.result);
        }
        return;
      }
      if (method === STATUS) { reply(this.status()); return; }
      if (method === STOP) {
        if (this.owner && this.owner !== peer) throw new Error("The session is controlled by another window.");
        reply({ stopped: true });
        setTimeout(() => void this.shutdown("stop requested by a frontend"), 25);
        return;
      }
      if (method === "initialize") {
        const fingerprint = JSON.stringify(params);
        if (this.init && fingerprint !== this.initParams) throw new Error("Devin background capabilities differ. Finish the old session before changing this setting.");
        if (!this.init) {
          this.initParams = fingerprint;
          this.init = this.forward(id, method, params, 60_000).catch((error) => { this.init = undefined; throw error; });
        }
        const result = await this.init;
        peer.ready = true;
        reply(result);
        return;
      }
      if (!peer.ready) throw new Error("Devin background client is not initialized.");
      if (method === "session/load" && params.sessionId === this.sessionId) {
        if (params.cwd !== this.sessionParams?.cwd || JSON.stringify(params.mcpServers || []) !== JSON.stringify(this.sessionParams?.mcpServers || [])) {
          throw new Error("Reopen this background session in its original workspace with the same MCP configuration.");
        }
        const blocks = this.history.snapshot();
        if (this.history.overflow) throw new Error("Devin background compressed transcript reached its memory limit. The task is still running.");
        this.claim(peer);
        peer.replaying = true;
        try {
          for (const frame of this.history.frames(blocks)) {
            if (this.owner !== peer) throw new Error("This session was opened in another window during replay.");
            await this.writeFrame(peer, frame);
          }
          while (peer.deferred.length) {
            const frames = peer.deferred.splice(0);
            peer.deferredBytes = 0;
            for (const frame of frames) await this.writeFrame(peer, frame);
          }
        } finally {
          peer.replaying = false;
        }
        if (this.owner !== peer) throw new Error("This session was opened in another window during replay.");
        for (const terminalId of this.terminalIds) {
          this.send(peer, { jsonrpc: "2.0", method: "_devin.persist/terminalOutput", params: {
            sessionId: this.sessionId, terminalId, ...this.terminals.output(terminalId)
          } });
        }
        reply(this.snapshot());
        for (const request of this.callbacks) this.dispatch(request);
        return;
      }
      if (this.owner && this.owner !== peer && method !== "session/list") {
        throw new Error("This session is controlled by another window. Reopen it to take control.");
      }
      if ((method === "session/new" || method === "session/load") && !this.sessionId) this.claim(peer);
      if (method === "_devin.persist/skipTerminal") { reply({ skipped: this.terminals.skip(params.terminalId) }); return; }
      if (method === "session/prompt") {
        if (this.busy) throw new Error("The original Devin turn is still running.");
        if (this.history.overflow) throw new Error("Devin background compressed transcript reached its memory limit.");
        this.busy = true;
        for (const content of params.prompt || []) {
          // Saved for replay only. The live webview has already rendered its prompt.
          this.history.append({ jsonrpc: "2.0", method: "session/update", params: {
            sessionId: params.sessionId, update: { sessionUpdate: "user_message_chunk", content }
          } });
        }
      }
      if (id === undefined) { this.rpc.notify(method, params); return; }
      try {
        const result: any = await this.forward(id, method, params,
          method === "session/prompt" ? undefined : method === "session/new" || method === "session/load" ? 180_000 : 30_000);
        if (method === "session/new" || method === "session/load") {
          this.sessionId = result.sessionId || params.sessionId;
          this.log.write("session", `${this.sessionId} opened by ${method}`);
          this.opened = result;
          this.sessionParams = params;
          this.claim(peer);
          const file = sessionIndex(this.root, this.sessionId!);
          const temp = `${file}.${process.pid}.tmp`;
          fs.writeFileSync(temp, JSON.stringify({ sessionId: this.sessionId, key: this.key }), { mode: 0o600 });
          fs.renameSync(temp, file);
        }
        if (method === "session/set_config_option" && this.opened && result?.configOptions) this.opened.configOptions = result.configOptions;
        reply(result);
        if (method === "session/prompt") this.publish("_devin.persist/turnEnded", { sessionId: this.sessionId, ...result });
      } catch (error) {
        if (method === "session/prompt") this.publish("_devin.persist/turnEnded", {
          sessionId: this.sessionId, stopReason: "cancelled", error: error instanceof Error ? error.message : String(error)
        });
        throw error;
      } finally {
        if (method === "session/prompt") this.busy = false;
      }
    } catch (error) {
      if (id !== undefined) this.send(peer, { jsonrpc: "2.0", id,
        error: { code: -32000, message: error instanceof Error ? error.message : String(error) } });
    }
  }

  accept(socket: net.Socket): void {
    const peer: Peer = { socket, ready: false, deferred: [], deferredBytes: 0 };
    this.peers.add(peer);
    this.log.write("client", `connected, ${this.peers.size} attached`);
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (data: string) => {
      buffer += data;
      if (Buffer.byteLength(buffer) > MAX_FRAME && !buffer.includes("\n")) { socket.destroy(); return; }
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index); buffer = buffer.slice(index + 1);
        if (Buffer.byteLength(line) > MAX_FRAME) { socket.destroy(); return; }
        try { void this.handle(peer, JSON.parse(line)); } catch { socket.destroy(); }
      }
    });
    const gone = () => {
      this.peers.delete(peer);
      this.log.write("client", `disconnected, ${this.peers.size} attached`);
      if (this.owner === peer) this.owner = undefined;
      for (const request of this.callbacks) {
        if (request.peer !== peer) continue;
        request.peer = undefined; request.id = undefined;
        if (request.method === "_cognition.ai/request_diagnostics") {
          this.callbacks.delete(request); request.resolve({ items: [] });
        }
      }
    };
    socket.on("end", () => socket.end());
    socket.on("close", gone);
    socket.on("error", () => socket.destroy());
  }

  async shutdown(reason: string): Promise<void> {
    if (this.stopping) return;
    this.stopping = true;
    this.log.write("daemon", `shutting down: ${reason}`);
    if (this.busy && this.sessionId) this.rpc.notify("session/cancel", { sessionId: this.sessionId });
    this.terminals.requestStopAll();
    this.rpc.dispose();
    await sleep(100);
    try { process.kill(-this.child.pid!, "SIGTERM"); } catch { /* already gone */ }
    await sleep(500);
    this.terminals.forceStopAll();
    try { process.kill(-this.child.pid!, "SIGKILL"); } catch { /* already gone */ }
    for (const peer of this.peers) peer.socket.destroy();
    process.exit(0);
  }
}

async function connect(file: string): Promise<net.Socket | undefined> {
  return new Promise((resolve) => {
    const socket = net.connect(file);
    socket.once("connect", () => resolve(socket));
    socket.once("error", () => { socket.destroy(); resolve(undefined); });
  });
}

async function daemon(root: string, key: string, cli: string, args: string[]): Promise<void> {
  privateDirectory(root);
  const lock = path.join(root, `${key}.lock`);
  try {
    const fd = fs.openSync(lock, "wx", 0o600);
    fs.writeFileSync(fd, String(process.pid)); fs.closeSync(fd);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stat = fs.lstatSync(lock);
    if (!stat.isFile() || stat.uid !== process.getuid?.()) throw new Error("Invalid Devin background lock.");
    const pid = Number(fs.readFileSync(lock, "utf8"));
    if (!Number.isInteger(pid) || pid <= 1) throw new Error("Invalid Devin background lock PID.");
    try { process.kill(pid, 0); return; } catch (err) { if ((err as NodeJS.ErrnoException).code !== "ESRCH") throw err; }
    fs.unlinkSync(lock);
    return daemon(root, key, cli, args);
  }
  const log = new DaemonLog(agentLog(root, key));
  daemonLog = log;
  log.write("daemon", `start pid=${process.pid} key=${key} cli=${cli} cwd=${process.cwd()}`);
  const file = agentSocket(root, key);
  fs.rmSync(file, { force: true });
  const agent = new Agent(root, key, cli, args, process.cwd(), log);
  const server = net.createServer((socket) => agent.accept(socket));
  process.on("exit", () => { fs.rmSync(file, { force: true }); fs.rmSync(lock, { force: true }); });
  process.on("SIGTERM", () => void agent.shutdown("SIGTERM"));
  process.on("SIGINT", () => void agent.shutdown("SIGINT"));
  server.on("error", (error) => void agent.shutdown(`server error: ${clip(error.message)}`));
  server.listen(file, () => fs.chmodSync(file, 0o600));
}

async function proxy(root: string, key: string, cli: string, args: string[]): Promise<void> {
  process.stdin.pause();
  const file = agentSocket(root, key);
  const attach = async (): Promise<net.Socket> => {
    let socket = await connect(file);
    if (socket) return socket;
    const child = spawn(process.execPath, [__filename, "daemon", root, key, cli, ...args], {
      cwd: process.cwd(), env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" }, detached: true, stdio: "ignore"
    });
    child.unref();
    for (let i = 0; i < 200 && !socket; i++) { await sleep(50); socket = await connect(file); }
    if (!socket) throw new Error("Devin background agent did not start.");
    return socket;
  };
  const control = (socket: net.Socket, method: string): Promise<any> => new Promise((resolve, reject) => {
    const cleanup = () => { clearTimeout(timer); socket.off("data", onData); socket.off("close", failed); };
    const failed = () => { cleanup(); reject(new Error("Devin background agent did not answer.")); };
    const timer = setTimeout(failed, 5000);
    let data = "";
    const onData = (chunk: Buffer) => {
      data += chunk.toString("utf8");
      if (!data.includes("\n")) return;
      cleanup();
      try { resolve(JSON.parse(data.slice(0, data.indexOf("\n")))); } catch (err) { reject(err); }
    };
    socket.on("data", onData);
    socket.once("close", failed);
    socket.write(JSON.stringify({ jsonrpc: "2.0", id: "hello", method }) + "\n");
  });
  let socket = await attach();
  const result = (await control(socket, STATUS)).result;
  if (!result || result.cwd !== process.cwd() || result.cli !== cli || JSON.stringify(result.args) !== JSON.stringify(args)) {
    socket.destroy(); throw new Error("Devin background command differs. Finish its work before changing the CLI or arguments.");
  }
  // Replace an older cache implementation or limit only while idle and unowned.
  // STOP rejects this request if another window owns the broker.
  if ((!result.historyEncoding || result.historyLimitBytes !== HISTORY_LIMIT_BYTES) && result.sessionId && !result.busy && !result.runningTerminals && !result.pendingRequests) {
    const stopped = await control(socket, STOP);
    if (stopped.result?.stopped) {
      for (let i = 0; i < 100 && !socket.destroyed; i++) await sleep(50);
      if (!socket.destroyed) throw new Error("The idle legacy Devin background agent did not stop.");
      socket = await attach();
    }
  }
  socket.on("error", () => { process.exitCode = 1; process.stdin.destroy(); });
  socket.on("close", () => process.stdin.destroy());
  process.stdin.pipe(socket);
  socket.pipe(process.stdout);
  process.stdin.resume();
}

const [mode, root, key, cli, ...args] = process.argv.slice(2);
if ((mode === "daemon" || mode === "proxy") && root && /^[a-f0-9-]{36}$/.test(key) && cli) {
  void (mode === "daemon" ? daemon(root, key, cli, args) : proxy(root, key, cli, args)).catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    daemonLog?.write("fatal", clip(message));
    console.error(message);
    process.exit(1);
  });
}
