import path from 'path';
import os from 'os';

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
  };
}

function getDefaultCliPath(): string {
  if (process.platform === 'win32') {
    return path.join(os.homedir(), 'AppData', 'Roaming', 'npm', 'claude.cmd');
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
    },
  };
}