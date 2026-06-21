import * as pty from 'node-pty';
import * as fs from 'fs/promises';
import * as path from 'path';
import { EventEmitter } from 'events';
import { ServerConfig } from '../config';

export interface PtySession {
  id: string;
  pty: pty.IPty;
  childPid?: number;
  sessionId?: string;
  projectPath?: string;
  isResume?: boolean;
}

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

  async spawnInteractive(cwd?: string, sessionId?: string, prompt?: string, persistent = false): Promise<{ ptyId: string; ready: Promise<void> }> {
    // Check if we already have an active PTY for this sessionId
    if (sessionId) {
      const existingPtyId = this.sessionIdToPtyId.get(sessionId);
      if (existingPtyId && this.sessions.has(existingPtyId)) {
        console.log(`[PTY] Reusing existing PTY ${existingPtyId} for sessionId=${sessionId}`);
        const existingSession = this.sessions.get(existingPtyId)!;
        // Return a ready promise that resolves immediately
        const ready = Promise.resolve();
        return { ptyId: existingPtyId, ready };
      }
    }

    const ptyId = `pty-${Date.now()}`;
    console.log(`[PTY] Spawning new PTY, cwd: ${cwd}, sessionId: ${sessionId || 'none'}, prompt: ${prompt ? 'yes' : 'none'}, persistent: ${persistent}`);

    // On Windows, use claude.exe directly
    let exePath: string;
    if (process.platform === 'win32') {
      exePath = 'C:\\Users\\LiZhi\\AppData\\Roaming\\npm\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe';
    } else {
      exePath = this.config.claude.cliPath;
    }

    // Build arguments
    const args: string[] = [];

    if (persistent) {
      // Interactive mode - no --print, Claude stays running waiting for input
      // Note: --include-partial-messages requires --print, so omit it for persistent mode
      args.push('--output-format', 'stream-json', '--verbose');
    } else {
      // Print mode - single request-response, exits after one response
      args.push('--print', '--output-format', 'stream-json', '--verbose', '--include-partial-messages');
    }

    if (sessionId) {
      // Use --resume to attach to existing session
      // --session-id fails with "Session already in use" due to internal busy check
      args.push('--resume', sessionId);
    }

    // For print mode with resume, pass prompt at the end (required by --resume with --print)
    // For interactive mode, we'll send prompt via sendLine after PTY is ready
    if (prompt && !persistent) {
      args.push(prompt);
    }

    const env: Record<string, string> = {
      ...process.env,
      CLAUDE_CONFIG_DIR: this.config.claude.configDir,
    };

    const ptyProcess = pty.spawn(exePath, args, {
      cwd: cwd || process.cwd(),
      env,
      name: 'xterm-256color',
    });

    const session: PtySession = {
      id: ptyId,
      pty: ptyProcess,
      childPid: ptyProcess.pid,
      sessionId,
      projectPath: cwd,
      isResume: !!sessionId,
    };

    this.sessions.set(ptyId, session);
    if (sessionId) {
      this.sessionIdToPtyId.set(sessionId, ptyId);
    }

    // Promise that resolves when PTY is ready, rejects if session is busy
    let resolveReady: () => void;
    let rejectBusy: (reason: string) => void;
    const ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      rejectBusy = reject;
    });

    ptyProcess.onData((data: string) => {
      console.log(`[PTY ${ptyId}] data: ${JSON.stringify(data.substring(0, 200))}`);

      // Check for "Session already in use" error - this means another Claude CLI
      // process has this session locked and we should not try to use it
      if (data.includes('Session ID') && data.includes('already in use')) {
        this.emit('session-busy', ptyId, sessionId);
        rejectBusy('Session is already in use by another process');
        return;
      }

      // Parse stream-json output
      const lines = data.split('\n');
      for (const line of lines) {
        if (!line.trim()) continue;

        // Check if it's a JSON line (stream-json format)
        if (line.startsWith('{')) {
          try {
            const event = JSON.parse(line);
            this.emit('stream-event', ptyId, event);

            // For persistent mode, resolve ready when we receive init event
            if (persistent && event.type === 'system' && event.subtype === 'init') {
              console.log(`[PTY ${ptyId}] Received init event, ready resolved`);
              if (!(session as any)._readyResolved) {
                (session as any)._readyResolved = true;
                resolveReady();
              }
            }
          } catch {
            // Not valid JSON, emit as regular output
            this.emit('output', ptyId, line);
          }
        } else {
          // Non-JSON output (errors, prompts, etc.)
          this.emit('output', ptyId, line);
        }
      }

      // Fallback for persistent mode: if we don't receive init event within timeout,
      // check if the PTY has received any meaningful output (not just ANSI codes)
      // This handles the case where --output-format stream-json doesn't work via PTY
      if (persistent && !(session as any)._readyResolved) {
        // Check if output looks like it could be a prompt (non-ANSI content)
        const hasReadableContent = lines.some(line => {
          if (!line.trim()) return false;
          // If line has any non-ANSI printable characters, consider it as ready signal
          const stripped = this.stripAnsi(line);
          return stripped.length > 0 && /[a-zA-Z0-9]/.test(stripped);
        });

        if (hasReadableContent) {
          console.log(`[PTY ${ptyId}] Detected prompt output, ready resolved (fallback)`);
          (session as any)._readyResolved = true;
          resolveReady();
        }
      }

      // For print mode (non-persistent), resolve ready after 500ms delay
      if (!persistent && !(session as any)._readyResolved) {
        (session as any)._readyResolved = true;
        setTimeout(() => {
          if (!(session as any)._readyResolved) {
            (session as any)._readyResolved = true;
            resolveReady();
          }
        }, 500);
      }

      // Timeout-based fallback for persistent mode: if no init event within 3s, assume ready
      // This handles PTY scenarios where --output-format stream-json doesn't work
      if (persistent && !(session as any)._readyResolved) {
        (session as any)._readyTimeout = setTimeout(() => {
          if (!(session as any)._readyResolved) {
            console.log(`[PTY ${ptyId}] Timeout waiting for init event, resolving ready (fallback)`);
            (session as any)._readyResolved = true;
            resolveReady();
          }
        }, 3000);
      }

    });

    ptyProcess.onExit(async ({ exitCode }) => {
      console.log(`[PTY ${ptyId}] exited with code ${exitCode}`);

      // Clear ready timeout if set
      if ((session as any)._readyTimeout) {
        clearTimeout((session as any)._readyTimeout);
      }

      try {
        this.emit('exit', ptyId, exitCode);
      } catch {
        // Ignore emit errors
      }

      // Clean up Claude CLI session registry file if we have the child PID
      if (session.childPid) {
        try {
          const sessionFile = path.join(this.config.claude.configDir, 'sessions', `${session.childPid}.json`);
          await fs.unlink(sessionFile);
          console.log(`[PTY ${ptyId}] Cleaned up session registry: ${sessionFile}`);
        } catch (err) {
          // File may not exist or already cleaned up - ignore errors
        }
      }

      if (sessionId) {
        this.sessionIdToPtyId.delete(sessionId);
      }
      this.sessions.delete(ptyId);
    });

    return { ptyId, ready };
  }

  async sendInput(ptyId: string, data: string): Promise<void> {
    const session = this.sessions.get(ptyId);
    if (session) {
      session.pty.write(data);
    }
  }

  async sendLine(ptyId: string, data: string): Promise<void> {
    const session = this.sessions.get(ptyId);
    console.log(`[PTY] sendLine called for ${ptyId}, session found: ${!!session}, data: ${JSON.stringify(data)}`);
    if (session) {
      // Wait for initial output to be processed
      await new Promise(resolve => setTimeout(resolve, 1000));
      console.log(`[PTY] Writing to ${ptyId}: ${JSON.stringify(data + '\r')}`);
      session.pty.write(data + '\r');
    } else {
      console.log(`[PTY] Session not found for ${ptyId}`);
    }
  }

  async kill(ptyId: string): Promise<void> {
    const session = this.sessions.get(ptyId);
    if (session) {
      session.pty.kill();
      this.sessions.delete(ptyId);
    }
  }

  getSession(ptyId: string): PtySession | undefined {
    return this.sessions.get(ptyId);
  }

  listSessions(): string[] {
    return Array.from(this.sessions.keys());
  }

  private stripAnsi(text: string): string {
    return text
      .replace(/\x1b\[[0-9;]*[a-zA-Z;=<?>!@]/g, '')
      .replace(/\x1b\[[?][0-9;]*[a-zA-Z]/g, '')
      .replace(/\x1b\[[012]?K/g, '')
      .replace(/\x1b\[1C/g, ' ')
      .replace(/\x1b\[\d+C/g, ' ')
      .replace(/\x1b\][^\x07]*\x07/g, '')
      .replace(/\x1b\]([^\x1b]|\x1b(?!\]))*$/gm, '')
      .replace(/\x1b[cC]/g, '')
      .replace(/\x1b/g, '')
      .replace(/\[\?[0-9;]*[a-zA-Z]/g, '')
      .replace(/\r/g, '')
      .trim();
  }
}