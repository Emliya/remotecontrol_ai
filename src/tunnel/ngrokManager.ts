import { spawn, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { ServerConfig } from '../config';

export interface TunnelStatus {
  active: boolean;
  url?: string;
  error?: string;
}

/**
 * Resolve the ngrok executable. `spawn` without a shell can't resolve the npm
 * `ngrok.cmd` shim on Windows, so prefer the real binary the npm package drops
 * in node_modules. Override with NGROK_PATH; falls back to 'ngrok' on PATH.
 */
function resolveNgrokPath(): string {
  if (process.env.NGROK_PATH) return process.env.NGROK_PATH;
  if (process.platform === 'win32') {
    const candidates = [
      path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'node_modules', 'ngrok', 'bin', 'ngrok.exe'),
      path.join(process.cwd(), 'node_modules', 'ngrok', 'bin', 'ngrok.exe'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return 'ngrok';
}

export class NgrokManager {
  private process: ChildProcess | null = null;
  private config: ServerConfig;
  private status: TunnelStatus = { active: false };

  constructor(config: ServerConfig) {
    this.config = config;
  }

  async start(port: number): Promise<TunnelStatus> {
    if (this.process) {
      return this.status;
    }

    return new Promise((resolve) => {
      try {
        // `--log stdout` makes ngrok emit machine-readable log lines (incl. the
        // public URL) to stdout instead of only rendering the interactive TUI.
        this.process = spawn(
          resolveNgrokPath(),
          ['http', port.toString(), '--log', 'stdout', '--log-format', 'logfmt'],
          { stdio: ['pipe', 'pipe', 'pipe'] }
        );

        let startupOutput = '';

        this.process.stdout?.on('data', (data: Buffer) => {
          const text = data.toString();
          startupOutput += text;

          // Look for an ngrok public URL. Covers legacy (*.ngrok.io) and
          // current free/paid domains (*.ngrok-free.app, *.ngrok.app).
          if (!this.status.url) {
            const match = text.match(
              /https:\/\/[^\s"']+\.ngrok(?:-free)?\.(?:app|dev|io)/
            );
            if (match) {
              this.status = { active: true, url: match[0] };
              console.log(`[Ngrok] Tunnel established: ${this.status.url}`);
              resolve(this.status);
            }
          }
        });

        this.process.stderr?.on('data', (data: Buffer) => {
          console.log(`[Ngrok] stderr: ${data.toString()}`);
        });

        // Fallback: poll ngrok's local API for the public URL. This is more
        // reliable than scraping stdout across ngrok versions. Cleared on
        // success, on process exit/error, and at the deadline — whichever
        // comes first — so it never outlives the process.
        const deadline = Date.now() + 10000;
        const poll = setInterval(async () => {
          if (this.status.url) {
            clearInterval(poll);
            return;
          }
          const url = await this.fetchUrlFromApi();
          if (url) {
            clearInterval(poll);
            this.status = { active: true, url };
            console.log(`[Ngrok] Tunnel established: ${url}`);
            resolve(this.status);
          } else if (Date.now() > deadline) {
            clearInterval(poll);
            this.status = { active: false, error: 'Startup timeout' };
            resolve(this.status);
          }
        }, 500);

        this.process.on('exit', (code) => {
          console.log(`[Ngrok] exited with code ${code}`);
          clearInterval(poll);
          this.process = null;
          if (!this.status.url) {
            this.status = { active: false, error: `Exited with code ${code}` };
            resolve(this.status);
          } else {
            this.status = { active: false, error: `Exited with code ${code}` };
          }
        });

        this.process.on('error', (err) => {
          console.error(`[Ngrok] error: ${err.message}`);
          clearInterval(poll);
          this.status = { active: false, error: err.message };
          resolve(this.status);
        });

      } catch (err: any) {
        this.status = { active: false, error: err.message };
        resolve(this.status);
      }
    });
  }

  async stop(): Promise<void> {
    if (this.process) {
      this.process.kill();
      this.process = null;
      this.status = { active: false };
    }
  }

  getStatus(): TunnelStatus {
    return this.status;
  }

  /** Query ngrok's local agent API for the active https public URL. */
  private async fetchUrlFromApi(): Promise<string | undefined> {
    try {
      const res = await fetch('http://127.0.0.1:4040/api/tunnels');
      if (!res.ok) return undefined;
      const data: any = await res.json();
      const tunnel = (data.tunnels || []).find((t: any) =>
        (t.public_url || '').startsWith('https://')
      );
      return tunnel?.public_url;
    } catch {
      return undefined;
    }
  }
}