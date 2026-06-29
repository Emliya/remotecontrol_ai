const API_BASE = '/api';

class App {
  constructor() {
    this.token = localStorage.getItem('token');
    this.currentChatId = null;
    this.currentPtyId = null;
    this.currentSessionId = null;
    this.currentProjectHash = null;
    this.currentProjectPath = null;
    this.ws = null;
    this.tunnelUrl = null;
    this.messages = [];
    this.quickReplies = [];
    this.isThinking = false;
    this.currentThinking = '';
    this.streamingEl = null;       // in-progress assistant bubble for the current turn
    this.streamingText = '';       // accumulated streamed text for that bubble
    this.turnTools = new Set();     // tools Claude used during the current turn
    this.permissionMode = null;     // current --permission-mode (from /auth/status)
    this.autoScroll = true;         // whether to keep pinning the view to the bottom
    this.wsReconnectAttempts = 0;
    this.wsReconnectMax = 5;

    this.init();
  }

  init() {
    this.bindEvents();
    if (this.token) {
      this.showScreen('sessions-screen');
      this.loadSessions();
      this.checkTunnelStatus();
      this.loadServerInfo();
    } else {
      this.showScreen('login-screen');
    }
  }

  bindEvents() {
    document.getElementById('login-form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.login();
    });

    document.getElementById('logout-btn').addEventListener('click', () => {
      this.logout();
    });

    document.getElementById('back-btn').addEventListener('click', () => {
      this.showScreen('sessions-screen');
      this.closeWebSocket();
    });

    document.getElementById('new-chat-btn').addEventListener('click', () => {
      this.startNewChat();
    });

