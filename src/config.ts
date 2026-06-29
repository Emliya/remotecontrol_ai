import path from 'path';
import os from 'os';
import fs from 'fs';

export interface ServerConfig {
  port: number;
  host: string;
  auth: {
    type: 'token' | 'password';
    token?: string;
    username?: string;
    passwordHash?: string;
  };
  claude: {
    cliPath: string;
    configDir: string;
    projectsDir: string;
    historyFile: string;
    /** Passed to `claude --permission-mode` for headless print-mode turns. */
    permissionMode: PermissionMode;
  };
}

export type PermissionMode =
  | 'acceptEdits'
  | 'auto'
  | 'bypassPermissions'
  | 'default'
  | 'dontAsk'
  | 'plan';

const PERMISSION_MODES: PermissionMode[] = [
  'acceptEdits',
  'auto',
  'bypassPermissions',
  'default',
  'dontAsk',
  'plan',
];

function resolvePermissionMode(): PermissionMode {
  const raw = (process.env.PERMISSION_MODE || '').trim() as PermissionMode;
  if (PERMISSION_MODES.includes(raw)) return raw;
  return 'acceptEdits';
}

function getDefaultCliPath(): string {
  if (process.platform === 'win32') {
    const npmDir = path.join(os.homedir(), 'AppData', 'Roaming', 'npm');
    // Prefer the real .exe over the claude.cmd shim: spawning a .cmd needs
    // shell:true (triggers DEP0190 and arg-concatenation), the .exe doesn't.
    const exe = path.join(npmDir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
    if (fs.existsSync(exe)) return exe;
    return path.join(npmDir, 'claude.cmd');
  }
  return 'claude';
}

function resolveConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
}

export function loadConfig(): ServerConfig {
  const configDir = resolveConfigDir();

  return {
    port: parseInt(process.env.PORT || '3000', 10),
    host: process.env.HOST || '0.0.0.0',
    auth: {
      type: (process.env.AUTH_TYPE as 'token' | 'password') || 'token',
      token: process.env.AUTH_TOKEN,
      username: process.env.AUTH_USERNAME,
      passwordHash: process.env.AUTH_PASSWORD_HASH,
    },
    claude: {
      cliPath: process.env.CLAUDE_CLI_PATH || getDefaultCliPath(),
      configDir,
      projectsDir: path.join(configDir, 'projects'),
      historyFile: path.join(configDir, 'history.jsonl'),
      permissionMode: resolvePermissionMode(),
    },
  };
}