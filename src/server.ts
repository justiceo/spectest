import { spawn, spawnSync } from 'child_process';
import type { HttpRecordingCassette, RecordingDecision, SerializedHttpRequest, SerializedHttpResponse } from './recording-cassette.js';
import { THROTTLE_CONFIG_ENV_VAR, serializeThrottleRules } from './throttle-config.js';
import type { OutboundThrottleRule, RunningServerMode } from './types.js';

interface RecordingServerConfig {
  enabled: boolean;
  preloadPath?: string;
  cassette?: HttpRecordingCassette;
}

interface ThrottleServerConfig {
  enabled: boolean;
  preloadPath?: string;
  rules?: OutboundThrottleRule[];
}

/** How long the server's announcement may trail behind its first health check response. */
const RECORDING_READY_TIMEOUT_MS = 2000;

/** Node ignores BUN_OPTIONS and Bun ignores NODE_OPTIONS, so a preload goes into both. */
function preloadEnv(preloadPaths: string[]): Record<string, string> {
  if (preloadPaths.length === 0) return {};
  const append = (current: string | undefined, flags: string[]) => [current, ...flags].filter(Boolean).join(' ');
  const quote = (text: string) => (/\s/.test(text) ? `"${text}"` : text);
  return {
    NODE_OPTIONS: append(process.env.NODE_OPTIONS, preloadPaths.map((file) => `--import ${quote(file)}`)),
    // One token: with "--preload <path>", `bun run <script>` mistakes the path for its script.
    BUN_OPTIONS: append(process.env.BUN_OPTIONS, preloadPaths.map((file) => quote(`--preload=${file}`))),
  };
}

class Server {
  private serverProcess: ReturnType<typeof spawn> | null = null;
  private startedByHelper = false;
  private serverLogs: Array<{ timestamp: string; type: 'stdout' | 'stderr'; message: string }> = [];
  private buildCommand?: string;
  private startCommand = 'npm run start';
  private serverUrl = 'http://localhost:8080';
  private runningServer: RunningServerMode = 'reuse';
  private serverStartupTimeout = 30000;
  private serverHealthCheckInterval = 250;
  private verbose = false;
  private recording: RecordingServerConfig = { enabled: false };
  private recordingReady = false;
  private unrecordedRequests = new Set<string>();
  private throttle: ThrottleServerConfig = { enabled: false };

  private debug(message: string, details?: Record<string, unknown>): void {
    if (!this.verbose) return;
    const suffix = details ? ` ${JSON.stringify(details)}` : '';
    console.log(`[spectest:server] ${message}${suffix}`);
  }

  setStartCommand(cmd?: string): void {
    if (cmd) this.startCommand = cmd;
  }

  setServerUrl(url?: string): void {
    if (url) this.serverUrl = url;
  }

  setBuildCommand(cmd?: string): void {
    if (cmd) this.buildCommand = cmd;
  }

  setConfig(cfg: {
    startCommand?: string;
    buildCmd?: string;
    serverUrl?: string;
    runningServer?: RunningServerMode;
    serverStartupTimeout?: number;
    serverHealthCheckInterval?: number;
    verbose?: boolean;
    recording?: RecordingServerConfig;
    throttle?: ThrottleServerConfig;
  } = {}): void {
    if (cfg.startCommand) this.setStartCommand(cfg.startCommand);
    if (cfg.buildCmd) this.setBuildCommand(cfg.buildCmd);
    if (cfg.serverUrl) this.setServerUrl(cfg.serverUrl);
    if (cfg.runningServer) this.runningServer = cfg.runningServer;
    if (cfg.serverStartupTimeout) this.serverStartupTimeout = cfg.serverStartupTimeout;
    if (cfg.serverHealthCheckInterval) this.serverHealthCheckInterval = cfg.serverHealthCheckInterval;
    if (cfg.verbose !== undefined) this.verbose = cfg.verbose;
    if (cfg.recording) this.recording = cfg.recording;
    if (cfg.throttle) this.throttle = cfg.throttle;
    this.debug('configured', {
      serverUrl: this.serverUrl,
      startCommand: this.startCommand,
      buildCommand: this.buildCommand || null,
      runningServer: this.runningServer,
      serverStartupTimeout: this.serverStartupTimeout,
      serverHealthCheckInterval: this.serverHealthCheckInterval,
      recordingEnabled: this.recording.enabled,
      recordingPreload: this.recording.preloadPath || null,
      throttleEnabled: this.throttle.enabled,
      throttlePreload: this.throttle.preloadPath || null,
    });
  }

