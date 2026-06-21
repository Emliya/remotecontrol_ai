import * as fs from 'fs/promises';
import * as path from 'path';
import { ServerConfig } from '../config';
import { ChatMessage } from './sessionScanner';

export interface PersistedSession {
  id: string;
  sessionId: string;
  projectHash: string;
  projectPath: string;
  messages: ChatMessage[];
  createdAt: string;
  lastActive: string;
  status: 'active' | 'paused' | 'completed' | 'busy';
}

export class SessionManager {
  private sessionsDir: string;
  private sessions: Map<string, PersistedSession> = new Map();

  constructor(config: ServerConfig) {
    this.sessionsDir = path.join(config.claude.configDir, 'remote-sessions');
  }

  async init(): Promise<void> {
    try {
      await fs.mkdir(this.sessionsDir, { recursive: true });
      await this.loadAllSessions();
    } catch (err) {
      console.error('[SessionManager] Failed to initialize:', err);
    }
  }

  private async loadAllSessions(): Promise<void> {
    try {
      const files = await fs.readdir(this.sessionsDir);
      for (const file of files) {
        if (file.endsWith('.json')) {
          const content = await fs.readFile(path.join(this.sessionsDir, file), 'utf-8');
          const session = JSON.parse(content) as PersistedSession;
          this.sessions.set(session.id, session);
        }
      }
      console.log(`[SessionManager] Loaded ${this.sessions.size} sessions`);
    } catch (err) {
      console.error('[SessionManager] Failed to load sessions:', err);
    }
  }

  async createSession(sessionId: string, projectHash: string, projectPath: string): Promise<PersistedSession> {
    const session: PersistedSession = {
      id: `remote-${Date.now()}`,
      sessionId,
      projectHash,
      projectPath,
      messages: [],
      createdAt: new Date().toISOString(),
      lastActive: new Date().toISOString(),
      status: 'active',
    };

    this.sessions.set(session.id, session);
    await this.saveSession(session);
    return session;
  }

  async getSession(id: string): Promise<PersistedSession | undefined> {
    return this.sessions.get(id);
  }

  async getSessionBySessionId(sessionId: string): Promise<PersistedSession | undefined> {
    for (const session of this.sessions.values()) {
      if (session.sessionId === sessionId) {
        return session;
      }
    }
    return undefined;
  }

  async addMessage(id: string, role: 'user' | 'assistant', content: string): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      session.messages.push({ role, content, timestamp: new Date().toISOString() });
      session.lastActive = new Date().toISOString();
      await this.saveSession(session);
    }
  }

  async updateStatus(id: string, status: 'active' | 'paused' | 'completed' | 'busy'): Promise<void> {
    const session = this.sessions.get(id);
    if (session) {
      session.status = status;
      session.lastActive = new Date().toISOString();
      await this.saveSession(session);
    }
  }

  async listActiveSessions(): Promise<PersistedSession[]> {
    return Array.from(this.sessions.values()).filter(s => s.status === 'active');
  }

  private async saveSession(session: PersistedSession): Promise<void> {
    const filePath = path.join(this.sessionsDir, `${session.id}.json`);
    await fs.writeFile(filePath, JSON.stringify(session, null, 2));
  }

  async deleteSession(id: string): Promise<void> {
    this.sessions.delete(id);
    const filePath = path.join(this.sessionsDir, `${id}.json`);
    try {
      await fs.unlink(filePath);
    } catch {
      // File may not exist
    }
  }
}