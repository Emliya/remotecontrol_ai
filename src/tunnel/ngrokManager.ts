import { spawn, ChildProcess } from 'child_process';
import { ServerConfig } from '../config';

export interface TunnelStatus {
  active: boolean;
  url?: string;
  error?: string;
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
        this.process = spawn('ngrok', ['http', port.toString()], {
          stdio: ['pipe', 'pipe', 'pipe'],
        });

        let startupOutput = '';

        this.process.stdout?.on('data', (data: Buffer) => {
          const text = data.toString();
          startupOutput += text;

          // Look for ngrok URL pattern
          const urlPattern = /ngrok\.io/;
          if (urlPattern.test(text) && !this.status.url) {
            // Extract URL from the output
            const lines = text.split('\n');
            for (const line of lines) {
              const match = line.match(/https:\/\/[^\s]+ngrok\.io/);
              if (match) {
                this.status = { active: true, url: match[0] };
                console.log(`[Ngrok] Tunnel established: ${this.status.url}`);
                resolve(this.status);
                break;
              }
            }
          }
        });

        this.process.stderr?.on('data', (data: Buffer) => {
          console.log(`[Ngrok] stderr: ${data.toString()}`);
        });

        this.process.on('exit', (code) => {
          console.log(`[Ngrok] exited with code ${code}`);
          this.process = null;
          this.status = { active: false, error: `Exited with code ${code}` };
        });

        this.process.on('error', (err) => {
          console.error(`[Ngrok] error: ${err.message}`);
          this.status = { active: false, error: err.message };
          resolve(this.status);
        });

        // Timeout after 10 seconds if no URL found
        setTimeout(() => {
          if (!this.status.url) {
            this.status = { active: false, error: 'Startup timeout' };
            resolve(this.status);
          }
        }, 10000);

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
}