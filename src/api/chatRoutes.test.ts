import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';
import { parseStreamEvent, sessionExists } from './chatRoutes';
import { ServerConfig } from '../config';

// Unit tests for the real exported helpers from chatRoutes.ts.
// The previous version of this file duplicated the parsing logic and tested
// the copy; these tests exercise the actual implementation.

describe('parseStreamEvent', () => {
  it('extracts assistant text from text_delta', () => {
    const event = {
      type: 'content_block_delta',
      event: { delta: { type: 'text_delta', text: 'Hello' } },
    };
    expect(parseStreamEvent(event)).toEqual([
      { type: 'MESSAGE', role: 'assistant', content: 'Hello' },
    ]);
  });

  it('ignores whitespace-only text deltas', () => {
    const event = {
      type: 'content_block_delta',
      event: { delta: { type: 'text_delta', text: '   \n\t' } },
    };
    expect(parseStreamEvent(event)).toEqual([]);
  });

  it('extracts thinking delta', () => {
    const event = {
      type: 'content_block_delta',
      event: { delta: { type: 'thinking_delta', thinking: 'Let me think...' } },
    };
    expect(parseStreamEvent(event)).toEqual([
      { type: 'THINKING', content: 'Let me think...', done: false },
    ]);
  });

  it('recognizes a thinking block start', () => {
    const event = {
      type: 'content_block_start',
      event: { block: { type: 'thinking' } },
    };
    expect(parseStreamEvent(event)).toEqual([
      { type: 'THINKING', content: '', done: false },
    ]);
  });

  it('recognizes a tool_use block start and surfaces the tool name', () => {
    const event = {
      type: 'content_block_start',
      event: { block: { type: 'tool_use', name: 'Read' } },
    };
    expect(parseStreamEvent(event)).toEqual([
      { type: 'STATUS', label: 'Using Read', completed: false },
    ]);
  });

  it('falls back to a generic "Tool" label when name is missing', () => {
    const event = {
      type: 'content_block_start',
      event: { block: { type: 'tool_use' } },
    };
    expect(parseStreamEvent(event)).toEqual([
      { type: 'STATUS', label: 'Using Tool', completed: false },
    ]);
  });

  it('signals thinking block completion on content_block_stop', () => {
    expect(parseStreamEvent({ type: 'content_block_stop' })).toEqual([
      { type: 'THINKING', content: '', done: true },
    ]);
  });

  it('ignores content_block_start for an unknown block type', () => {
    expect(
      parseStreamEvent({ type: 'content_block_start', event: { block: { type: 'other' } } }),
    ).toEqual([]);
  });

  it('returns nothing for unrelated event types', () => {
    expect(parseStreamEvent({ type: 'message_start' })).toEqual([]);
    expect(parseStreamEvent({})).toEqual([]);
  });
});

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
