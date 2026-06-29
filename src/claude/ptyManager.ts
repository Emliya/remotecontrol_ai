import { spawn, ChildProcess } from 'child_process';
import { EventEmitter } from 'events';
import { ServerConfig } from '../config';

export interface PtySession {
  id: string;
  proc: ChildProcess;
  childPid?: number;
  sessionId?: string;
  projectPath?: string;
}

export interface RunPrintOptions {
  message: string;
  sessionId?: string;
  projectPath?: string;
}

export interface RunPrintResult {
  ptyId: string;
  /** Resolves with the Claude session_id once the `system/init` event arrives. */
  sessionId: Promise<string | undefined>;
}

/**
 * Drives the Claude Code CLI in headless print mode. Each call to `runPrint`
 * spawns a fresh `claude --print --output-format stream-json` process for one
 * conversation turn and streams its NDJSON events out as `stream-event`.
 *
 * Multi-turn continuity is preserved with `--resume <sessionId>`; the prompt
 * cache is reused across these short-lived processes within its TTL, so this is
 * cost-equivalent to a long-lived interactive process for active chats.
 *
 * (The class keeps the name PtyManager and its EventEmitter surface for
 * compatibility with existing wiring/tests, though it no longer uses a PTY.)
 */
export class PtyManager extends EventEmitter {
  private sessions: Map<string, PtySession> = new Map();
  private sessionIdToPtyId: Map<string, string> = new Map();
  private config: ServerConfig;

  constructor(config: ServerConfig) {
    super();
    this.config = config;
  }

  findBySessionId(sessionId: string): string | undefined {
    return this.sessionIdToPtyId.get(sessionId);
  }

  runPrint(opts: RunPrintOptions): RunPrintResult {
    const { message, sessionId, projectPath } = opts;
    const ptyId = `pty-${Date.now()}`;

    const exePath = this.config.claude.cliPath;
    const mode = this.config.claude.permissionMode;

    const args: string[] = [
      '--print',
      '--output-format',
      'stream-json',
      '--verbose',
      '--include-partial-messages',
      '--permission-mode',
      mode,
    ];
    if (sessionId) {
      // --resume attaches to an existing session. --session-id is avoided
      // because it trips an internal "already in use" busy check.
      // Guard the value: it's concatenated by the shell when cliPath is a
      // .cmd shim, so reject anything that isn't a plain session token.
      if (!/^[A-Za-z0-9_-]+$/.test(sessionId)) {
        throw new Error(`Invalid sessionId: ${sessionId}`);
      }
      args.push('--resume', sessionId);
    }

    console.log(
      `[PTY] runPrint ptyId=${ptyId}, cwd=${projectPath || process.cwd()}, ` +
        `sessionId=${sessionId || 'new'}, mode=${mode}`
    );

    const env: Record<string, string> = {
      ...process.env,
      CLAUDE_CONFIG_DIR: this.config.claude.configDir,
    };

    // .cmd/.bat shims must be run through the shell on Windows.
    const useShell = /\.(cmd|bat)$/i.test(exePath);
    const proc = spawn(exePath, args, {
      cwd: projectPath || process.cwd(),
      env,
      shell: useShell,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const session: PtySession = {
      id: ptyId,
      proc,
      childPid: proc.pid,
      sessionId,
      projectPath,
    };
    this.sessions.set(ptyId, session);
    if (sessionId) {
      this.sessionIdToPtyId.set(sessionId, ptyId);
    }

    // Resolve the session id as soon as the init event surfaces it.
    let resolveSessionId: (id: string | undefined) => void;
    const sessionIdPromise = new Promise<string | undefined>((resolve) => {
      resolveSessionId = resolve;
    });
    let sessionIdResolved = false;
    const settleSessionId = (id: string | undefined) => {
      if (sessionIdResolved) return;
      sessionIdResolved = true;
      resolveSessionId(id);
    };

    // Feed the user message via stdin (avoids arg-length / escaping limits).
    proc.stdin?.write(message, 'utf8');
    proc.stdin?.end();

    // setEncoding('utf8') makes the stream decode with a StringDecoder, which
    // buffers partial multi-byte sequences across chunk boundaries. Without it,
    // a UTF-8 char (e.g. a 3-byte CJK char) split between two reads would be
    // corrupted into mojibake.
    proc.stdout?.setEncoding('utf8');

    // NDJSON line buffering: stdout chunks may split a JSON line across reads.
    let buffer = '';
    proc.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        this.handleLine(ptyId, session, line, settleSessionId);
      }
    });

    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (text: string) => {
      console.log(`[PTY ${ptyId}] stderr: ${text}`);
      if (text.includes('already in use')) {
        this.emit('session-busy', ptyId, sessionId);
      }
    });

    proc.on('error', (err) => {
      console.error(`[PTY ${ptyId}] spawn error: ${err.message}`);
      // NB: not 'error' — EventEmitter's reserved 'error' event throws when
      // there is no listener. Surface a synthetic result so the turn ends.
      this.emit('stream-event', ptyId, {
        type: 'result',
        subtype: 'error',
        is_error: true,
        result: `Failed to start Claude CLI: ${err.message}`,
      });
      settleSessionId(sessionId);
      this.emit('exit', ptyId, -1);
      this.cleanup(ptyId, sessionId);
    });

    proc.on('close', (code) => {
      // Flush any trailing line without a newline.
      const last = buffer.trim();
      if (last) this.handleLine(ptyId, session, last, settleSessionId);
      buffer = '';

      console.log(`[PTY ${ptyId}] closed with code ${code}`);
      settleSessionId(session.sessionId || sessionId);
      this.emit('exit', ptyId, code ?? 0);
      this.cleanup(ptyId, sessionId);
    });

    return { ptyId, sessionId: sessionIdPromise };
  }

  private handleLine(
    ptyId: string,
    session: PtySession,
    line: string,
    settleSessionId: (id: string | undefined) => void
  ): void {
    let event: any;
    try {
      event = JSON.parse(line);
    } catch {
      // Non-JSON line (rare: a stray log). Surface for debugging only.
      console.log(`[PTY ${ptyId}] non-json: ${line.slice(0, 200)}`);
      return;
    }

    if (event?.type === 'system' && event.subtype === 'init' && event.session_id) {
      session.sessionId = event.session_id;
      if (!this.sessionIdToPtyId.has(event.session_id)) {
        this.sessionIdToPtyId.set(event.session_id, ptyId);
      }
      settleSessionId(event.session_id);
    }

    this.emit('stream-event', ptyId, event);
  }

  private cleanup(ptyId: string, sessionId?: string): void {
    if (sessionId && this.sessionIdToPtyId.get(sessionId) === ptyId) {
      this.sessionIdToPtyId.delete(sessionId);
    }
    const session = this.sessions.get(ptyId);
    if (session?.sessionId && this.sessionIdToPtyId.get(session.sessionId) === ptyId) {
      this.sessionIdToPtyId.delete(session.sessionId);
    }
    this.sessions.delete(ptyId);
  }

  async kill(ptyId: string): Promise<void> {
    const session = this.sessions.get(ptyId);
    if (session) {
      session.proc.kill();
      this.cleanup(ptyId, session.sessionId);
    }
  }

  getSession(ptyId: string): PtySession | undefined {
    return this.sessions.get(ptyId);
  }

  listSessions(): string[] {
    return Array.from(this.sessions.keys());
  }
}
