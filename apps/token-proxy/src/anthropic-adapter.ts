export interface SseEvent {
  event: string;
  data: string;
}

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
}

/**
 * Incremental chunk-safe SSE parser handling arbitrary chunk boundaries and UTF-8 splits.
 */
export class SseParser {
  private readonly decoder = new TextDecoder('utf-8');
  private buffer = '';
  private currentEvent = '';
  private dataLines: string[] = [];

  feed(chunk: Uint8Array): SseEvent[] {
    this.buffer += this.decoder.decode(chunk, { stream: true });
    return this.drainLines(false);
  }

  flush(): SseEvent[] {
    this.buffer += this.decoder.decode();
    return this.drainLines(true);
  }

  private drainLines(isFlush: boolean): SseEvent[] {
    const events: SseEvent[] = [];
    const normalized = this.buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const parts = normalized.split('\n');

    if (isFlush) {
      this.buffer = '';
    } else {
      this.buffer = parts.pop() ?? '';
    }

    for (const line of parts) {
      if (line === '') {
        if (this.dataLines.length > 0 || this.currentEvent !== '') {
          events.push({
            event: this.currentEvent || 'message',
            data: this.dataLines.join('\n'),
          });
          this.currentEvent = '';
          this.dataLines = [];
        }
        continue;
      }

      if (line.startsWith(':')) {
        continue;
      }

      const colonIdx = line.indexOf(':');
      const field = colonIdx === -1 ? line : line.slice(0, colonIdx);
      let value = colonIdx === -1 ? '' : line.slice(colonIdx + 1);
      if (value.startsWith(' ')) {
        value = value.slice(1);
      }

      if (field === 'event') {
        this.currentEvent = value;
      } else if (field === 'data') {
        this.dataLines.push(value);
      }
    }

    if (isFlush && (this.dataLines.length > 0 || this.currentEvent !== '')) {
      events.push({
        event: this.currentEvent || 'message',
        data: this.dataLines.join('\n'),
      });
      this.currentEvent = '';
      this.dataLines = [];
    }

    return events;
  }
}

export function sumAnthropicInputTokens(
  usage: Record<string, unknown> | undefined,
): number | null {
  if (!usage) {
    return null;
  }
  const hasBase = typeof usage['input_tokens'] === 'number';
  const hasCacheCreate = typeof usage['cache_creation_input_tokens'] === 'number';
  const hasCacheRead = typeof usage['cache_read_input_tokens'] === 'number';
  if (!hasBase && !hasCacheCreate && !hasCacheRead) {
    return null;
  }
  const base = hasBase ? (usage['input_tokens'] as number) : 0;
  const cacheCreate = hasCacheCreate ? (usage['cache_creation_input_tokens'] as number) : 0;
  const cacheRead = hasCacheRead ? (usage['cache_read_input_tokens'] as number) : 0;
  return base + cacheCreate + cacheRead;
}

export class AnthropicUsageTracker {
  private readonly parser = new SseParser();
  inputTokens = 0;
  outputTokens = 0;

  feed(chunk: Uint8Array): void {
    for (const evt of this.parser.feed(chunk)) {
      this.processEvent(evt);
    }
  }

  flush(): TokenUsage {
    for (const evt of this.parser.flush()) {
      this.processEvent(evt);
    }
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
    };
  }

  private processEvent(evt: SseEvent): void {
    if (!evt.data || evt.data === '[DONE]') {
      return;
    }
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(evt.data) as Record<string, any>;
    } catch {
      return;
    }

    const eventType = evt.event !== 'message' ? evt.event : String(parsed['type'] ?? '');
    if (eventType === 'message_start') {
      const usage = parsed['message']?.['usage'] as Record<string, unknown> | undefined;
      if (usage) {
        const totalIn = sumAnthropicInputTokens(usage);
        if (totalIn !== null) {
          this.inputTokens = totalIn;
        }
        if (typeof usage['output_tokens'] === 'number' && this.outputTokens === 0) {
          this.outputTokens = usage['output_tokens'];
        }
      }
    } else if (eventType === 'message_delta') {
      const usage = parsed['usage'] as Record<string, unknown> | undefined;
      if (usage) {
        const totalIn = sumAnthropicInputTokens(usage);
        if (totalIn !== null) {
          this.inputTokens = totalIn;
        }
        if (typeof usage['output_tokens'] === 'number') {
          this.outputTokens = usage['output_tokens'];
        }
      }
    }
  }
}

