// Spinner characters used by Claude Code
const SPINNER_CHARS = /^[✢✶✻✽*·⊹＊＋]/;

export type ParsedEvent =
  | { type: 'STATUS'; label: string; completed: boolean }
  | { type: 'MESSAGE'; role: 'user' | 'assistant'; content: string }
  | { type: 'THINKING'; content: string; done: boolean }
  | { type: 'METADATA'; text: string };

export class AnsiParser {
  // Metadata patterns - token counts, timing info
  private static readonly METADATA_PATTERNS = [
    /\d+\s*tokens?/i,
    /\d+s\s*·\s*thinking/i,
    /(Brewed|Crunched|Processed|Worked|Elucidating|Cogitated|Churned|Baked).*\d+s/i,
    /high\s*·\s*\/effort/i,
    /shortcuts.*\d+tokens/i,
  ];

  // Status words we recognize
  private static readonly STATUS_PATTERNS = [
    /^(Sautéing|Reticulating|Synthesizing|Processing|Thinking|Composing|Herding|Galloping|Brewing|Crunching|Cogitating|Churning|Flummoxing|Combobulating|Drizzling|Evaporating|Beaming)/i,
    /^[*✢✶✻✽·]+\s*[A-Za-z]+(?:ing|ed)?/,
  ];

  parse(rawData: string): ParsedEvent[] {
    const events: ParsedEvent[] = [];
    const text = this.stripAnsi(rawData);

    if (!text.trim()) return events;

    // 1. User input - starts with "> "
    if (text.startsWith('> ')) {
      events.push({ type: 'MESSAGE', role: 'user', content: this.cleanUserInput(text) });
      return events;
    }

    // 2. AI response - starts with "●"
    if (text.startsWith('●')) {
      events.push({ type: 'MESSAGE', role: 'assistant', content: this.cleanAiOutput(text) });
      return events;
    }

    // 3. Status animation - spinner + status word
    if (this.isStatusAnimation(text)) {
      const label = this.extractStatusLabel(text);
      if (label) {
        events.push({ type: 'STATUS', label, completed: false });
      }
      return events;
    }

    // 4. Metadata - token counts, timing
    if (this.isMetadata(text)) {
      events.push({ type: 'METADATA', text: text.trim() });
      return events;
    }

    // 5. Everything else - discard (thinking fragments, spinner typing, etc.)
    return events;
  }

  private isStatusAnimation(text: string): boolean {
    return AnsiParser.STATUS_PATTERNS.some(p => p.test(text));
  }

  private extractStatusLabel(text: string): string | null {
    for (const pattern of AnsiParser.STATUS_PATTERNS) {
      const match = text.match(pattern);
      if (match) {
        // Extract the word part (remove spinner prefix if any)
        const word = match[0].replace(/^[*✢✶✻✽·]+\s*/, '');
        return word;
      }
    }
    return null;
  }

  private isMetadata(text: string): boolean {
    return AnsiParser.METADATA_PATTERNS.some(p => p.test(text));
  }

  private cleanUserInput(text: string): string {
    // Remove trailing spinner chars and whitespace
    return text.slice(2).replace(/[*✢✶✻✽·]+\s*$/, '').trim();
  }

  private cleanAiOutput(text: string): string {
    // 只取第一行作为消息内容（去掉元数据和分隔线）
    let msg = text.split('\n')[0];
    // 去掉 ● 前缀
    msg = msg.replace(/^●/, '').trim();
    // 去掉尾部元数据（如 "✻ Baked for 2s"）
    msg = msg.replace(/\s*[*✢✶✻✽·]+\s*[A-Za-z]+\s*(?:for\s*\d+s)?$/i, '');
    return msg.trim();
  }

  private stripAnsi(text: string): string {
    return text
      // CSI sequences
      .replace(/\x1b\[[0-9;]*[a-zA-Z;=<?>!@]/g, '')
      // CSI private sequences
      .replace(/\x1b\[[?][0-9;]*[a-zA-Z]/g, '')
      // Erase in Line (ESC[K or ESC[0K, ESC[1K, ESC[2K)
      .replace(/\x1b\[[012]?K/g, '')
      // Cursor position sequences like [19;1H, [22;1H
      .replace(/\[\d+;\d+H/g, '')
      // Field separator
      .replace(/\x1b\[1C/g, ' ')
      // Other CSI separators
      .replace(/\x1b\[\d+C/g, ' ')
      // OSC sequences
      .replace(/\x1b\][^\x07]*\x07/g, '')
      // OSC sequences with ST
      .replace(/\x1b\]([^\x1b]|\x1b(?!\]))*$/gm, '')
      // RIS
      .replace(/\x1b[cC]/g, '')
      // Remove any remaining ESC
      .replace(/\x1b/g, '')
      // Remove leftover bracket patterns (like [K, [?25h, etc)
      .replace(/\[[\?;\d]*[a-zA-Z]/g, '')
      // Remove carriage returns
      .replace(/\r/g, '')
      // Normalize multiple newlines
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  flush(): ParsedEvent[] {
    return [];
  }
}