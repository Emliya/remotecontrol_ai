import * as fs from 'fs/promises';
import * as path from 'path';
import { ServerConfig } from '../config';

export interface SessionInfo {
  id: string;
  projectHash: string;
  projectPath: string;
  lastActive: Date;
  messageCount: number;
  name?: string;
  firstMessage?: string;
}

export interface SessionGroup {
  projectPath: string;
  projectHash: string;
  sessions: SessionInfo[];
}

export async function scanSessions(config: ServerConfig): Promise<SessionInfo[]> {
  const groups = await scanSessionGroups(config);
  return groups.flatMap(g => g.sessions);
}

async function loadSessionNames(historyFile: string): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  try {
    const content = await fs.readFile(historyFile, 'utf-8');
    const lines = content.split('\n').filter(l => l.trim());
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (entry.sessionId && entry.display) {
          names.set(entry.sessionId, entry.display.substring(0, 50));
        }
      } catch {
        // Skip malformed lines
      }
    }
  } catch {
    // history.jsonl might not exist
  }
  return names;
}

export interface ChatMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
  timestamp?: string;
}

// Strip ANSI escape sequences from text
function stripAnsi(text: string): string {
  return text
    // CSI sequences: ESC [ ... (letters, numbers, symbols)
    .replace(/\x1b\[[0-9;]*[a-zA-Z;=<?>!@]/g, '')
    // CSI private sequences: ESC [ ? ...
    .replace(/\x1b\[[?][0-9;]*[a-zA-Z]/g, '')
    // OSC sequences: ESC ] ... BEL
    .replace(/\x1b\][^\x07]*\x07/g, '')
    // OSC sequences: ESC ] ... ST
    .replace(/\x1b\]([^\x1b]|\x1b(?!\]))*$/gm, '')
    // RIS - Reset to initial state
    .replace(/\x1b[cC]/g, '')
    // Remove any remaining ESC sequences
    .replace(/\x1b/g, '')
    // Remove leftover brackets that form CSI/OSC patterns
    .replace(/\[\?[0-9;]*[a-zA-Z]/g, '')
    // Remove carriage returns
    .replace(/\r/g, '')
    // Normalize multiple newlines
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export async function getSessionHistory(sessionId: string, projectHash: string, config: ServerConfig): Promise<ChatMessage[]> {
  const sessionPath = path.join(config.claude.projectsDir, projectHash, `${sessionId}.jsonl`);
  const messages: ChatMessage[] = [];

  try {
    const content = await fs.readFile(sessionPath, 'utf-8');
    const lines = content.split('\n').filter(l => l.trim());

    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (obj.type === 'user' || obj.type === 'assistant') {
          const msgContent = obj.message?.content;
          let text = '';

          if (typeof msgContent === 'string') {
            text = stripAnsi(msgContent);
          } else if (Array.isArray(msgContent)) {
            // Assistant content can be array with thinking + text blocks
            text = msgContent
              .filter(block => block.type === 'text')
              .map(block => stripAnsi(block.text || ''))
              .join('\n\n');
          }

          if (text.trim()) {
            messages.push({
              role: obj.type,
              content: text,
              timestamp: obj.timestamp,
            });
          }
        }
      } catch {
        // Skip malformed lines
      }
    }
  } catch (err) {
    console.error(`Error reading session history ${sessionPath}:`, err);
  }

  return messages;
}

export async function scanSessionGroups(config: ServerConfig): Promise<SessionGroup[]> {
  const sessions: SessionInfo[] = [];
  const sessionNames = await loadSessionNames(config.claude.historyFile);

  try {
    const projectsDir = config.claude.projectsDir;
    await fs.access(projectsDir);

    const projectHashes = await fs.readdir(projectsDir);

    for (const projectHash of projectHashes) {
      const projectPath = path.join(projectsDir, projectHash);

      try {
        const stat = await fs.stat(projectPath);
        if (!stat.isDirectory()) continue;

        const sessionFiles = await fs.readdir(projectPath);

        for (const sessionFile of sessionFiles) {
          if (!sessionFile.endsWith('.jsonl')) continue;

          const sessionId = sessionFile.replace('.jsonl', '');
          const sessionPath = path.join(projectPath, sessionFile);

          try {
            const content = await fs.readFile(sessionPath, 'utf-8');
            const lines = content.split('\n').filter(l => l.trim());

            const messageCount = lines.length;

            let lastActive = new Date();
            let actualProjectPath = projectPath;

            // Search for cwd in first 5 lines
            for (let i = 0; i < Math.min(5, lines.length); i++) {
              try {
                const line = JSON.parse(lines[i]);
                if (line.cwd) {
                  actualProjectPath = line.cwd;
                  break;
                }
                if (line.projectPath) {
                  actualProjectPath = line.projectPath;
                }
              } catch {
                // Continue to next line
              }
            }

            // Get timestamp from last line
            if (lines.length > 0) {
              try {
                const lastLine = JSON.parse(lines[lines.length - 1]);
                if (lastLine.timestamp) {
                  lastActive = new Date(lastLine.timestamp);
                }
              } catch {
                // Use default
              }
            }

            sessions.push({
              id: sessionId,
              projectHash,
              projectPath: actualProjectPath,
              lastActive,
              messageCount,
              name: sessionNames.get(sessionId),
              firstMessage: sessionNames.get(sessionId),
            });
          } catch (err) {
            console.error(`Error reading session ${sessionPath}:`, err);
          }
        }
      } catch (err) {
        // Skip invalid project directories
      }
    }
  } catch (err) {
    console.error('Error scanning sessions:', err);
  }

  // Sort by lastActive descending
  sessions.sort((a, b) => b.lastActive.getTime() - a.lastActive.getTime());

  // Group by projectPath
  const groupMap = new Map<string, SessionGroup>();
  for (const session of sessions) {
    const key = session.projectPath;
    if (!groupMap.has(key)) {
      groupMap.set(key, {
        projectPath: session.projectPath,
        projectHash: session.projectHash,
        sessions: [],
      });
    }
    groupMap.get(key)!.sessions.push(session);
  }

  // Sort groups by most recent session
  const groups = Array.from(groupMap.values());
  groups.sort((a, b) => {
    const aLatest = a.sessions[0]?.lastActive.getTime() || 0;
    const bLatest = b.sessions[0]?.lastActive.getTime() || 0;
    return bLatest - aLatest;
  });

  return groups;
}