export class OpenAiUsageTracker {
  private readonly parser = new SseParser();
  inputTokens = 0;
  outputTokens = 0;

  feed(chunk: Uint8Array): void {
    for (const evt of this.parser.feed(chunk)) {
      this.processEvent(evt);
    }
  }

  flush(): TokenUsage {
    for (const evt of this.parser.flush()) {
      this.processEvent(evt);
    }
    return {
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
    };
  }

  private processEvent(evt: SseEvent): void {
    if (!evt.data || evt.data === '[DONE]') {
      return;
    }
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(evt.data) as Record<string, any>;
    } catch {
      return;
    }
    const usage = parsed['usage'] as Record<string, unknown> | undefined;
    if (usage) {
      if (typeof usage['prompt_tokens'] === 'number') {
        this.inputTokens = usage['prompt_tokens'];
      } else if (typeof usage['input_tokens'] === 'number') {
        this.inputTokens = usage['input_tokens'];
      }
      if (typeof usage['completion_tokens'] === 'number') {
        this.outputTokens = usage['completion_tokens'];
      } else if (typeof usage['output_tokens'] === 'number') {
        this.outputTokens = usage['output_tokens'];
      }
    }
  }
}

function extractTextFromAnthropicContent(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
    if (block && typeof block === 'object' && (block as any).type === 'text') {
      parts.push(String((block as any).text ?? ''));
    }
  }
  return parts.join('');
}

function mapFinishReasonToAnthropicStopReason(reason: unknown): string {
  switch (reason) {
    case 'length':
      return 'max_tokens';
    case 'tool_calls':
      return 'tool_use';
    case 'stop':
    case 'content_filter':
    default:
      return 'end_turn';
  }
}

/**
 * Translates an Anthropic `/v1/messages` request body into an OpenAI `/v1/chat/completions` body.
 */
