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
      const res = await fetch(`${API_BASE}/tunnel/status`);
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
        await fetch(`${API_BASE}/tunnel/stop`, { method: 'POST' });
        this.updateTunnelUI({ active: false });
      } else {
        const res = await fetch(`${API_BASE}/tunnel/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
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
          this.showStatusIndicator(msg.label);
        }
        break;
      case 'MESSAGE':
        if (msg.role === 'user') {
          this.addUserMessage(msg.content);
        } else {
          this.addAssistantMessage(msg.content);
        }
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

  // === Output Parsing ===
  parseOutput(data) {
    // Clean ANSI codes and parse text
    let cleanText = this.stripAnsi(data);

    // Skip empty or control-only text
    if (!cleanText.trim()) return;

    // Detect user input line (starts with "> ")
    if (cleanText.startsWith('> ')) {
      const userInput = cleanText.slice(2).trim();
      if (userInput && userInput.length < 500) {
        this.addUserMessage(userInput);
      }
      return;
    }

    // Filter out status animations and noise
    if (this.isStatusAnimation(cleanText)) {
      const label = this.getStatusAnimationLabel(cleanText);
      if (label) {
        this.showStatusIndicator(label);
      }
      return;
    }

    // Filter cursor-positioned thinking fragments (e.g., "15;22Hthinking")
    if (this.isCursorPositionedText(cleanText)) {
      return;
    }

    // Filter single partial word characters (B, m, i, ng, e, etc.) that come from spinner typing
    if (this.isPartialWord(cleanText)) {
      return;
    }

    // Filter spinner-prefixed typing fragments (e.g., "✢El", "✢Elu", "✢Eluc")
    // These are partial characters being typed after the spinner
    if (this.isSpinnerFragment(cleanText)) {
      const label = this.extractSpinnerLabel(cleanText);
      if (label) {
        this.showStatusIndicator(label);
      }
      return;
    }

    // Filter out progress bars (lines of dashes)
    if (this.isProgressBar(cleanText)) {
      return;
    }

    // Filter out metadata lines (Brewed, Crunched, tokens, etc.)
    const metadataResult = this.extractMetadata(cleanText);
    if (metadataResult.isMetadata) {
      this.appendMetadata(metadataResult.text);
      return;
    }

    // Detect thinking indicators
    if (cleanText.includes('Thinking') || cleanText.includes('thought') || this.isThinking || /thinking/i.test(cleanText)) {
      this.handleThinkingOutput(cleanText);
      return;
    }

    // Detect option patterns (- 1. xxx or - xxx)
    if (/^[\-\•]\s*\d+\./.test(cleanText) || /^[\-\•]\s*(?!Thinking)/.test(cleanText)) {
      this.handleOptionsOutput(cleanText);
      return;
    }

    // Otherwise, treat as assistant message
    if (cleanText.trim()) {
      this.addToCurrentAssistantMessage(cleanText);
    }
  }

  // Get status animation label for display
  getStatusAnimationLabel(text) {
    if (/Whirlpooling/i.test(text)) return 'Whirlpooling';
    if (/Spinning/i.test(text)) return 'Spinning';
    if (/Brewing/i.test(text)) return 'Brewing';
    if (/Crunching/i.test(text)) return 'Crunching';
    if (/thinking/i.test(text)) return 'Thinking';
    if (/^[·⊹\*✢✶✻✽]+$/.test(text)) return '...';
    if (/^[·⊹\*✢✶✻✽]+/.test(text)) {
      const match = text.match(/^[·⊹\*✢✶✻✽]+/);
      return match ? match[0] : null;
    }
    return null;
  }

  // Check if text is a spinner fragment (spinner + partial typed characters)
  isSpinnerFragment(text) {
    // Must start with spinner symbol
    if (!/^[✢✶✻✽*·]/.test(text)) return false;

    // Get the text after spinner
    const afterSpinner = text.replace(/^[✢✶✻✽*·]+/, '');

    // If nothing after spinner, it's a pure spinner
    if (!afterSpinner) return true;


    // If the after-spinner text is short (<=10 chars) and looks like partial typing, treat as fragment
    if (afterSpinner.length <= 10 && /^[a-zA-Z]*$/.test(afterSpinner)) {
      return true;
    }

    // Check for known status words being typed (extended list)
    const knownWords = ['Elucidating', 'Thinking', 'Whirlpooling', 'Spinning', 'Brewing', 'Crunching', 'Propagating', 'Cogitating', 'Evaporating', 'Churning'];
    for (const word of knownWords) {
      if (afterSpinner === word.slice(0, afterSpinner.length)) {
        return true;
      }
    }

    return false;
  }

  // Extract status label from spinner fragment (e.g., "✢El" -> "Elucidating")
  extractSpinnerLabel(text) {
    const afterSpinner = text.replace(/^[✢✶✻✽*·]+/, '').trim();

    // Check for known words being typed
    if (/^El/i.test(afterSpinner)) return 'Elucidating';
    if (/^Th/i.test(afterSpinner)) return 'Thinking';
    if (/^Wh/i.test(afterSpinner)) return 'Whirlpooling';
    if (/^Sp/i.test(afterSpinner)) return 'Spinning';
    if (/^Br/i.test(afterSpinner)) return 'Brewing';
    if (/^Cr/i.test(afterSpinner)) return 'Crunching';
    if (/^Pr/i.test(afterSpinner)) return 'Propagating';
    if (/^Co/i.test(afterSpinner)) return 'Cogitating';
    if (/^Ev/i.test(afterSpinner)) return 'Evaporating';
    if (/^Ch/i.test(afterSpinner)) return 'Churning';

    if (afterSpinner.length <= 3) return '...';
    return null;
  }

  // Check if text is a status animation (Whirlpooling, Spinning, etc.)
  isStatusAnimation(text) {
    const statusPatterns = [
      /^[·⊹\*✢✶✻✽]+/, // Leading animation symbols
      /Whirlpooling/i,
      /Spinning/i,
      /Brewing/i,
      /Crunching/i,
      /^\s*[·⊹\*✢✶✻✽]+\s*(Spinning|Whirlpooling|Brewing|Crunching)/i,
     /^[*·⊹✢✶✻✽]+$/,           // Only animation chars
      /^\s+$/, // Only whitespace
    ];

    // Also catch thinking spinner fragments: "·thinking" or "✢thinking" etc.
    if(/^[·⊹\*✢✶✻✽]+thinking$/i.test(text)) return true;
    if (/^[·⊹\*✢✶✻✽]+\s*thinking$/i.test(text)) return true;

       return statusPatterns.some(p => p.test(text));
  }

  // Check if text is cursor-positioned (e.g., "15;22Hthinking")
  isCursorPositionedText(text) {
    // Pattern: number;numberH followed by text (cursor position command)
    if (/^\d+;\d+H[a-z]+$/i.test(text)) return true;
    // Pattern: number;numberH alone
    if (/^\d+;\d+H$/i.test(text)) return true;
    // Pattern: just number;numberH
    if (/^\d+;\d+Hthinking$/i.test(text)) return true;
    // Pattern: cursor sequence with trailing text like [17;4He
    if (/^\[\d+;\d+H[a-z]/i.test(text)) return true;
    return false;
  }

  // Check if text is a single partial word character from spinner typing
  isPartialWord(text) {
    const trimmed = text.trim();
    // Single character that's a letter or partial word
    if (trimmed.length <= 2 && /^[a-zA-Z]+$/.test(trimmed)) {
      // Common partial words from spinner typing: B, m, i, ng, e, etc.
      const partialWords = ['B', 'm', 'i', 'ng', 'e', 'a', 'u', 'c', 't', 's', 'l', 'r', 'o', 'n'];
      if (partialWords.includes(trimmed)) {
        return true;
      }
    }
    // Short alphanumeric fragments (1-3 chars) that look like partial words
    if (trimmed.length >= 1 && trimmed.length <= 3 && /^[a-zA-Z]+$/.test(trimmed)) {
      return true;
    }
    return false;
  }

  // Check if text is a progress bar line
  isProgressBar(text) {
    // Lines that are mostly dashes with text at the end
    if (/^[-=]+.*esc to interrupt/.test(text)) return true;
    if (/esc to interrupt/.test(text)) return true;
    // Lines of repeated chars that are very long (>50 chars)
    if (/^[_\-\*=|]{50,}$/.test(text)) return true;
    // Shortcuts text fragments
    if (/shortcuts/.test(text)) return true;
    if (/for shortcuts/.test(text)) return true;
    // High effort indicator
    if (/high[\s·-]*effort/i.test(text)) return true;
    if (/higheffort/i.test(text)) return true;
    return false;
  }

  // Extract and filter metadata
  extractMetadata(text) {
    // Patterns for metadata we want to extract
    const metaPatterns = [
      /(\d+\s*tokens?)/i,           // Token counts
      /(\d+s\s*·\s*thinking)/i,    // Timing info
      /(\d+s\s*·\s*(thinking|working))/i,
      /(Brewed|Crunched|Processed|Worked|Elucidating|Cogitated|Churned).*\d+s/i,
      /(thought for \d+s)/i,       // "thought for Xs"
      /^\s*\*\s*Cogitated/, // "* Cogitated for Xs"
      /high[\s·-]*effort/i,         // High effort indicators
    ];

    for (const p of metaPatterns) {
      if (p.test(text)) {
        return { isMetadata: true, text: text.trim() };
      }
    }

    // Filter out lines that are just numbers and symbols
    if (/^[\d\s\·\*✢✶✻✽]+$/.test(text)) {
      return { isMetadata: true, text: text.trim() };
    }

    // Filter pure thinking lines (column-positioned output)
    if (/^thinking$/i.test(text)) return true;

    // Filter corrupted thinking fragments like "in3thinking"
    if (/^in\d*thinking$/i.test(text)) return true;

    return { isMetadata: false, text };
  }

  stripAnsi(text) {
    // Comprehensive ANSI escape sequence removal
    return text
      // CSI sequences: ESC [ ... (letters, numbers, symbols)
      .replace(/\x1b\[[0-9;]*[a-zA-Z;=<?>!@]/g, '')
      // CSI private sequences: ESC [ ? ... (common in terminal status)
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

  handleThinkingOutput(text) {
    // If text is mostly thinking noise, skip it entirely
    if (this.isThinkingNoise(text)) {
      return;
    }

    // Check if thinking just started
    if (text.includes('Thinking') || text.match(/正在/i)) {
      this.isThinking = true;
      this.currentThinking = '';
      this.showThinkingBlock();
    }

    // Accumulate thinking content
    if (this.isThinking) {
      this.currentThinking += text + '\n';
      this.updateThinkingBlock();

      // Check if thinking ended - look for actual response starting
      if (text.includes('Done') || text.match(/^>.*$/m)) {
        this.finalizeThinking();
      }
    }
  }

  // Check if text is mostly thinking noise (repetitive thinking fragments)
  isThinkingNoise(text) {
    // Pure thinking repetitions
    if (/^thinking+$/i.test(text)) return true;
    if (/^thinking[＊*+]+$/i.test(text)) return true;

    // Spinner + thinking fragments: "·thinking", "✢thinking", "✻thinking" etc.
    if(/^[·⊹\*✢✶✻✽]+\s*thinking$/i.test(text)) return true;
    if (/^thinking\s*[·⊹\*✢✶✻✽]+$/i.test(text)) return true;

    // Text that is mostly the word "thinking" with minimal other content
    const thinkingCount = (text.match(/thinking/gi) || []).length;
    const totalChars = text.replace(/\s/g, '').length;
    if (thinkingCount > 3 && thinkingCount / totalChars > 0.5) return true;

    // Short fragments that are just thinking variations
    if (text.length < 20 && /^[a-z]+thinking[a-z]*$/i.test(text)) return true;

    // Fragments with random prefixes/suffixes on thinking
    if (/^[a-z0-9]+thinking$/i.test(text)) return true;
    if (/^thinking[a-z0-9]+$/i.test(text)) return true;

    // Corrupted thinking fragments like "in3thinking", "inthinking"
    if (/^in\d*thinking$/i.test(text)) return true;
    if (/^think[a-z0-9]+$/i.test(text)) return true;

    return false;
  }

  finalizeThinking() {
    this.isThinking = false;
    this.hideThinkingBlock();
  }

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

  handleOptionsOutput(text) {
    // Extract options from bullet points or numbered list
    const options = [];

    // Match numbered: - 1. xxx, - 2. xxx
    const numberedMatches = text.matchAll(/[\-\•]\s*(\d+)\.\s*(.+?)(?=\n|$)/g);
    for (const match of numberedMatches) {
      options.push({ key: match[1], text: match[2].trim() });
    }

    // Match bullet: - xxx (without number)
    if (options.length === 0) {
      const bulletMatches = text.matchAll(/[\-\•]\s*(.+?)(?=\n|$)/g);
      for (const match of bulletMatches) {
        const text = match[1].trim();
        if (text && text.length < 50) {
          options.push({ key: String(options.length + 1), text });
        }
      }
    }

    if (options.length > 0 && options.length <= 6) {
      this.quickReplies = options;
      this.showQuickReplies();
    }
  }

  showQuickReplies() {
    // Remove existing
    const existing = document.getElementById('quick-replies');
    if (existing) existing.remove();

    if (this.quickReplies.length === 0) return;

    const container = document.createElement('div');
    container.id = 'quick-replies';
    container.className = 'quick-replies';

    this.quickReplies.forEach(reply => {
      const btn = document.createElement('button');
      btn.className = 'quick-reply-btn';
      btn.textContent = reply.text.substring(0, 25) + (reply.text.length > 25 ? '...' : '');
      btn.title = reply.text;
      btn.onclick = () => {
        this.sendQuickReply(reply.key);
      };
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
    }).then(res => {
      if (res.ok) {
        const data = res.json();
        if (!this.currentChatId) {
          this.currentChatId = data.chatId;
          this.currentPtyId = data.ptyId;
          this.connectWebSocket(data.chatId, data.ptyId);
        }
      }
    }).catch(() => {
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

  formatMarkdown(text) {
    // Simple markdown formatting
    let html = this.escapeHtml(text);

    // Code blocks
    html = html.replace(/```([\s\S]*?)```/g, '<pre><code>$1</code></pre>');

    // Inline code
    html = html.replace(/`([^`]+)`/g, '<code>$1</code>');

    // Bold
    html = html.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');

    // Italic
    html = html.replace(/\*([^*]+)\*/g, '<em>$1</em>');

    // Line breaks
    html = html.replace(/\n/g, '<br>');

    return html;
  }

  scrollToBottom() {
    const container = document.getElementById('chat-messages');
    if (container) {
      container.scrollTop = container.scrollHeight;
    }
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