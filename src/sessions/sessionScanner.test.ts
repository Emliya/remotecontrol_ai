import { describe, it, expect, beforeEach } from 'vitest';
import { scanSessionGroups, scanSessions, getSessionHistory, ChatMessage } from './sessionScanner';
import { ServerConfig } from '../config';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

describe('SessionScanner', () => {
  let tempDir: string;
  let config: ServerConfig;
  let projectsDir: string;

  beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-scanner-test-'));
    projectsDir = path.join(tempDir, 'projects');
    await fs.mkdir(projectsDir, { recursive: true });

    config = {
      claude: {
        configDir: tempDir,
        projectsDir,
        historyFile: path.join(tempDir, 'history.jsonl'),
        cliPath: 'claude',
        permissionMode: 'acceptEdits',
      },
      port: 3000,
      host: 'localhost',
      auth: { type: 'token', token: 'test-token' },
    };
  });

  it('returns empty groups when no projects exist', async () => {
    const groups = await scanSessionGroups(config);
    expect(groups).toEqual([]);
  });

  it('scans and groups sessions by project', async () => {
    // Create a project with sessions
    const projectHash = 'abc123';
    const projectPath = path.join(projectsDir, projectHash);
    await fs.mkdir(projectPath, { recursive: true });

    // Write a session file
    const sessionData = [
      JSON.stringify({ type: 'user', message: { content: 'Hello' }, timestamp: '2024-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'assistant', message: { content: 'Hi there' }, timestamp: '2024-01-01T00:00:01Z' }),
    ].join('\n');
    await fs.writeFile(path.join(projectPath, 'session-1.jsonl'), sessionData);

    const groups = await scanSessionGroups(config);

    expect(groups).toHaveLength(1);
    expect(groups[0].sessions).toHaveLength(1);
    expect(groups[0].sessions[0].id).toBe('session-1');
    expect(groups[0].sessions[0].messageCount).toBe(2);
  });

  it('extracts user and assistant messages from session history', async () => {
    const projectHash = 'def456';
    const projectPath = path.join(projectsDir, projectHash);
    await fs.mkdir(projectPath, { recursive: true });

    const sessionData = [
      JSON.stringify({ type: 'user', message: { content: 'Hello Claude' }, timestamp: '2024-01-01T00:00:00Z' }),
      JSON.stringify({ type: 'assistant', message: { content: 'Hello! How can I help?' }, timestamp: '2024-01-01T00:00:01Z' }),
      JSON.stringify({ type: 'user', message: { content: 'Help me code' }, timestamp: '2024-01-01T00:00:02Z' }),
    ].join('\n');
    await fs.writeFile(path.join(projectPath, 'my-session.jsonl'), sessionData);

    const messages = await getSessionHistory('my-session', projectHash, config);

    expect(messages).toHaveLength(3);
    expect(messages[0]).toEqual(expect.objectContaining({
      role: 'user',
      content: 'Hello Claude',
    }));
    expect(messages[1]).toEqual(expect.objectContaining({
      role: 'assistant',
      content: 'Hello! How can I help?',
    }));
    expect(messages[2]).toEqual(expect.objectContaining({
      role: 'user',
      content: 'Help me code',
    }));
  });

  it('handles assistant messages with content blocks (thinking + text)', async () => {
    const projectHash = 'ghi789';
    const projectPath = path.join(projectsDir, projectHash);
    await fs.mkdir(projectPath, { recursive: true });

    // Assistant message with content blocks (like extended thinking)
    const sessionData = [
      JSON.stringify({
        type: 'assistant',
        message: {
          content: [
            { type: 'thinking', thinking: 'Let me think about this...' },
            { type: 'text', text: 'Here is my answer.' },
          ],
        },
        timestamp: '2024-01-01T00:00:00Z',
      }),
    ].join('\n');
    await fs.writeFile(path.join(projectPath, 'session-with-blocks.jsonl'), sessionData);

    const messages = await getSessionHistory('session-with-blocks', projectHash, config);

    expect(messages).toHaveLength(1);
    // Content blocks with type 'text' should be extracted
    expect(messages[0].content).toBe('Here is my answer.');
  });

  it('returns empty messages for non-existent session', async () => {
    const messages = await getSessionHistory('non-existent', 'nonexistent', config);
    expect(messages).toEqual([]);
  });

  it('skips malformed JSON lines', async () => {
    const projectHash = 'jkl012';
    const projectPath = path.join(projectsDir, projectHash);
    await fs.mkdir(projectPath, { recursive: true });

    const sessionData = [
      'valid line',
      JSON.stringify({ type: 'user', message: { content: 'Valid' }, timestamp: '2024-01-01T00:00:00Z' }),
      'invalid json',
    ].join('\n');
    await fs.writeFile(path.join(projectPath, 'session-partial.jsonl'), sessionData);

    const messages = await getSessionHistory('session-partial', projectHash, config);

    // Should only get the valid message, skip the rest
    expect(messages).toHaveLength(1);
    expect(messages[0].content).toBe('Valid');
  });

  it('sorts sessions by last active descending', async () => {
    const projectHash = 'mno345';
    const projectPath = path.join(projectsDir, projectHash);
    await fs.mkdir(projectPath, { recursive: true });

    // Create two sessions with different timestamps
    await fs.writeFile(
      path.join(projectPath, 'old-session.jsonl'),
      JSON.stringify({ type: 'user', message: { content: 'Old' }, timestamp: '2024-01-01T00:00:00Z' }) + '\n'
    );
    await fs.writeFile(
      path.join(projectPath, 'new-session.jsonl'),
      JSON.stringify({ type: 'user', message: { content: 'New' }, timestamp: '2024-01-02T00:00:00Z' }) + '\n'
    );

    const groups = await scanSessionGroups(config);

    expect(groups).toHaveLength(1);
    expect(groups[0].sessions[0].id).toBe('new-session');
    expect(groups[0].sessions[1].id).toBe('old-session');
  });

  it('derives projectPath from the cwd field of the first lines', async () => {
    const projectHash = 'cwd001';
    const projectPath = path.join(projectsDir, projectHash);
    await fs.mkdir(projectPath, { recursive: true });

    await fs.writeFile(
      path.join(projectPath, 's.jsonl'),
      JSON.stringify({ type: 'user', cwd: '/home/me/repo', message: { content: 'hi' }, timestamp: '2024-03-01T00:00:00Z' }) + '\n',
    );

    const groups = await scanSessionGroups(config);
    expect(groups[0].sessions[0].projectPath).toBe('/home/me/repo');
    expect(groups[0].projectPath).toBe('/home/me/repo');
  });

  it('groups multiple projects and orders groups by most recent session', async () => {
    for (const [hash, ts] of [['projA', '2024-01-01T00:00:00Z'], ['projB', '2024-05-01T00:00:00Z']] as const) {
      const dir = path.join(projectsDir, hash);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, `${hash}-s.jsonl`),
        JSON.stringify({ type: 'user', cwd: `/${hash}`, message: { content: 'x' }, timestamp: ts }) + '\n',
      );
    }

    const groups = await scanSessionGroups(config);
    expect(groups).toHaveLength(2);
    // projB is newer (May) so it should come first
    expect(groups[0].projectPath).toBe('/projB');
    expect(groups[1].projectPath).toBe('/projA');
  });

  it('ignores non-.jsonl files inside a project directory', async () => {
    const dir = path.join(projectsDir, 'mixed');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'real.jsonl'),
      JSON.stringify({ type: 'user', message: { content: 'keep' }, timestamp: '2024-01-01T00:00:00Z' }) + '\n',
    );
    await fs.writeFile(path.join(dir, 'notes.txt'), 'ignore me');

    const groups = await scanSessionGroups(config);
    expect(groups[0].sessions.map((s: any) => s.id)).toEqual(['real']);
  });

  it('falls back to projectPath field when cwd is absent', async () => {
    const dir = path.join(projectsDir, 'fallback');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 's.jsonl'),
      JSON.stringify({ type: 'user', projectPath: '/from-field', message: { content: 'x' }, timestamp: '2024-01-01T00:00:00Z' }) + '\n',
    );

    const groups = await scanSessionGroups(config);
    expect(groups[0].sessions[0].projectPath).toBe('/from-field');
  });

  it('maps session display names from history.jsonl', async () => {
    const dir = path.join(projectsDir, 'named');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'sid-1.jsonl'),
      JSON.stringify({ type: 'user', cwd: '/named', message: { content: 'x' }, timestamp: '2024-01-01T00:00:00Z' }) + '\n',
    );

    // history.jsonl provides the friendly name
    await fs.writeFile(
      config.claude.historyFile,
      JSON.stringify({ sessionId: 'sid-1', display: 'My Cool Session' }) + '\n',
    );

    const groups = await scanSessionGroups(config);
    expect(groups[0].sessions[0].name).toBe('My Cool Session');
    expect(groups[0].sessions[0].firstMessage).toBe('My Cool Session');
  });

  it('stripAnsi removes ANSI codes from assistant string content', async () => {
    const dir = path.join(projectsDir, 'ansi');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 's.jsonl'),
      JSON.stringify({
        type: 'assistant',
        message: { content: '\x1b[1mbold\x1b[0m text' },
        timestamp: '2024-01-01T00:00:00Z',
      }) + '\n',
    );

    const messages = await getSessionHistory('s', 'ansi', config);
    expect(messages[0].content).toBe('bold text');
  });

  it('scanSessions flattens groups into a single list', async () => {
    for (const hash of ['f1', 'f2']) {
      const dir = path.join(projectsDir, hash);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(
        path.join(dir, `${hash}.jsonl`),
        JSON.stringify({ type: 'user', cwd: `/${hash}`, message: { content: 'x' }, timestamp: '2024-01-01T00:00:00Z' }) + '\n',
      );
    }

    const flat = await scanSessions(config);
    expect(flat).toHaveLength(2);
  });
});