export function anthropicToOpenAiRequest(
  body: Record<string, unknown>,
  targetModel: string,
  clampedMaxTokens: bigint,
  stream: boolean,
): Record<string, unknown> {
  const openAiMessages: Array<Record<string, unknown>> = [];

  if (body['system'] !== undefined) {
    const sysText = extractTextFromAnthropicContent(body['system']);
    if (sysText.length > 0) {
      openAiMessages.push({ role: 'system', content: sysText });
    }
  }

  const rawMessages = Array.isArray(body['messages']) ? body['messages'] : [];
  for (const msg of rawMessages) {
    if (!msg || typeof msg !== 'object') {
      continue;
    }
    const m = msg as Record<string, unknown>;
    const role = String(m['role'] ?? 'user');
    const content = m['content'];

    if (typeof content === 'string') {
      openAiMessages.push({ role, content });
      continue;
    }

    if (!Array.isArray(content)) {
      continue;
    }

    if (role === 'assistant') {
      const textParts: string[] = [];
      const toolCalls: Array<Record<string, unknown>> = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b['type'] === 'text') {
          textParts.push(String(b['text'] ?? ''));
        } else if (b['type'] === 'tool_use') {
          toolCalls.push({
            id: String(b['id'] ?? ''),
            type: 'function',
            function: {
              name: String(b['name'] ?? ''),
              arguments: JSON.stringify(b['input'] ?? {}),
            },
          });
        }
      }
      const assistantMsg: Record<string, unknown> = {
        role: 'assistant',
        content: textParts.length > 0 ? textParts.join('') : null,
      };
      if (toolCalls.length > 0) {
        assistantMsg['tool_calls'] = toolCalls;
      }
      openAiMessages.push(assistantMsg);
    } else {
      const textParts: Array<Record<string, unknown>> = [];
      const toolResults: Array<Record<string, unknown>> = [];
      for (const block of content) {
        if (!block || typeof block !== 'object') continue;
        const b = block as Record<string, unknown>;
        if (b['type'] === 'text') {
          textParts.push({ type: 'text', text: String(b['text'] ?? '') });
        } else if (b['type'] === 'tool_result') {
          const resultContent =
            typeof b['content'] === 'string'
              ? b['content']
              : extractTextFromAnthropicContent(b['content']);
          toolResults.push({
            role: 'tool',
            tool_call_id: String(b['tool_use_id'] ?? ''),
            content: resultContent,
          });
        }
      }
      for (const tr of toolResults) {
        openAiMessages.push(tr);
      }
      if (textParts.length > 0) {
        openAiMessages.push({
          role,
          content: textParts.length === 1 ? textParts[0]!['text'] : textParts,
        });
      }
    }
  }

  const out: Record<string, unknown> = {
    model: targetModel,
    messages: openAiMessages,
    max_tokens: Number(clampedMaxTokens),
    stream,
  };

  if (stream) {
    out['stream_options'] = { include_usage: true };
  }
  if (typeof body['temperature'] === 'number') {
    out['temperature'] = body['temperature'];
  }
  if (typeof body['top_p'] === 'number') {
    out['top_p'] = body['top_p'];
  }
  if (Array.isArray(body['stop_sequences']) && body['stop_sequences'].length > 0) {
    out['stop'] = body['stop_sequences'];
  }
  if (Array.isArray(body['tools'])) {
    out['tools'] = body['tools'].map((tool) => {
      const t = (tool ?? {}) as Record<string, unknown>;
      return {
        type: 'function',
        function: {
          name: t['name'],
          description: t['description'],
          parameters: t['input_schema'] ?? { type: 'object', properties: {} },
        },
      };
    });
  }
  if (body['tool_choice'] && typeof body['tool_choice'] === 'object') {
    const tc = body['tool_choice'] as Record<string, unknown>;
    if (tc['type'] === 'auto') {
      out['tool_choice'] = 'auto';
    } else if (tc['type'] === 'any') {
      out['tool_choice'] = 'required';
    } else if (tc['type'] === 'tool' && typeof tc['name'] === 'string') {
      out['tool_choice'] = { type: 'function', function: { name: tc['name'] } };
    }
  }

  return out;
}

/**
 * Translates an OpenAI `/v1/chat/completions` JSON response into Anthropic `/v1/messages` format.
 */
export function openAiToAnthropicResponse(
  openAiJson: Record<string, any>,
  requestedModel: string,
): { body: Record<string, unknown>; usage: TokenUsage } {
  const choice = Array.isArray(openAiJson['choices']) ? openAiJson['choices'][0] : undefined;
  const message = choice?.['message'] as Record<string, any> | undefined;
  const contentBlocks: Array<Record<string, unknown>> = [];

  if (typeof message?.['content'] === 'string' && message['content'].length > 0) {
    contentBlocks.push({ type: 'text', text: message['content'] });
  }

  if (Array.isArray(message?.['tool_calls'])) {
    for (const tc of message['tool_calls'] as Array<Record<string, any>>) {
      let parsedArgs: unknown = {};
      const rawArgs = tc?.['function']?.['arguments'];
      if (typeof rawArgs === 'string' && rawArgs.length > 0) {
        try {
          parsedArgs = JSON.parse(rawArgs);
        } catch {
          parsedArgs = { raw: rawArgs };
        }
      }
      contentBlocks.push({
        type: 'tool_use',
        id: String(tc['id'] ?? ''),
        name: String(tc?.['function']?.['name'] ?? ''),
        input: parsedArgs,
      });
    }
  }

  const rawUsage = openAiJson['usage'] as Record<string, unknown> | undefined;
  const inputTokens =
    typeof rawUsage?.['prompt_tokens'] === 'number'
      ? rawUsage['prompt_tokens']
      : typeof rawUsage?.['input_tokens'] === 'number'
        ? rawUsage['input_tokens']
        : 0;
  const outputTokens =
    typeof rawUsage?.['completion_tokens'] === 'number'
      ? rawUsage['completion_tokens']
      : typeof rawUsage?.['output_tokens'] === 'number'
        ? rawUsage['output_tokens']
        : 0;

  return {
    body: {
      id: String(openAiJson['id'] ?? 'msg_proxy'),
      type: 'message',
      role: 'assistant',
      model: String(openAiJson['model'] ?? requestedModel),
      content: contentBlocks,
      stop_reason: mapFinishReasonToAnthropicStopReason(choice?.['finish_reason']),
      stop_sequence: null,
      usage: {
        input_tokens: inputTokens,
        output_tokens: outputTokens,
      },
    },
    usage: { inputTokens, outputTokens },
  };
}