  private handleRecordingMessage(message: any): void {
    if (!this.recording.enabled || !this.recording.cassette) return;

    if (message?.type === 'spectest:recording:ready') {
      this.debug('server announced recording support');
      this.recordingReady = true;
      return;
    }

    if (message?.type === 'spectest:recording:unsupported') {
      const request = message.request as SerializedHttpRequest;
      if (!this.recording.cassette.covers(request)) return;
      // Without the query, which may hold secrets.
      this.unrecordedRequests.add(`${request.method.toUpperCase()} ${request.url.split('?')[0]}`);
      return;
    }

    if (message?.type === 'spectest:recording:request') {
      const request = message.request as SerializedHttpRequest;
      const decision = this.recording.cassette.decide(request);
      this.debug('recording decision', {
        requestId: message.requestId,
        method: request.method,
        url: request.url,
        action: decision.action,
      });
      this.sendRecordingDecision(message.requestId, decision);
      return;
    }

    if (message?.type === 'spectest:recording:response') {
      const request = message.request as SerializedHttpRequest;
      const response = message.response as SerializedHttpResponse;
      this.debug('recording response', {
        requestId: message.requestId,
        method: request.method,
        url: request.url,
        status: response.status,
      });
      this.recording.cassette.record(
        request,
        response
      );
    }
  }

  private sendRecordingDecision(requestId: string, decision: RecordingDecision): void {
    if (!this.serverProcess?.send) {
      this.debug('unable to send recording decision; server IPC unavailable', { requestId });
      return;
    }
    this.serverProcess.send({
      type: 'spectest:recording:decision',
      requestId,
      ...decision,
    });
  }

  private killProcessOnPort(port: string): void {
    try {
      const isWindows = process.platform === 'win32';
      let pids: string[] = [];

      if (isWindows) {
        const { stdout } = spawnSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8' });
        stdout
          .split('\n')
          .forEach((line) => {
            if (line.includes(`:${port}`)) {
              const parts = line.trim().split(/\s+/);
              const pid = parts[parts.length - 1];
              if (pid && pid !== '0') pids.push(pid);
            }
          });

        // Kill found pids using taskkill
        [...new Set(pids)].forEach((pid) => {
          spawnSync('taskkill', ['/PID', pid, '/F', '/T']);
        });
      } else {
        const { stdout } = spawnSync('lsof', ['-ti', `:${port}`], { encoding: 'utf8' });
        pids = stdout.trim().split('\n').filter(Boolean);

        pids.forEach((pid) => {
          try {
            process.kill(parseInt(pid, 10), 'SIGKILL');
          } catch {
            // ignore if unable to kill
          }
        });
      }

      if (pids.length) {
        console.log(`🛑 Killed process(es) on port ${port}: ${pids.join(', ')}`);
      }
    } catch (err: any) {
      console.error(`Failed to kill process on port ${port}:`, err.message);
    }
  }

  async stop(): Promise<void> {
    if (!this.serverProcess || !this.startedByHelper) return;

    const proc = this.serverProcess;
    this.serverProcess = null;
    this.startedByHelper = false;

    if (proc.exitCode === null && proc.signalCode === null) {
      console.log('📋 Stopping server...');
      await new Promise<void>((resolve) => {
        const forceKillTimer = setTimeout(() => {
          console.log('📋 Force killing server...');
          proc.kill('SIGKILL');
        }, 5000);

        proc.once('exit', () => {
          clearTimeout(forceKillTimer);
          resolve();
        });

        proc.kill('SIGTERM');
      });
    }

    // startCommand is often a wrapper like "npm run start", which spawns the
    // real server as a child of its own. Killing the wrapper (especially via
    // SIGKILL, which can never be forwarded) doesn't guarantee the actual
    // server process dies with it, leaving it bound to the port. Confirm the
    // port is actually free, and if not, reap whoever is holding it directly.
    if (await this.isRunning()) {
      const port = new URL(this.serverUrl).port || '8080';
      this.killProcessOnPort(port);
    }
  }

