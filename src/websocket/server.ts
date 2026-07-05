import { Server as HttpServer } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import { ParsedEvent } from './streamParser';

interface WSClient {
  id: string;
  ws: WebSocket;
  chatId?: string;
}

const MAX_BUFFERED_EVENTS = 2000;
const MAX_BUFFERED_CHATS = 50;

/**
 * Real-time display channel for chat turns.
 *
 * Events are keyed by `chatId` (stable across a conversation) rather than the
 * per-turn process id, so a client subscribes once and keeps receiving updates
 * across turns. chatRoutes parses each print-mode turn's stream-json into
 * ParsedEvents and pushes them here via `broadcast`. A short per-chat buffer is
 * replayed on `subscribe` so a client that connects slightly after a turn has
 * started (the common first-message case) doesn't miss the opening events.
 */
export class WSManager {
  private wss: WebSocketServer;
  private clients: Map<string, WSClient> = new Map();
  private authToken: string;
  private buffers: Map<string, ParsedEvent[]> = new Map();

  constructor(server: HttpServer, authToken: string) {
    this.authToken = authToken;
    this.wss = new WebSocketServer({ server });

    this.wss.on('connection', (ws) => {
      const clientId = `ws-${Date.now()}-${Math.round(performance.now())}`;
      const client: WSClient = { id: clientId, ws };
      this.clients.set(clientId, client);
      console.log(`[WS] Client connected: ${clientId}, total: ${this.clients.size}`);

      ws.on('message', (data) => {
        try {
          this.handleMessage(clientId, JSON.parse(data.toString()));
        } catch (err) {
          console.error('[WS] Invalid message:', err);
        }
      });

      ws.on('close', () => {
        this.clients.delete(clientId);
        console.log(`[WS] Client disconnected: ${clientId}, total: ${this.clients.size}`);
      });
    });
  }

  private handleMessage(clientId: string, msg: any): void {
    const client = this.clients.get(clientId);
    if (!client) return;

    switch (msg.type) {
      case 'auth':
        client.ws.send(
          JSON.stringify(
            msg.token === this.authToken
              ? { type: 'auth', success: true }
              : { type: 'auth', success: false, error: 'Invalid token' }
          )
        );
        break;

      case 'subscribe': {
        client.chatId = msg.chatId;
        // Replay anything buffered for this chat so far (first-turn race).
        const buffered = this.buffers.get(msg.chatId);
        if (buffered) {
          for (const evt of buffered) this.sendToClient(clientId, evt);
        }
        break;
      }

      case 'ping':
        client.ws.send(JSON.stringify({ type: 'pong' }));
        break;
    }
  }

  /** Reset the replay buffer at the start of a new turn for a chat. */
  startTurn(chatId: string): void {
    // Bound the number of retained chat buffers (evict oldest, insertion order)
    // so a long-lived server doesn't accumulate one buffer per chat forever.
    this.buffers.delete(chatId);
    while (this.buffers.size >= MAX_BUFFERED_CHATS) {
      const oldest = this.buffers.keys().next().value;
      if (oldest === undefined) break;
      this.buffers.delete(oldest);
    }
    this.buffers.set(chatId, []);
  }

  /** Drop a chat's replay buffer (e.g. when the chat is deleted). */
  dropChat(chatId: string): void {
    this.buffers.delete(chatId);
  }

  /** Send one parsed event to all subscribers of a chat and buffer it for replay. */
  broadcast(chatId: string, data: ParsedEvent | Record<string, any>): void {
    const buf = this.buffers.get(chatId);
    if (buf) {
      buf.push(data as ParsedEvent);
      if (buf.length > MAX_BUFFERED_EVENTS) buf.splice(0, buf.length - MAX_BUFFERED_EVENTS);
    }
    const msg = JSON.stringify(data);
    for (const client of this.clients.values()) {
      if (client.chatId === chatId && client.ws.readyState === WebSocket.OPEN) {
        client.ws.send(msg);
      }
    }
  }

  private sendToClient(clientId: string, data: any): void {
    const client = this.clients.get(clientId);
    if (client && client.ws.readyState === WebSocket.OPEN) {
      client.ws.send(JSON.stringify(data));
    }
  }

  getClientCount(): number {
    return this.clients.size;
  }
}