function formatSse(event: string, data: unknown): Uint8Array {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  return new TextEncoder().encode(payload);
}

/**
 * Incrementally converts OpenAI Chat Completions SSE chunks into Anthropic Messages SSE events
 * while tracking exact input/output token counts for reservation settlement.
 */
export class OpenAiToAnthropicSseTranslator {
  private readonly parser = new SseParser();
  private started = false;
  private textBlockOpen = false;
  private nextBlockIndex = 0;
  private textBlockIndex = 0;
  private readonly toolBlocks = new Map<
    number,
    { blockIndex: number; id: string; name: string }
  >();
  private stopReason = 'end_turn';
  private finished = false;
  inputTokens = 0;
  outputTokens = 0;

  constructor(private readonly requestedModel: string) {}

  feed(chunk: Uint8Array): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (const evt of this.parser.feed(chunk)) {
      this.handleEvent(evt, out);
    }
    return out;
  }

  flush(): { chunks: Uint8Array[]; usage: TokenUsage } {
    const out: Uint8Array[] = [];
    for (const evt of this.parser.flush()) {
      this.handleEvent(evt, out);
    }
    this.emitFinish(out);
    return {
      chunks: out,
      usage: {
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
      },
    };
  }

  private ensureStarted(out: Uint8Array[], id?: string, model?: string): void {
    if (this.started) {
      return;
    }
    this.started = true;
    out.push(
      formatSse('message_start', {
        type: 'message_start',
        message: {
          id: id ?? 'msg_proxy',
          type: 'message',
          role: 'assistant',
          model: model ?? this.requestedModel,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: this.inputTokens,
            output_tokens: 0,
          },
        },
      }),
    );
  }

  private closeTextBlock(out: Uint8Array[]): void {
    if (!this.textBlockOpen) {
      return;
    }
    this.textBlockOpen = false;
    out.push(
      formatSse('content_block_stop', {
        type: 'content_block_stop',
        index: this.textBlockIndex,
      }),
    );
  }

  private emitFinish(out: Uint8Array[]): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.ensureStarted(out);
    this.closeTextBlock(out);
    for (const tb of this.toolBlocks.values()) {
      out.push(
        formatSse('content_block_stop', {
          type: 'content_block_stop',
          index: tb.blockIndex,
        }),
      );
    }
    this.toolBlocks.clear();

    out.push(
      formatSse('message_delta', {
        type: 'message_delta',
        delta: {
          stop_reason: this.stopReason,
          stop_sequence: null,
        },
        usage: {
          input_tokens: this.inputTokens,
          output_tokens: this.outputTokens,
        },
      }),
    );
    out.push(formatSse('message_stop', { type: 'message_stop' }));
  }

  private handleEvent(evt: SseEvent, out: Uint8Array[]): void {
    if (!evt.data) {
      return;
    }
    if (evt.data === '[DONE]') {
      this.emitFinish(out);
      return;
    }

    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(evt.data) as Record<string, any>;
    } catch {
      return;
    }

    const usage = parsed['usage'] as Record<string, unknown> | undefined;
    if (usage) {
      if (typeof usage['prompt_tokens'] === 'number') {
        this.inputTokens = usage['prompt_tokens'];
      } else if (typeof usage['input_tokens'] === 'number') {
        this.inputTokens = usage['input_tokens'];
      }
      if (typeof usage['completion_tokens'] === 'number') {
        this.outputTokens = usage['completion_tokens'];
      } else if (typeof usage['output_tokens'] === 'number') {
        this.outputTokens = usage['output_tokens'];
      }
    }

    this.ensureStarted(
      out,
      typeof parsed['id'] === 'string' ? parsed['id'] : undefined,
      typeof parsed['model'] === 'string' ? parsed['model'] : undefined,
    );

    const choice = Array.isArray(parsed['choices']) ? parsed['choices'][0] : undefined;
    if (!choice) {
      return;
    }

    const delta = choice['delta'] as Record<string, any> | undefined;
    if (delta) {
      if (typeof delta['content'] === 'string' && delta['content'].length > 0) {
        if (!this.textBlockOpen) {
          this.textBlockIndex = this.nextBlockIndex++;
          this.textBlockOpen = true;
          out.push(
            formatSse('content_block_start', {
              type: 'content_block_start',
              index: this.textBlockIndex,
              content_block: { type: 'text', text: '' },
            }),
          );
        }
        out.push(
          formatSse('content_block_delta', {
            type: 'content_block_delta',
            index: this.textBlockIndex,
            delta: { type: 'text_delta', text: delta['content'] },
          }),
        );
      }

      if (Array.isArray(delta['tool_calls'])) {
        this.closeTextBlock(out);
        for (const tc of delta['tool_calls'] as Array<Record<string, any>>) {
          const toolIdx = typeof tc['index'] === 'number' ? tc['index'] : 0;
          let entry = this.toolBlocks.get(toolIdx);
          if (!entry) {
            entry = {
              blockIndex: this.nextBlockIndex++,
              id: String(tc['id'] ?? `toolu_${toolIdx}`),
              name: String(tc?.['function']?.['name'] ?? ''),
            };
            this.toolBlocks.set(toolIdx, entry);
            out.push(
              formatSse('content_block_start', {
                type: 'content_block_start',
                index: entry.blockIndex,
                content_block: {
                  type: 'tool_use',
                  id: entry.id,
                  name: entry.name,
                  input: {},
                },
              }),
            );
          }
          const partialJson = tc?.['function']?.['arguments'];
          if (typeof partialJson === 'string' && partialJson.length > 0) {
            out.push(
              formatSse('content_block_delta', {
                type: 'content_block_delta',
                index: entry.blockIndex,
                delta: { type: 'input_json_delta', partial_json: partialJson },
              }),
            );
          }
        }
      }
    }

    if (choice['finish_reason']) {
      this.stopReason = mapFinishReasonToAnthropicStopReason(choice['finish_reason']);
    }
  }
}

