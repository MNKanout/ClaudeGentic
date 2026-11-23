// Minimal JSON-RPC 2.0 over stdio client for Antigravity ACP (`agy acp`).
import { type ChildProcess, spawn } from 'node:child_process';
import { createInterface, type Interface as Readline } from 'node:readline';

export type SpawnFn = typeof spawn;

export class AcpRpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

type PendingRequest = {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
};

export type AcpClientOptions = {
  binary: string;
  args: string[];
  env: Record<string, string>;
  cwd?: string;
  spawnFn?: SpawnFn;
  onNotification?: (method: string, params: unknown) => void;
  onRequest?: (method: string, params: unknown) => Promise<unknown> | unknown;
  onExit?: (err?: Error) => void;
};

const KILL_GRACE_MS = 1500;

export class AcpClient {
  private child: ChildProcess;
  private rl?: Readline;
  private nextId = 1;
  private pending = new Map<number, PendingRequest>();
  private stderrLines: string[] = [];
  private closed = false;
  private exited = false;
  private killTimer?: ReturnType<typeof setTimeout>;

  constructor(private opts: AcpClientOptions) {
    const doSpawn = opts.spawnFn ?? spawn;
    this.child = doSpawn(opts.binary, opts.args, {
      cwd: opts.cwd,
      env: opts.env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.child.stderr?.setEncoding('utf8');
    this.child.stderr?.on('data', (chunk: string) => {
      for (const line of chunk.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        this.stderrLines.push(trimmed);
        if (this.stderrLines.length > 20) this.stderrLines.shift();
      }
    });

    if (this.child.stdout) {
      this.rl = createInterface({ input: this.child.stdout });
      this.rl.on('line', (line) => this.handleLine(line));
    }

    this.child.on('error', (err) => {
      this.finish(err instanceof Error ? err : new Error(String(err)));
    });

    this.child.on('exit', (code, signal) => {
      const detail = this.stderrLines.slice(-3).join(' | ');
      const suffix = detail ? `: ${detail}` : '';
      const err =
        this.closed || code === 0
          ? undefined
          : new Error(
              `Antigravity exited (${signal ?? `code ${code ?? 'unknown'}`})${suffix}`,
            );
      this.finish(err);
    });
  }

  request<T = unknown>(
    method: string,
    params?: unknown,
    timeoutMs = 30_000,
  ): Promise<T> {
    if (this.closed || this.exited) {
      return Promise.reject(new Error('ACP session is closed'));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (!this.pending.delete(id)) return;
              reject(new Error(`ACP request timed out: ${method}`));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timer,
      });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closed || this.exited) return;
    this.write({ jsonrpc: '2.0', method, params });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectPending(new Error('ACP session closed'));
    this.rl?.close();
    try {
      this.child.stdin?.end();
    } catch {
      // already closed
    }
    if (!this.exited) {
      try {
        this.child.kill('SIGTERM');
      } catch {
        // ignore
      }
      this.killTimer = setTimeout(() => {
        if (!this.exited) {
          try {
            this.child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
      }, KILL_GRACE_MS);
      this.killTimer.unref?.();
    }
  }

  private write(payload: Record<string, unknown>): void {
    try {
      if (this.child.stdin?.writable) {
        this.child.stdin.write(`${JSON.stringify(payload)}\n`);
      }
    } catch {
      // ignore broken pipe; exit handler cleans up
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // Response to one of our requests.
    if (typeof msg.id === 'number' && !('method' in msg)) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      this.pending.delete(msg.id);
      if (entry.timer) clearTimeout(entry.timer);
      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as Record<string, unknown>;
        entry.reject(
          new AcpRpcError(
            typeof err.message === 'string' ? err.message : 'ACP error',
            typeof err.code === 'number' ? err.code : undefined,
            err.data,
          ),
        );
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    // Incoming request from server (e.g. session/request_permission).
    if (msg.id !== undefined && typeof msg.method === 'string') {
      const id = msg.id;
      const method = msg.method;
      const params = msg.params;
      void Promise.resolve()
        .then(() => {
          if (!this.opts.onRequest) {
            throw new AcpRpcError(`Unsupported request: ${method}`, -32601);
          }
          return this.opts.onRequest(method, params);
        })
        .then(
          (result) => {
            if (!this.closed && !this.exited) {
              this.write({ jsonrpc: '2.0', id, result: result ?? {} });
            }
          },
          (err: unknown) => {
            if (!this.closed && !this.exited) {
              this.write({
                jsonrpc: '2.0',
                id,
                error: {
                  code:
                    err instanceof AcpRpcError && err.code ? err.code : -32603,
                  message: err instanceof Error ? err.message : String(err),
                },
              });
            }
          },
        );
      return;
    }

    // Notification from server.
    if (typeof msg.method === 'string') {
      this.opts.onNotification?.(msg.method, msg.params);
    }
  }

  private rejectPending(err: Error): void {
    for (const [id, entry] of this.pending) {
      this.pending.delete(id);
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(err);
    }
  }

  private finish(err?: Error): void {
    if (this.exited) return;
    this.exited = true;
    if (this.killTimer) clearTimeout(this.killTimer);
    this.rl?.close();
    this.rejectPending(err ?? new Error('ACP session ended'));
    this.opts.onExit?.(err);
  }
}