    document.getElementById('chat-form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.sendMessage();
    });

    document.getElementById('tunnel-btn').addEventListener('click', () => {
      this.toggleTunnel();
    });

    const scrollBtn = document.getElementById('scroll-bottom-btn');
    if (scrollBtn) {
      scrollBtn.addEventListener('click', () => {
        this.autoScroll = true;
        this.scrollToBottom(true);
      });
    }
    const messages = document.getElementById('chat-messages');
    if (messages) {
      messages.addEventListener('scroll', () => {
        const nearBottom =
          messages.scrollHeight - messages.scrollTop - messages.clientHeight < 80;
        this.autoScroll = nearBottom;
        const btn = document.getElementById('scroll-bottom-btn');
        if (btn) btn.classList.toggle('hidden', nearBottom);
      });
    }
  }

  showScreen(screenId) {
    document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));
    document.getElementById(screenId).classList.add('active');
  }

  // === Login / Auth ===
  async login() {
    const tokenInput = document.getElementById('token-input');
    const errorEl = document.getElementById('login-error');
    const token = tokenInput.value;

    try {
      const res = await fetch(`${API_BASE}/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token }),
      });

      if (res.ok) {
        const data = await res.json();
        this.token = data.token;
        localStorage.setItem('token', this.token);
        errorEl.classList.add('hidden');
        this.showScreen('sessions-screen');
        this.loadSessions();
        this.checkTunnelStatus();
        this.loadServerInfo();
      } else {
        errorEl.textContent = 'Invalid token';
        errorEl.classList.remove('hidden');
      }
    } catch (err) {
      errorEl.textContent = 'Connection error';
      errorEl.classList.remove('hidden');
    }
  }

  logout() {
    this.token = null;
    localStorage.removeItem('token');
    this.closeWebSocket();
    this.resetThinkingState();
    this.showScreen('login-screen');
  }

  // === Tunnel ===
  async checkTunnelStatus() {
    try {
      const res = await fetch(`${API_BASE}/tunnel/status`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      if (res.ok) {
        const status = await res.json();
        this.updateTunnelUI(status);
      }
    } catch (err) {
      console.error('Failed to check tunnel status:', err);
    }
  }

  updateTunnelUI(status) {
    const statusEl = document.getElementById('tunnel-status');
    const btnEl = document.getElementById('tunnel-btn');

    if (status.active && status.url) {
      this.tunnelUrl = status.url;
      statusEl.textContent = `Tunnel: ${status.url}`;
      statusEl.classList.add('active');
      btnEl.textContent = 'Stop Tunnel';
      btnEl.classList.add('running');
    } else {
      this.tunnelUrl = null;
      statusEl.textContent = status.error || 'Tunnel off';
      statusEl.classList.remove('active');
      btnEl.textContent = 'Start Tunnel';
      btnEl.classList.remove('running');
    }
  }

  async toggleTunnel() {
    const btnEl = document.getElementById('tunnel-btn');
    btnEl.disabled = true;

    try {
      if (this.tunnelUrl) {
        await fetch(`${API_BASE}/tunnel/stop`, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.token}` },
        });
        this.updateTunnelUI({ active: false });
      } else {
        const res = await fetch(`${API_BASE}/tunnel/start`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${this.token}`,
          },
          body: JSON.stringify({}),
        });
        const status = await res.json();
        this.updateTunnelUI(status);
      }
    } catch (err) {
      console.error('Failed to toggle tunnel:', err);
    } finally {
      btnEl.disabled = false;
    }
  }

  // === Sessions ===
  async loadSessions() {
    try {
      const res = await fetch(`${API_BASE}/sessions`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });

      if (res.status === 401) {
        this.logout();
        return;
      }

      const data = await res.json();
      this.renderSessionGroups(data.groups || []);
    } catch (err) {
      console.error('Failed to load sessions:', err);
    }
  }

  renderSessionGroups(groups) {
    const container = document.getElementById('sessions-list');

    if (groups.length === 0) {
      container.innerHTML = '<p style="text-align:center;color:#888;padding:2rem;">No sessions found</p>';
      return;
    }

    container.innerHTML = groups.map(group => `
      <div class="session-group">
        <div class="group-header" data-group="${this.escapeHtml(group.projectPath)}">
          <span class="group-title">${this.truncatePath(group.projectPath)}</span>
          <span class="group-count">${group.sessions.length}</span>
        </div>
        <div class="group-sessions">
          ${group.sessions.map(session => `
            <div class="session-card"
                 data-session-id="${session.id}"
                 data-project-hash="${session.projectHash}"
                 data-project-path="${this.escapeHtml(session.projectPath)}">
              <div class="session-name">${this.escapeHtml(session.name || session.firstMessage || session.id.substring(0, 8))}</div>
              <div class="session-meta">
                <span>${session.messageCount} msgs</span>
                <span>${this.formatDate(session.lastActive)}</span>
              </div>
            </div>
          `).join('')}
        </div>
      </div>
    `).join('');

    container.querySelectorAll('.session-card').forEach(card => {
      card.addEventListener('click', () => {
        const sessionId = card.dataset.sessionId;
        const projectHash = card.dataset.projectHash;
        const projectPath = card.dataset.projectPath;
        console.log('[UI] Clicked session:', sessionId, 'name:', card.querySelector('.session-name')?.textContent);
        this.resumeSession(sessionId, projectHash, projectPath);
      });
    });

    container.querySelectorAll('.group-header').forEach(header => {
      header.addEventListener('click', () => {
        header.classList.toggle('collapsed');
        header.nextElementSibling.classList.toggle('hidden');
      });
    });
  }

  truncatePath(path) {
    if (path.length > 40) {
      return '...' + path.slice(-37);
    }
    return path;
  }

  formatDate(dateStr) {
    const date = new Date(dateStr);
    return date.toLocaleString();
  }

  escapeHtml(text) {
    const div = document.createElement('div');
    div.textContent = text;
    return div.innerHTML;
  }

  async resumeSession(sessionId, projectHash, projectPath) {
    // Store session info (don't call /chat/resume - that endpoint was removed)
    this.currentChatId = null;  // Will be assigned when user sends first message
    this.currentSessionId = sessionId;
    this.currentProjectHash = projectHash;
    this.currentProjectPath = projectPath;

    document.getElementById('chat-title').textContent = (sessionId || '').substring(0, 8) + '...';
    this.showScreen('chat-screen');

    // Clear chat and load history
    this.messages = [];
    this.clearChatArea();
    this.resetThinkingState();
    this.updateStatusBar();
    await this.loadChatHistory();

    this.hideQuickReplies();
    // Don't connect WebSocket yet - it will be connected when user sends first message
  }

  async loadChatHistory() {
    if (!this.currentSessionId) return;

    try {
      const res = await fetch(`${API_BASE}/sessions/${this.currentSessionId}/history?projectHash=${this.currentProjectHash}`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });

      if (res.ok) {
        const data = await res.json();
        // Display last 20 messages
        const messages = data.messages || [];
        const recentMessages = messages.slice(-20);

        recentMessages.forEach(msg => {
          if (msg.role === 'user') {
            this.addUserMessage(msg.content);
          } else if (msg.role === 'assistant') {
            this.addAssistantMessage(msg.content);
          }
        });
      }
    } catch (err) {
      console.error('Failed to load chat history:', err);
    }
  }

  startNewChat() {
    this.currentChatId = null;
    this.currentSessionId = null;
    this.currentProjectHash = null;
    this.currentProjectPath = null;
    this.closeWebSocket();
    document.getElementById('chat-title').textContent = 'New Chat';
    this.showScreen('chat-screen');
    this.messages = [];
    this.clearChatArea();
    this.resetThinkingState();
    this.updateStatusBar();
    this.hideQuickReplies();
  }

  resetThinkingState() {
    this.isThinking = false;
    this.currentThinking = '';
    this.hideThinkingBlock();
  }

  clearChatArea() {
    const container = document.getElementById('chat-messages');
    if (container) {
      container.innerHTML = '';
    }
    this.streamingEl = null;
    this.streamingText = '';
  }

  // === WebSocket ===
  connectWebSocket(pendingChatId = null, ptyId = null) {
    this.closeWebSocket();
    this.wsReconnectAttempts = 0;

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${protocol}//${window.location.host}`;

    this.ws = new WebSocket(wsUrl);
    this._pendingChatId = pendingChatId;
    this._pendingPtyId = ptyId;

    this.ws.onopen = () => {
      console.log('[WS] Connected');
      this.setConnState('connected');
      if (this.ws) {
        this.ws.send(JSON.stringify({ type: 'auth', token: this.token }));
      }
    };

    this.ws.onmessage = (event) => {
      try {
        const msg = JSON.parse(event.data);
        this.handleWSMessage(msg);
      } catch (err) {
        console.error('[WS] Invalid message:', err);
      }
    };

    this.ws.onclose = () => {
      console.log('[WS] Disconnected');
      this.ws = null;
      this.setConnState('disconnected');
      this.attemptReconnect();
    };

    this.ws.onerror = (err) => {
      console.error('[WS] Error:', err);
    };
  }

  attemptReconnect() {
    if (this.wsReconnectAttempts >= this.wsReconnectMax) {
      console.log('[WS] Max reconnect attempts reached');
      return;
    }
    if (!this.currentChatId && !this._pendingChatId) {
      return;
    }
    this.wsReconnectAttempts++;
    this.setConnState('reconnecting');
    const delay = Math.min(1000 * Math.pow(2, this.wsReconnectAttempts - 1), 30000);
    console.log(`[WS] Reconnecting in ${delay}ms (attempt ${this.wsReconnectAttempts})`);
    setTimeout(() => {
      if (this.ws === null && (this.currentChatId || this._pendingChatId)) {
        this.connectWebSocket(this._pendingChatId || this.currentChatId);
      }
    }, delay);
  }

  handleWSMessage(msg) {
    switch (msg.type) {
      case 'auth':
        if (msg.success) {
          const chatId = this.currentChatId || this._pendingChatId;
          const ptyId = this.currentPtyId || this._pendingPtyId;
          if (chatId && this.ws) {
            this.ws.send(JSON.stringify({ type: 'subscribe', chatId, ptyId }));
          }
        } else {
          this.addAssistantMessage('WebSocket authentication failed');
        }
        break;
      case 'STATUS':
        if (msg.completed) {
          this.finalizeStatusIndicator();
        } else {
          // Collect the tool name (label is "Using <Tool>") for the turn summary.
          const tool = (msg.label || '').replace(/^Using\s+/, '').trim();
          if (tool) this.turnTools.add(tool);
          this.showStatusIndicator(msg.label);
        }
        break;
      case 'MESSAGE':
        if (msg.role === 'user') {
          this.addUserMessage(msg.content);
        } else {
          this.appendAssistantChunk(msg.content);
        }
        break;
      case 'DONE':
        this.finalizeAssistantMessage(msg);
        break;
      case 'THINKING':
        if (msg.done) {
          this.finalizeThinkingBlock();
        } else {
          if (!this.isThinking) {
            this.isThinking = true;
            this.currentThinking = '';
            this.showThinkingBlock();
          }
          this.currentThinking += msg.content + '\n';
          if (this.currentThinking.length > 5000) {
            this.currentThinking = this.currentThinking.slice(-5000);
          }
          this.updateThinkingBlock();
        }
        break;
      case 'METADATA':
        this.appendMetadata(msg.text);
        break;
      case 'error':
        this.addAssistantMessage('Error: ' + msg.error);
        break;
    }
  }

  closeWebSocket() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }

  // Output now arrives as clean stream-json events over WebSocket (see
  // handleWSMessage). The old TUI-scraping parser and its ANSI/spinner
  // heuristics were removed when the backend moved to print mode.

  finalizeThinkingBlock() {
    // Mark thinking as completed (don't hide)
    this.isThinking = false;
    const container = document.getElementById('thinking-block');
    if (container) {
      container.classList.remove('collapsed');
      container.classList.add('completed');
      const header = container.querySelector('.thinking-header');
      if (header) {
        const label = header.querySelector('.thinking-label');
        if (label) label.textContent = '思考完成';
      }
      const toggle = container.querySelector('.thinking-toggle');
      if (toggle) toggle.textContent = '✓';
    }
  }

  showThinkingBlock() {
    let container = document.getElementById('thinking-block');
    if (!container) {
      container = document.createElement('div');
      container.id = 'thinking-block';
      container.className = 'thinking-block collapsed';
      container.innerHTML = `
        <div class="thinking-header" onclick="app.toggleThinking()">
          <span class="thinking-icon">💭</span>
          <span class="thinking-label">Thinking...</span>
          <span class="thinking-toggle">▼</span>
        </div>
        <div class="thinking-content"></div>
      `;
      const chatContainer = document.getElementById('chat-messages');
      chatContainer.appendChild(container);
    }
    container.classList.remove('hidden');
    container.classList.add('collapsed');
  }

  updateThinkingBlock() {
    const content = document.querySelector('#thinking-block .thinking-content');
    if (content) {
      content.textContent = this.currentThinking.slice(-2000);
    }
  }

  hideThinkingBlock() {
    const container = document.getElementById('thinking-block');
    if (container) {
      container.remove();
    }
  }

  toggleThinking() {
    const container = document.getElementById('thinking-block');
    if (container) {
      container.classList.toggle('collapsed');
    }
  }

  // Only surface quick-reply buttons for genuine option MENUS, not for every
  // bullet list (explanatory bullets like the permission-mode rundown are long
  // and shouldn't become tappable buttons). Heuristic: a numbered list, or a
  // bullet list whose items are short once markdown is stripped.
  handleOptionsOutput(text) {
    const lines = (text || '').split('\n').map(l => l.trim()).filter(Boolean);

    const numbered = [];
    const bulleted = [];
    for (const line of lines) {
      let m = line.match(/^(?:[-*]\s*)?(\d+)[.)]\s+(.*)$/);
      if (m) { numbered.push(this.stripMarkdown(m[2])); continue; }
      m = line.match(/^[-*•]\s+(.*)$/);
      if (m) bulleted.push(this.stripMarkdown(m[1]));
    }

    let opts = [];
    if (numbered.length >= 2) {
      opts = numbered.filter(t => t && t.length <= 80);
    } else if (bulleted.length >= 2) {
      // Bullets only count as a menu when every item is short.
      const short = bulleted.filter(t => t && t.length <= 40);
      if (short.length === bulleted.length) opts = short;
    }

    if (opts.length >= 2 && opts.length <= 6) {
      this.quickReplies = opts.map((t, i) => ({ key: String(i + 1), text: t }));
      this.showQuickReplies();
    } else {
      this.hideQuickReplies();
    }
  }

  showQuickReplies() {
    const existing = document.getElementById('quick-replies');
    if (existing) existing.remove();
    if (this.quickReplies.length === 0) return;

    const container = document.createElement('div');
    container.id = 'quick-replies';
    container.className = 'quick-replies';

    this.quickReplies.forEach(reply => {
      const btn = document.createElement('button');
      btn.className = 'quick-reply-btn';
      btn.textContent = reply.text;   // full text; CSS clamps to 2 lines
      btn.title = reply.text;
      btn.onclick = () => this.sendQuickReply(reply.key);
      container.appendChild(btn);
    });

    const chatForm = document.getElementById('chat-form');
    chatForm.parentNode.insertBefore(container, chatForm);
  }

  sendQuickReply(key) {
    const option = this.quickReplies.find(r => r.key === key);
    if (option) {
      this.sendQuickReplyText(option.text);
    }
  }

  sendQuickReplyText(text) {
    this.hideQuickReplies();
    this.addUserMessage(text);
    // New turn: reset per-turn tool collection and show the typing indicator
    // until the first streamed token arrives.
    this.turnTools = new Set();
    this.showTypingIndicator();
    this.sendMessageToBackend(text);
  }

  sendMessageToBackend(message) {
    fetch(`${API_BASE}/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.token}`,
        'X-Chat-Id': this.currentChatId || '',
      },
      body: JSON.stringify({
        message,
        sessionId: this.currentSessionId,
        projectHash: this.currentProjectHash,
        projectPath: this.currentProjectPath,
      }),
    }).then(async res => {
      if (res.ok) {
        const data = await res.json();
        // Capture the Claude session id so the next turn resumes correctly.
        if (data.sessionId) this.currentSessionId = data.sessionId;
        if (!this.currentChatId) {
          this.currentChatId = data.chatId;
          this.currentPtyId = data.ptyId;
          this.connectWebSocket(data.chatId, data.ptyId);
        }
      } else {
        this.hideTypingIndicator();
        const data = await res.json().catch(() => ({}));
        this.renderErrorBlock(data.error || `请求失败 (${res.status})`, []);
      }
    }).catch(() => {
      this.hideTypingIndicator();
      this.addAssistantMessage('Error: Failed to send message');
    });
  }

  hideQuickReplies() {
    const existing = document.getElementById('quick-replies');
    if (existing) existing.remove();
    this.quickReplies = [];
  }

  // === Message Display ===
  addUserMessage(text) {
    const container = document.getElementById('chat-messages');
    const bubble = document.createElement('div');
    bubble.className = 'message user';
    bubble.innerHTML = `<div class="message-content">${this.escapeHtml(text)}</div>`;
    container.appendChild(bubble);
    this.scrollToBottom();
    this.messages.push({ role: 'user', content: text });
  }

  addAssistantMessage(text) {
    const container = document.getElementById('chat-messages');
    const bubble = document.createElement('div');
    bubble.className = 'message assistant';
    bubble.innerHTML = `
      <div class="message-content">${this.formatMarkdown(text)}</div>
      <div class="message-meta"></div>
    `;
    container.appendChild(bubble);
    this.scrollToBottom();
    this.messages.push({ role: 'assistant', content: text });
  }

  addToCurrentAssistantMessage(text) {
    const container = document.getElementById('chat-messages');
    let lastMsg = container.querySelector('.message.assistant:last-child');

    if (!lastMsg) {
      this.addAssistantMessage(text);
      return;
    }

    const content = lastMsg.querySelector('.message-content');
    const existingText = content.textContent;
    content.innerHTML = this.formatMarkdown(existingText + '\n' + text);
    this.scrollToBottom();
  }

  // Append a streamed text chunk to the single in-progress assistant bubble,
  // creating the bubble on the first chunk of a turn.
  appendAssistantChunk(text) {
    if (!text) return;
    this.hideTypingIndicator();
    this.hideStatusIndicator();
    if (!this.streamingEl) {
      const container = document.getElementById('chat-messages');
      const bubble = document.createElement('div');
      bubble.className = 'message assistant';
      bubble.innerHTML = `<div class="message-content"></div><div class="message-meta"></div>`;
      container.appendChild(bubble);
      this.streamingEl = bubble;
      this.streamingText = '';
    }
    this.streamingText += text;
    const content = this.streamingEl.querySelector('.message-content');
    content.innerHTML = this.formatMarkdown(this.streamingText);
    this.scrollToBottom();
  }

  // Finalize the current turn's bubble using the authoritative DONE event.
  // `meta` carries the full text plus usage/cost/duration/denials.
  finalizeAssistantMessage(meta) {
    meta = meta || {};
    const finalText = meta.text;
    const text = (finalText && finalText.trim()) ? finalText : this.streamingText;
    this.hideTypingIndicator();

    let bubble = this.streamingEl;
    if (bubble) {
      if (text) {
        bubble.querySelector('.message-content').innerHTML = this.formatMarkdown(text);
      } else {
        bubble.remove();
        bubble = null;
      }
      this.streamingEl = null;
    } else if (text) {
      this.addAssistantMessage(text);
      const c = document.getElementById('chat-messages');
      bubble = c && c.querySelector('.message.assistant:last-child');
    }
    this.streamingText = '';

    if (text) {
      this.messages.push({ role: 'assistant', content: text });
      this.handleOptionsOutput(text);
    }

    // Per-turn metadata footer (tokens / cost / duration / tools).
    if (bubble) this.renderTurnMeta(bubble, meta);

    // Error / denied-permission highlight, attached below the bubble.
    const denials = meta.denials || [];
    if (meta.isError || denials.length) {
      this.renderErrorBlock(meta.isError ? (text || 'The request did not complete.') : '', denials);
    }

    this.turnTools = new Set();
    this.finalizeStatusIndicator();
    this.scrollToBottom();
  }

  // Compact "↑in ↓out · cache · $cost · 6.9s · 🔧 tools" line under a bubble.
  renderTurnMeta(bubble, meta) {
    const metaEl = bubble.querySelector('.message-meta');
    if (!metaEl) return;
    const parts = [];
    const u = meta.usage;
    if (u && (u.input || u.output)) parts.push(`↑${this.fmtNum(u.input)} ↓${this.fmtNum(u.output)}`);
    if (u && u.cacheRead) parts.push(`cache ${this.fmtNum(u.cacheRead)}`);
    if (typeof meta.costUsd === 'number') parts.push(`$${meta.costUsd.toFixed(meta.costUsd < 1 ? 3 : 2)}`);
    if (typeof meta.durationMs === 'number') parts.push(`${(meta.durationMs / 1000).toFixed(1)}s`);
    let html = this.escapeHtml(parts.join(' · '));
    if (this.turnTools.size) {
      html += `<span class="tools-used">🔧 ${[...this.turnTools].map(t => this.escapeHtml(t)).join(' · ')}</span>`;
    }
    if (html) {
      metaEl.innerHTML = html;
      metaEl.classList.add('has-meta');
    }
  }

  renderErrorBlock(message, denials) {
    const container = document.getElementById('chat-messages');
    const block = document.createElement('div');
    block.className = 'error-block';
    let html = '';
    if (message) html += `<div class="error-msg">⚠️ ${this.escapeHtml(message)}</div>`;
    if (denials && denials.length) {
      html += `<div class="error-denials">🚫 被拒绝的工具: ${denials.map(d => this.escapeHtml(d)).join(', ')}</div>`;
    }
    block.innerHTML = html;
    container.appendChild(block);
  }

  fmtNum(n) {
    n = n || 0;
    return n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n);
  }

  appendMetadata(text) {
    const container = document.getElementById('chat-messages');
    let lastMsg = container.querySelector('.message.assistant:last-child');

    if (lastMsg) {
      const metaEl = lastMsg.querySelector('.message-meta');
      if (metaEl) {
        const existing = metaEl.textContent;
        metaEl.textContent = existing ? existing + ' · ' + text : text;
        metaEl.classList.add('has-meta');
      }
    }
  }

  showStatusIndicator(label) {
    // Remove existing status indicator first
    this.hideStatusIndicator();

    const container = document.getElementById('chat-messages');
    const indicator = document.createElement('div');
    indicator.className = 'status-indicator';
    indicator.innerHTML = `<span class="status-dots">·</span><span class="status-label">${this.escapeHtml(label)}</span>`;
    container.appendChild(indicator);
    this.scrollToBottom();
  }

  hideStatusIndicator() {
    const existing = document.querySelector('.status-indicator');
    if (existing) existing.remove();
  }

  finalizeStatusIndicator() {
    // Mark status as completed (don't hide)
    const existing = document.querySelector('.status-indicator');
    if (existing) {
      existing.classList.add('completed');
      const dots = existing.querySelector('.status-dots');
      if (dots) dots.textContent = '✓';
    }
  }

  // Render a useful subset of Markdown. Security: HTML is escaped FIRST, then
  // markdown tokens are turned into tags, so model output can never inject HTML.
  formatMarkdown(text) {
    if (!text) return '';
    // 1. Protect fenced code blocks (```lang ... ```), escaping their content.
    const blocks = [];
    let src = text.replace(/```(\w*)\n?([\s\S]*?)```/g, (_m, lang, code) => {
      const cls = lang ? ` class="language-${lang}"` : '';
      blocks.push(`<pre><code${cls}>${this.escapeHtml(code.replace(/\n$/, ''))}</code></pre>`);
      return ` BLOCK${blocks.length - 1} `;
    });

    // 2. Escape everything else, then apply block + inline transforms line by line.
    src = this.escapeHtml(src);
    const lines = src.split('\n');
    const out = [];
    let listType = null; // 'ul' | 'ol'
    const closeList = () => { if (listType) { out.push(`</${listType}>`); listType = null; } };

    for (let raw of lines) {
      const block = raw.match(/^ BLOCK(\d+) $/);
      if (block) { closeList(); out.push(blocks[+block[1]]); continue; }

      const heading = raw.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        closeList();
        const lvl = Math.min(heading[1].length, 3);
        out.push(`<h${lvl}>${this.inlineMd(heading[2])}</h${lvl}>`);
        continue;
      }
      const quote = raw.match(/^&gt;\s?(.*)$/);
      if (quote) { closeList(); out.push(`<blockquote>${this.inlineMd(quote[1])}</blockquote>`); continue; }

      const ol = raw.match(/^\s*\d+\.\s+(.*)$/);
      const ul = raw.match(/^\s*[-*]\s+(.*)$/);
      if (ol) {
        if (listType !== 'ol') { closeList(); out.push('<ol>'); listType = 'ol'; }
        out.push(`<li>${this.inlineMd(ol[1])}</li>`);
        continue;
      }
      if (ul) {
        if (listType !== 'ul') { closeList(); out.push('<ul>'); listType = 'ul'; }
        out.push(`<li>${this.inlineMd(ul[1])}</li>`);
        continue;
      }

      closeList();
      if (raw.trim() === '') out.push('<br>');
      else out.push(`<div>${this.inlineMd(raw)}</div>`);
    }
    closeList();
    return out.join('');
  }

  // Inline markdown on already-escaped text: code, bold, italic, links.
  inlineMd(s) {
    return s
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
  }

  // Plain-text version of markdown (for quick-reply button labels).
  stripMarkdown(text) {
    return (text || '')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1')
      .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^#{1,6}\s+/, '')
      .trim();
  }

  scrollToBottom(force = false) {
    const container = document.getElementById('chat-messages');
    if (!container) return;
    if (!force && !this.autoScroll) return;
    container.scrollTop = container.scrollHeight;
  }

  // === Typing indicator (between send and first streamed token) ===
  showTypingIndicator() {
    this.hideTypingIndicator();
    const container = document.getElementById('chat-messages');
    if (!container) return;
    const el = document.createElement('div');
    el.className = 'typing-indicator';
    el.id = 'typing-indicator';
    el.innerHTML = '<span></span><span></span><span></span>';
    container.appendChild(el);
    this.autoScroll = true;
    this.scrollToBottom(true);
  }

  hideTypingIndicator() {
    const el = document.getElementById('typing-indicator');
    if (el) el.remove();
  }

  // === Status bar ===
  async loadServerInfo() {
    try {
      const res = await fetch(`${API_BASE}/auth/status`, {
        headers: { Authorization: `Bearer ${this.token}` },
      });
      if (res.ok) {
        const data = await res.json();
        if (data.permissionMode) this.permissionMode = data.permissionMode;
        this.updateStatusBar();
      }
    } catch (err) {
      console.error('Failed to load server info:', err);
    }
  }

  updateStatusBar() {
    const permEl = document.getElementById('perm-mode');
    if (permEl) {
      permEl.textContent = this.permissionMode ? `🔐 ${this.permissionMode}` : '';
      permEl.style.display = this.permissionMode ? '' : 'none';
    }
    const projEl = document.getElementById('project-name');
    if (projEl) {
      const p = this.currentProjectPath || '';
      const base = p ? p.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '';
      projEl.textContent = base ? `📁 ${base}` : '';
      projEl.style.display = base ? '' : 'none';
    }
  }

  setConnState(state) {
    const dot = document.getElementById('conn-dot');
    if (dot) dot.className = `conn-dot ${state}`;
  }

  // === Send Message ===
  async sendMessage() {
    const input = document.getElementById('message-input');
    const message = input.value.trim();

    if (!message) return;

    input.value = '';
    this.sendQuickReplyText(message);
  }
}

document.addEventListener('DOMContentLoaded', () => {
  window.app = new App();
});