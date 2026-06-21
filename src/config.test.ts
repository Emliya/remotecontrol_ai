import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import path from 'path';
import os from 'os';
import { loadConfig } from './config';

// loadConfig reads from process.env directly. We snapshot/restore env around
// each case so the tests are deterministic and don't leak state.

describe('loadConfig', () => {
  const envSnapshot: Record<string, string | undefined> = {};

  beforeEach(() => {
    // Capture and clear the variables loadConfig cares about
    for (const key of [
      'PORT',
      'HOST',
      'AUTH_TYPE',
      'AUTH_TOKEN',
      'AUTH_USERNAME',
      'AUTH_PASSWORD_HASH',
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CLI_PATH',
    ]) {
      envSnapshot[key] = process.env[key];
      delete process.env[key];
    }
  });

  afterEach(() => {
    for (const [key, value] of Object.entries(envSnapshot)) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  });

  it('applies default port and host', () => {
    const config = loadConfig();
    expect(config.port).toBe(3000);
    expect(config.host).toBe('0.0.0.0');
  });

  it('defaults auth to token type', () => {
    const config = loadConfig();
    expect(config.auth.type).toBe('token');
    expect(config.auth.token).toBeUndefined();
  });

  it('reads PORT/HOST/AUTH_TOKEN from env', () => {
    process.env.PORT = '4000';
    process.env.HOST = '127.0.0.1';
    process.env.AUTH_TOKEN = 'secret';

    const config = loadConfig();
    expect(config.port).toBe(4000);
    expect(config.host).toBe('127.0.0.1');
    expect(config.auth.token).toBe('secret');
  });

  it('parses PORT as a base-10 integer (ignoring invalid input)', () => {
    process.env.PORT = 'not-a-number';
    const config = loadConfig();
    expect(Number.isNaN(config.port)).toBe(true);
  });

  it('switches to password auth when AUTH_TYPE=password', () => {
    process.env.AUTH_TYPE = 'password';
    process.env.AUTH_USERNAME = 'admin';
    process.env.AUTH_PASSWORD_HASH = 'hashed';

    const config = loadConfig();
    expect(config.auth.type).toBe('password');
    expect(config.auth.username).toBe('admin');
    expect(config.auth.passwordHash).toBe('hashed');
  });

  it('uses CLAUDE_CONFIG_DIR when provided and derives sub-paths from it', () => {
    const custom = path.join(os.tmpdir(), 'claude-custom-config');
    process.env.CLAUDE_CONFIG_DIR = custom;

    const config = loadConfig();
    expect(config.claude.configDir).toBe(custom);
    expect(config.claude.projectsDir).toBe(path.join(custom, 'projects'));
    expect(config.claude.historyFile).toBe(path.join(custom, 'history.jsonl'));
  });

  it('defaults configDir to ~/.claude when CLAUDE_CONFIG_DIR is unset', () => {
    const config = loadConfig();
    expect(config.claude.configDir).toBe(path.join(os.homedir(), '.claude'));
  });

  it('honours a custom CLAUDE_CLI_PATH', () => {
    process.env.CLAUDE_CLI_PATH = '/usr/local/bin/claude';
    const config = loadConfig();
    expect(config.claude.cliPath).toBe('/usr/local/bin/claude');
  });
});
