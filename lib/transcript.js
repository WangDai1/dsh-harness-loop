import { textOfContent, truncate } from './util.js';

const PIECE_LIMIT = 1200;

function lineFor(event) {
  const data = event.data || {};
  switch (event.type) {
    case 'turn/start':
      return `\n=== turn ${data.turn} start ===`;
    case 'turn/end':
      return `=== turn ${data.turn} end: ${data.reason?.kind || 'unknown'} ===`;
    case 'user/message':
      return `USER: ${truncate(textOfContent(data.content), PIECE_LIMIT)}`;
    case 'assistant/message': {
      const text = truncate(textOfContent(data.message?.content), PIECE_LIMIT);
      const calls = (Array.isArray(data.message?.content) ? data.message.content : [])
        .filter((b) => b && b.type === 'tool-call')
        .map((b) => `${b.name}(${truncate(b.arguments, 300)})`);
      const usage = data.usage ? ` [tokens in=${data.usage.inputTokens} out=${data.usage.outputTokens}]` : '';
      return [`ASSISTANT${usage}: ${text}`, calls.length ? `ASSISTANT tool-calls: ${calls.join(' | ')}` : '']
        .filter(Boolean)
        .join('\n');
    }
    case 'tool/call':
      return `TOOL CALL ${data.name}: ${truncate(data.arguments, 400)}`;
    case 'tool/result': {
      const isError = data.error || data.message?.isError;
      const body = truncate(textOfContent(data.message?.content), isError ? PIECE_LIMIT : 400);
      return `TOOL RESULT${isError ? ' ERROR' : ''}: ${data.error ? `${data.error.name}/${data.error.code} ${data.error.reason || ''} ` : ''}${body}`;
    }
    default:
      return '';
  }
}

/**
 * Fold committed session events into a compact trajectory for the reflector.
 * Returns '' when there is too little substance to reflect on.
 */
export function buildTranscript(events, { maxChars = 24000 } = {}) {
  const stats = {
    events: 0,
    turns: 0,
    steps: 0,
    userMessages: 0,
    assistantMessages: 0,
    toolCalls: 0,
    toolErrors: 0,
    inputTokens: 0,
    outputTokens: 0,
  };
  const lines = [];
  let size = 0;
  for (const event of events) {
    if (!event || !event.type) continue;
    stats.events += 1;
    if (event.type === 'turn/start') stats.turns += 1;
    if (event.type === 'step/start') stats.steps += 1;
    if (event.type === 'user/message') stats.userMessages += 1;
    if (event.type === 'assistant/message') {
      stats.assistantMessages += 1;
      stats.inputTokens += event.data?.usage?.inputTokens || 0;
      stats.outputTokens += event.data?.usage?.outputTokens || 0;
    }
    if (event.type === 'tool/call') stats.toolCalls += 1;
    if (event.type === 'tool/result' && (event.data?.error || event.data?.message?.isError)) stats.toolErrors += 1;
    const line = lineFor(event);
    if (!line) continue;
    if (size + line.length > maxChars) {
      lines.push(`…[trajectory truncated at ${size} chars]`);
      break;
    }
    lines.push(line);
    size += line.length + 1;
  }
  return { stats, text: lines.join('\n') };
}

/** Substance gate: avoid spending model calls on trivial turns. */
export function isWorthReflecting(stats, { minEvents = 6 } = {}) {
  if (!stats || stats.events < minEvents) return false;
  if (stats.userMessages === 0) return false;
  return stats.assistantMessages > 0 || stats.toolCalls > 0;
}