function parseToolArgumentsJson(rawArgs: unknown): unknown {
  if (rawArgs && typeof rawArgs === 'object') {
    return rawArgs;
  }
  if (typeof rawArgs === 'string' && rawArgs.trim().length > 0) {
    try {
      return JSON.parse(rawArgs);
    } catch {
      return { raw: rawArgs };
    }
  }
  return {};
}

function appendAnthropicUserBlock(
  anthropicMessages: Array<Record<string, unknown>>,
  block: Record<string, unknown>,
): void {
  const last = anthropicMessages[anthropicMessages.length - 1];
  if (last && last['role'] === 'user') {
    if (Array.isArray(last['content'])) {
      (last['content'] as Array<Record<string, unknown>>).push(block);
      return;
    }
    if (typeof last['content'] === 'string') {
      last['content'] = [
        ...(last['content'].length > 0 ? [{ type: 'text', text: last['content'] }] : []),
        block,
      ];
      return;
    }
  }
  anthropicMessages.push({
    role: 'user',
    content: [block],
  });
}

function extractOpenAiMessageText(content: unknown): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === 'object' && (part as any).type === 'text') {
      parts.push(String((part as any).text ?? ''));
    }
  }
  return parts.join('');
}

/**
 * Translates an OpenAI `/v1/chat/completions` request body to Anthropic `/v1/messages` format
 * when an OpenAI-protocol request routes to a native `anthropic` provider key.
 */
