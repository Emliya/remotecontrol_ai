import { describe, it, expect, beforeEach } from 'vitest';
import { SessionManager } from './sessionManager';
import { ServerConfig } from '../config';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as os from 'os';

describe('SessionManager', () => {
  let tempDir: string;
  let sessionManager: SessionManager;
  let config: ServerConfig;

  beforeEach(async () => {
    // Create temp directory for test
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'session-manager-test-'));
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
    sessionManager = new SessionManager(config);
    await sessionManager.init();

    // Verify init completed
    const initialSessions = await sessionManager.listActiveSessions();
    expect(initialSessions).toHaveLength(0);
  });

  it('creates a new session', async () => {
    const session = await sessionManager.createSession('claude-123', 'hash-abc', '/project/path');

    expect(session.id).toMatch(/^remote-\d+$/);
    expect(session.sessionId).toBe('claude-123');
    expect(session.projectHash).toBe('hash-abc');
    expect(session.projectPath).toBe('/project/path');
    expect(session.messages).toEqual([]);
    expect(session.status).toBe('active');
  });

  it('finds session by sessionId', async () => {
    const created = await sessionManager.createSession('claude-456', 'hash-def', '/another/path');
    const found = await sessionManager.getSessionBySessionId('claude-456');

    expect(found).toBeDefined();
    expect(found?.id).toBe(created.id);
  });

  it('returns undefined for non-existent sessionId', async () => {
    const found = await sessionManager.getSessionBySessionId('non-existent');
    expect(found).toBeUndefined();
  });

  it('adds messages to session', async () => {
    const session = await sessionManager.createSession('claude-789', 'hash-ghi', '/path');
    await sessionManager.addMessage(session.id, 'user', 'Hello');
    await sessionManager.addMessage(session.id, 'assistant', 'Hi there');

    const updated = await sessionManager.getSession(session.id);
    expect(updated?.messages).toHaveLength(2);
    expect(updated?.messages[0]).toEqual(expect.objectContaining({
      role: 'user',
      content: 'Hello',
    }));
    expect(updated?.messages[1]).toEqual(expect.objectContaining({
      role: 'assistant',
      content: 'Hi there',
    }));
  });

  it('updates session status', async () => {
    const session = await sessionManager.createSession('claude-status', 'hash-status', '/path');
    await sessionManager.updateStatus(session.id, 'completed');

    const updated = await sessionManager.getSession(session.id);
    expect(updated?.status).toBe('completed');
  });

  it('lists only active sessions', async () => {
    const session1 = await sessionManager.createSession('claude-active', 'hash-1', '/path1');
    await sessionManager.updateStatus(session1.id, 'completed');

    const session2 = await sessionManager.createSession('claude-active2', 'hash-2', '/path2');

    const activeSessions = await sessionManager.listActiveSessions();
    expect(activeSessions).toHaveLength(1);
    expect(activeSessions[0].id).toBe(session2.id);
    expect(activeSessions[0].sessionId).toBe('claude-active2');
  });

  it('persists session to disk', async () => {
    const session = await sessionManager.createSession('claude-persist', 'hash-persist', '/path');

    // Create new instance to simulate restart
    const newManager = new SessionManager(config);
    await newManager.init();

    const found = await newManager.getSession(session.id);
    expect(found).toBeDefined();
    expect(found?.sessionId).toBe('claude-persist');
  });

  it('deleteSession removes the session from memory and deletes its file', async () => {
    const session = await sessionManager.createSession('to-delete', 'h', '/p');
    const filePath = path.join(tempDir, 'remote-sessions', `${session.id}.json`);
    expect(await fs.access(filePath).then(() => true, () => false)).toBe(true);

    await sessionManager.deleteSession(session.id);

    expect(await sessionManager.getSession(session.id)).toBeUndefined();
    expect(await fs.access(filePath).then(() => true, () => false)).toBe(false);
  });

  it('deleteSession does not throw when the session does not exist', async () => {
    await expect(sessionManager.deleteSession('does-not-exist')).resolves.toBeUndefined();
  });

  it('addMessage updates lastActive', async () => {
    const session = await sessionManager.createSession('la', 'h', '/p');
    const before = session.lastActive;

    // Wait so the ISO timestamp can differ
    await new Promise((r) => setTimeout(r, 10));
    await sessionManager.addMessage(session.id, 'user', 'hello');

    const after = await sessionManager.getSession(session.id);
    expect(after!.lastActive).not.toBe(before);
  });

  it('addMessage on an unknown id is a no-op (does not throw)', async () => {
    await expect(sessionManager.addMessage('unknown-id', 'user', 'hi')).resolves.toBeUndefined();
  });

  it('updateStatus on an unknown id is a no-op (does not throw)', async () => {
    await expect(sessionManager.updateStatus('unknown-id', 'busy')).resolves.toBeUndefined();
  });

  it('persists status changes across reload', async () => {
    const session = await sessionManager.createSession('status-persist', 'h', '/p');
    await sessionManager.updateStatus(session.id, 'busy');

    const reloaded = new SessionManager(config);
    await reloaded.init();
    const found = await reloaded.getSession(session.id);
    expect(found?.status).toBe('busy');
  });

  it('persists added messages across reload', async () => {
    const session = await sessionManager.createSession('msg-persist', 'h', '/p');
    await sessionManager.addMessage(session.id, 'user', 'one');
    await sessionManager.addMessage(session.id, 'assistant', 'two');

    const reloaded = new SessionManager(config);
    await reloaded.init();
    const found = await reloaded.getSession(session.id);
    expect(found?.messages.map((m) => m.content)).toEqual(['one', 'two']);
  });
});