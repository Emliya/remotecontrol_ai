import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { sessionExists } from './chatRoutes';
import { ServerConfig } from '../config';

// Stream-json parsing now lives in ../websocket/streamParser (see
// streamParser.test.ts). These tests cover the remaining exported helper.

describe('sessionExists', () => {
  let tempDir: string;
  let config: ServerConfig;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-exists-test-'));
    config = {
      claude: {
        configDir: tempDir,
        projectsDir: path.join(tempDir, 'projects'),
        historyFile: path.join(tempDir, 'history.jsonl'),
        cliPath: 'claude',
        permissionMode: 'acceptEdits',
      },
      port: 3000,
      host: 'localhost',
      auth: { type: 'token', token: 'test-token' },
    };
  });

  afterEach(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  it('returns true when the session file exists', async () => {
    const projectHash = 'abc123';
    const projectPath = path.join(config.claude.projectsDir, projectHash);
    await fs.mkdir(projectPath, { recursive: true });
    await fs.writeFile(
      path.join(projectPath, 'my-session.jsonl'),
      JSON.stringify({ type: 'user', message: { content: 'test' } }) + '\n',
    );

    expect(await sessionExists('my-session', projectHash, config)).toBe(true);
  });

  it('returns false when the session file does not exist', async () => {
    expect(await sessionExists('nonexistent', 'nohash', config)).toBe(false);
  });

  it('returns false when the project directory does not exist', async () => {
    expect(await sessionExists('some-session', 'missing-project', config)).toBe(false);
  });
});