export function openAiToAnthropicRequest(
  body: Record<string, unknown>,
  targetModel: string,
  clampedMaxTokens: bigint,
  stream: boolean,
): Record<string, unknown> {
  const rawMessages = Array.isArray(body['messages']) ? body['messages'] : [];
  const systemParts: string[] = [];
  const anthropicMessages: Array<Record<string, unknown>> = [];

  for (const msg of rawMessages) {
    if (!msg || typeof msg !== 'object') continue;
    const m = msg as Record<string, unknown>;
    const role = String(m['role'] ?? 'user');
    if (role === 'system' || role === 'developer') {
      const sysText = extractOpenAiMessageText(m['content']);
      if (sysText.length > 0) {
        systemParts.push(sysText);
      }
      continue;
    }

    if (role === 'tool') {
      const toolResultBlock: Record<string, unknown> = {
        type: 'tool_result',
        tool_use_id: String(m['tool_call_id'] ?? ''),
        content: extractOpenAiMessageText(m['content']),
      };
      appendAnthropicUserBlock(anthropicMessages, toolResultBlock);
      continue;
    }

    if (role === 'assistant') {
      const contentBlocks: Array<Record<string, unknown>> = [];
      const text = extractOpenAiMessageText(m['content']);
      if (text.length > 0) {
        contentBlocks.push({ type: 'text', text });
      }
      if (Array.isArray(m['tool_calls'])) {
        for (const tc of m['tool_calls'] as Array<Record<string, any>>) {
          const fn = (tc?.['function'] ?? {}) as Record<string, unknown>;
          contentBlocks.push({
            type: 'tool_use',
            id: String(tc?.['id'] ?? ''),
            name: String(fn['name'] ?? ''),
            input: parseToolArgumentsJson(fn['arguments']),
          });
        }
      }
      anthropicMessages.push({
        role: 'assistant',
        content: contentBlocks.length > 0 ? contentBlocks : '',
      });
      continue;
    }

    const content = m['content'];
    if (typeof content === 'string') {
      const last = anthropicMessages[anthropicMessages.length - 1];
      if (last && last['role'] === 'user') {
        appendAnthropicUserBlock(anthropicMessages, { type: 'text', text: content });
      } else {
        anthropicMessages.push({ role: 'user', content });
      }
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (!part || typeof part !== 'object') continue;
        const p = part as Record<string, unknown>;
        if (p['type'] === 'text') {
          appendAnthropicUserBlock(anthropicMessages, {
            type: 'text',
            text: String(p['text'] ?? ''),
          });
        }
      }
    } else {
      anthropicMessages.push({ role: 'user', content: '' });
    }
  }

  const out: Record<string, unknown> = {
    model: targetModel,
    max_tokens: Number(clampedMaxTokens),
    messages: anthropicMessages,
    stream,
  };
  if (systemParts.length > 0) {
    out['system'] = systemParts.join('\n\n');
  }
  if (typeof body['temperature'] === 'number') {
    out['temperature'] = body['temperature'];
  }
  if (typeof body['top_p'] === 'number') {
    out['top_p'] = body['top_p'];
  }
  if (body['stop'] !== undefined) {
    out['stop_sequences'] = Array.isArray(body['stop']) ? body['stop'] : [body['stop']];
  }
  if (Array.isArray(body['tools']) && body['tools'].length > 0) {
    out['tools'] = body['tools'].map((tool) => {
      const t = (tool ?? {}) as Record<string, any>;
      const fn = (t['function'] ?? t) as Record<string, unknown>;
      const mapped: Record<string, unknown> = {
        name: String(fn['name'] ?? ''),
        input_schema: fn['parameters'] ?? { type: 'object', properties: {} },
      };
      if (typeof fn['description'] === 'string') {
        mapped['description'] = fn['description'];
      }
      return mapped;
    });
  }
  if (body['tool_choice'] !== undefined) {
    const tc = body['tool_choice'];
    if (tc === 'auto') {
      out['tool_choice'] = { type: 'auto' };
    } else if (tc === 'required') {
      out['tool_choice'] = { type: 'any' };
    } else if (tc === 'none') {
      out['tool_choice'] = { type: 'none' };
    } else if (tc && typeof tc === 'object') {
      const obj = tc as Record<string, any>;
      const name = obj['function']?.['name'] ?? obj['name'];
      if (typeof name === 'string' && name.length > 0) {
        out['tool_choice'] = { type: 'tool', name };
      }
    }
  }
  return out;
}