  async isRunning(): Promise<boolean> {
    return (await this.checkHealth()).ready;
  }

  /** Like isRunning(), but also reports why a failed check failed, for diagnostics. */
  private async checkHealth(): Promise<{ ready: boolean; reason?: string }> {
    try {
      this.debug('health check started', { url: this.serverUrl });
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        controller.abort();
      }, 3000);
      const response = await fetch(this.serverUrl, { method: 'HEAD', signal: controller.signal });
      clearTimeout(timeout);
      this.debug('health check completed', { status: response.status });
      const ready = response.status >= 200 && response.status < 500;
      return ready ? { ready: true } : { ready: false, reason: `received status ${response.status}` };
    } catch (error: any) {
      this.debug('health check failed', { message: error.message });
      return { ready: false, reason: error.message };
    }
  }

  private recentLogsTail(limit = 20): string {
    if (this.serverLogs.length === 0) return '';
    const tail = this.serverLogs.slice(-limit);
    const lines = tail.map((entry) => `[${entry.type}] ${entry.message}`).join('\n');
    return `\nRecent server output:\n${lines}`;
  }

  private startupError(message: string): Error {
    return new Error(`${message}${this.recentLogsTail()}`);
  }

  private async waitUntilReady(timeoutMs: number, intervalMs: number): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const startedAt = Date.now();
    let attempts = 0;
    let lastFailureReason = 'no health check attempted yet';
    let lastProgressLog = startedAt;

    let exitedEarly: { code: number | null; signal: string | null } | null = null;
    const onExit = (code: number | null, signal: string | null) => {
      exitedEarly = { code, signal };
    };
    this.serverProcess!.once('exit', onExit);

    try {
      while (Date.now() < deadline) {
        if (exitedEarly) {
          const { code, signal } = exitedEarly as { code: number | null; signal: string | null };
          throw this.startupError(
            `Server process exited (code ${code}, signal ${signal}) ` +
            `before becoming ready, after ${Date.now() - startedAt}ms and ${attempts} health check attempt(s).`
          );
        }
        attempts++;
        const { ready, reason } = await this.checkHealth();
        if (ready) {
          this.debug('server ready', { attempts, elapsedMs: Date.now() - startedAt });
          return;
        }
        lastFailureReason = reason || 'no response';
        if (!this.verbose && Date.now() - lastProgressLog >= 5000) {
          console.log(`⏳ Still waiting for server... (${((Date.now() - startedAt) / 1000).toFixed(1)}s elapsed)`);
          lastProgressLog = Date.now();
        }
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
      }
      throw this.startupError(
        `Server did not become ready within ${timeoutMs}ms (${attempts} health check attempt(s); ` +
        `last failure: ${lastFailureReason}).`
      );
    } finally {
      this.serverProcess!.off('exit', onExit);
    }
  }

  /**
   * Without its preload the server's calls go out unseen: a recording would be
   * empty, and a replay would reach the real services.
   */
  private async waitUntilRecording(): Promise<void> {
    const deadline = Date.now() + RECORDING_READY_TIMEOUT_MS;
    while (!this.recordingReady && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    if (this.recordingReady) return;
    throw this.startupError(
      `HTTP recording is on, but the server started by "${this.startCommand}" never loaded Spectest's recording preload, ` +
      'so its outbound calls would be neither recorded nor replayed. Use a start command that runs the server ' +
      'with Node or Bun directly, such as "node server.js", "bun server.ts" or "bun run start"; "npm run", ' +
      'process managers and containers hide the server from Spectest.'
    );
  }

  async start(): Promise<void> {
    this.debug('start requested', {
      serverUrl: this.serverUrl,
      runningServer: this.runningServer,
      recordingEnabled: this.recording.enabled,
    });
    if (await this.isRunning()) {
      if (this.recording.enabled && this.runningServer === 'reuse') {
        this.debug('recording cannot reuse existing server');
        throw new Error('HTTP recording requires Spectest to start the server; runningServer: "reuse" cannot be used with recording enabled');
      }
      if (this.throttle.enabled && this.runningServer === 'reuse') {
        this.debug('outbound throttling cannot reuse existing server');
        throw new Error('Outbound request throttling requires Spectest to start the server; runningServer: "reuse" cannot be used with outboundThrottle configured');
      }
      if (this.runningServer === 'reuse') {
        console.log(`✅ Using existing server at ${this.serverUrl}`);
        this.startedByHelper = false;
        return Promise.resolve();
      }
      if (this.runningServer === 'fail') {
        throw new Error('Server already running');
      }
      if (this.runningServer === 'kill') {
        const port = new URL(this.serverUrl).port || '8080';
        this.killProcessOnPort(port);
      }
    }

    return new Promise((resolve, reject) => {
      const startServer = () => {
        console.log('✅ Starting server...');
        this.startedByHelper = true;
        const [cmd, ...args] = this.startCommand.split(' ');
        const preloads = preloadEnv(
          [this.recording, this.throttle]
            .filter((feature) => feature.enabled && feature.preloadPath)
            .map((feature) => feature.preloadPath!)
        );
        this.recordingReady = false;
        this.debug('spawning server process', {
          command: cmd,
          args,
          recordingEnabled: this.recording.enabled,
          throttleEnabled: this.throttle.enabled,
          preloads,
        });
        this.serverProcess = spawn(cmd, args, {
          stdio: this.recording.enabled ? ['ignore', 'pipe', 'pipe', 'ipc'] : 'pipe',
          env: {
            ...process.env,
            PORT: '8080',
            ...preloads,
            ...(this.throttle.enabled && this.throttle.rules?.length
              ? { [THROTTLE_CONFIG_ENV_VAR]: serializeThrottleRules(this.throttle.rules) }
              : {}),
          },
        });

        if (this.recording.enabled) {
          this.debug('recording IPC listener attached');
          this.serverProcess.on('message', (message) => this.handleRecordingMessage(message));
        }

        this.serverProcess.stdout.on('data', (data: Buffer) => {
          const logLine = data.toString();
          this.serverLogs.push({ timestamp: new Date().toISOString(), type: 'stdout', message: logLine.trim() });
        });

        this.serverProcess.stderr.on('data', (data: Buffer) => {
          const logLine = data.toString();
          this.serverLogs.push({ timestamp: new Date().toISOString(), type: 'stderr', message: logLine.trim() });
        });

        this.serverProcess.on('close', (code) => {
          console.log(`🛑 Server process exited with code ${code}. Logs:\n${JSON.stringify(this.serverLogs, null, 2)}`);
        });

        // Wait for server to be ready
        (async () => {
          try {
            await this.waitUntilReady(this.serverStartupTimeout, this.serverHealthCheckInterval);
            if (this.recording.enabled) await this.waitUntilRecording();
            console.log('✅ Server is ready');
            resolve();
          } catch (error: any) {
            console.error(`Server startup failed: ${error.message}`);
            await this.stop();
            reject(new Error(`Server startup failed: ${error.message}`));
          }
        })();
      };

      if (this.buildCommand) {
        console.log('🏗️  Building server...');
        const [cmd, ...args] = this.buildCommand.split(' ');
        const buildProcess = spawn(cmd, args, { stdio: 'pipe' });

        buildProcess.on('close', (buildCode) => {
          if (buildCode !== 0) {
            reject(new Error(`Build failed with code ${buildCode}`));
            return;
          }
          console.log('✅ Build completed, starting server...');
          startServer();
        });
      } else {
        startServer();
      }
    });
  }

  /** Requests the server made in a way that recording cannot see into. */
  getUnrecordedRequests(): string[] {
    return [...this.unrecordedRequests];
  }

  getLogs() {
    return this.serverLogs;
  }
}

export default Server;