/**
 * Translates an Anthropic `/v1/messages` JSON response into OpenAI `/v1/chat/completions` format.
 */
export function anthropicToOpenAiResponse(
  anthropicJson: Record<string, any>,
  requestedModel: string,
): { body: Record<string, unknown>; usage: TokenUsage } {
  const text = extractTextFromAnthropicContent(anthropicJson['content']);
  const toolCalls: Array<Record<string, unknown>> = [];
  if (Array.isArray(anthropicJson['content'])) {
    for (const block of anthropicJson['content'] as Array<Record<string, unknown>>) {
      if (block && block['type'] === 'tool_use') {
        toolCalls.push({
          id: String(block['id'] ?? ''),
          type: 'function',
          function: {
            name: String(block['name'] ?? ''),
            arguments: JSON.stringify(block['input'] ?? {}),
          },
        });
      }
    }
  }

  const rawUsage = anthropicJson['usage'] as Record<string, unknown> | undefined;
  const inputTokens = sumAnthropicInputTokens(rawUsage) ?? 0;
  const outputTokens =
    typeof rawUsage?.['output_tokens'] === 'number' ? rawUsage['output_tokens'] : 0;

  const message: Record<string, unknown> = {
    role: 'assistant',
    content: text.length > 0 ? text : toolCalls.length > 0 ? null : '',
  };
  if (toolCalls.length > 0) {
    message['tool_calls'] = toolCalls;
  }

  const stopReason = anthropicJson['stop_reason'];
  const finishReason =
    stopReason === 'max_tokens'
      ? 'length'
      : stopReason === 'tool_use'
        ? 'tool_calls'
        : 'stop';

  return {
    body: {
      id: String(anthropicJson['id'] ?? 'chatcmpl_proxy'),
      object: 'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model: String(anthropicJson['model'] ?? requestedModel),
      choices: [
        {
          index: 0,
          message,
          finish_reason: finishReason,
        },
      ],
      usage: {
        prompt_tokens: inputTokens,
        completion_tokens: outputTokens,
        total_tokens: inputTokens + outputTokens,
      },
    },
    usage: { inputTokens, outputTokens },
  };
}

/**
 * Incrementally converts Anthropic Messages SSE events into OpenAI Chat Completions SSE chunks
 * while tracking exact input/output token counts for reservation settlement.
 */
export class AnthropicToOpenAiSseTranslator {
  private readonly parser = new SseParser();
  private readonly encoder = new TextEncoder();
  private messageId = 'chatcmpl_proxy';
  private finishReason: 'stop' | 'length' | 'tool_calls' = 'stop';
  private readonly toolCallIndices = new Map<number, number>();
  private nextToolCallIndex = 0;
  private finished = false;
  inputTokens = 0;
  outputTokens = 0;

  constructor(private readonly requestedModel: string) {}

  feed(chunk: Uint8Array): Uint8Array[] {
    const out: Uint8Array[] = [];
    for (const evt of this.parser.feed(chunk)) {
      this.handleEvent(evt, out);
    }
    return out;
  }

  flush(): { chunks: Uint8Array[]; usage: TokenUsage } {
    const out: Uint8Array[] = [];
    for (const evt of this.parser.flush()) {
      this.handleEvent(evt, out);
    }
    this.emitDone(out);
    return {
      chunks: out,
      usage: {
        inputTokens: this.inputTokens,
        outputTokens: this.outputTokens,
      },
    };
  }

  private emitDone(out: Uint8Array[]): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    out.push(
      this.encoder.encode(
        `data: ${JSON.stringify({
          id: this.messageId,
          object: 'chat.completion.chunk',
          model: this.requestedModel,
          choices: [{ index: 0, delta: {}, finish_reason: this.finishReason }],
          usage: {
            prompt_tokens: this.inputTokens,
            completion_tokens: this.outputTokens,
            total_tokens: this.inputTokens + this.outputTokens,
          },
        })}\n\n`,
      ),
    );
    out.push(this.encoder.encode('data: [DONE]\n\n'));
  }

  private handleEvent(evt: SseEvent, out: Uint8Array[]): void {
    if (!evt.data || evt.data === '[DONE]') {
      return;
    }
    let parsed: Record<string, any>;
    try {
      parsed = JSON.parse(evt.data) as Record<string, any>;
    } catch {
      return;
    }

    const eventType = evt.event !== 'message' ? evt.event : String(parsed['type'] ?? '');
    if (eventType === 'message_start') {
      if (typeof parsed['message']?.['id'] === 'string') {
        this.messageId = parsed['message']['id'];
      }
      const usage = parsed['message']?.['usage'] as Record<string, unknown> | undefined;
      const totalIn = sumAnthropicInputTokens(usage);
      if (totalIn !== null) {
        this.inputTokens = totalIn;
      }
    } else if (eventType === 'content_block_start') {
      const contentBlock = parsed['content_block'] as Record<string, unknown> | undefined;
      if (contentBlock?.['type'] === 'tool_use') {
        const blockIndex = typeof parsed['index'] === 'number' ? parsed['index'] : 0;
        const toolCallIndex = this.nextToolCallIndex++;
        this.toolCallIndices.set(blockIndex, toolCallIndex);
        const initialInput = contentBlock['input'];
        const initialArgs =
          initialInput &&
          typeof initialInput === 'object' &&
          Object.keys(initialInput as Record<string, unknown>).length > 0
            ? JSON.stringify(initialInput)
            : '';
        out.push(
          this.encoder.encode(
            `data: ${JSON.stringify({
              id: this.messageId,
              object: 'chat.completion.chunk',
              model: this.requestedModel,
              choices: [
                {
                  index: 0,
                  delta: {
                    role: 'assistant',
                    tool_calls: [
                      {
                        index: toolCallIndex,
                        id: String(contentBlock['id'] ?? ''),
                        type: 'function',
                        function: {
                          name: String(contentBlock['name'] ?? ''),
                          arguments: initialArgs,
                        },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          ),
        );
      }
    } else if (eventType === 'content_block_delta') {
      const delta = parsed['delta'] as Record<string, unknown> | undefined;
      const text = delta?.['text'];
      if (typeof text === 'string' && text.length > 0) {
        out.push(
          this.encoder.encode(
            `data: ${JSON.stringify({
              id: this.messageId,
              object: 'chat.completion.chunk',
              model: this.requestedModel,
              choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
            })}\n\n`,
          ),
        );
      }
      const partialJson = delta?.['partial_json'];
      if (delta?.['type'] === 'input_json_delta' && typeof partialJson === 'string') {
        const blockIndex = typeof parsed['index'] === 'number' ? parsed['index'] : 0;
        const toolCallIndex = this.toolCallIndices.get(blockIndex) ?? 0;
        out.push(
          this.encoder.encode(
            `data: ${JSON.stringify({
              id: this.messageId,
              object: 'chat.completion.chunk',
              model: this.requestedModel,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: toolCallIndex,
                        function: { arguments: partialJson },
                      },
                    ],
                  },
                  finish_reason: null,
                },
              ],
            })}\n\n`,
          ),
        );
      }
    } else if (eventType === 'message_delta') {
      const stopReason = parsed['delta']?.['stop_reason'];
      if (stopReason === 'max_tokens') {
        this.finishReason = 'length';
      } else if (stopReason === 'tool_use') {
        this.finishReason = 'tool_calls';
      }
      const usage = parsed['usage'] as Record<string, unknown> | undefined;
      if (usage) {
        const totalIn = sumAnthropicInputTokens(usage);
        if (totalIn !== null) {
          this.inputTokens = totalIn;
        }
        if (typeof usage['output_tokens'] === 'number') {
          this.outputTokens = usage['output_tokens'];
        }
      }
    } else if (eventType === 'message_stop') {
      this.emitDone(out);
    }
  }
}

