import type { ParsedRecord } from "./parser.js";

export interface LogicalTurn {
  userText: string;
  assistantText: string;
  timestamp: string;
  turnIndex: number;
}

export interface Chunk {
  content: string;
  role: "turn";
  timestamp: string;
  turnStart: number;
  turnEnd: number;
  tokenCount: number;
}

const CJK_REGEX = /[\u3000-\u9fff\uac00-\ud7af\uff00-\uffef]/g;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  const cjkCount = (text.match(CJK_REGEX) || []).length;
  const ratio = cjkCount / Math.max(text.length, 1);
  return ratio > 0.3 ? Math.ceil(text.length / 1.5) : Math.ceil(text.length / 4);
}

export function groupIntoLogicalTurns(records: ParsedRecord[]): LogicalTurn[] {
  // Group by logical turn boundaries:
  // - A new turn starts when type="user" AND isToolResult is NOT true
  // - tool_result user messages are part of the current turn
  const turns: LogicalTurn[] = [];
  let currentUserText = "";
  let currentAssistantText = "";
  let currentTimestamp = "";
  let turnIndex = 0;
  let inTurn = false;

  for (const rec of records) {
    if (rec.type === "user" && !rec.isToolResult) {
      // New turn boundary
      if (inTurn && (currentUserText || currentAssistantText)) {
        turns.push({
          userText: currentUserText,
          assistantText: currentAssistantText,
          timestamp: currentTimestamp,
          turnIndex,
        });
        turnIndex++;
      }
      currentUserText = rec.text;
      currentAssistantText = "";
      currentTimestamp = rec.timestamp;
      inTurn = true;
    } else if (rec.type === "assistant") {
      // Assistant text before any user message (e.g. an appended segment that
      // continues a turn indexed earlier) starts a turn of its own instead of
      // being dropped.
      if (!inTurn) {
        inTurn = true;
        currentTimestamp = rec.timestamp;
      }
      currentAssistantText += (currentAssistantText ? "\n\n" : "") + rec.text;
    }
    // tool_result user messages (isToolResult=true): skip, part of current turn
  }

  // Push final turn
  if (inTurn && (currentUserText || currentAssistantText)) {
    turns.push({
      userText: currentUserText,
      assistantText: currentAssistantText,
      timestamp: currentTimestamp,
      turnIndex,
    });
  }

  return turns;
}

export function chunkTurns(turns: LogicalTurn[], maxTokens = 1000, shortThreshold = 50): Chunk[] {
  const chunks: Chunk[] = [];

  for (let i = 0; i < turns.length; i++) {
    const turn = turns[i];
    const fullText = `User: ${turn.userText}\n\nAssistant: ${turn.assistantText}`;
    const tokens = estimateTokens(fullText);

    // Merge short turns with previous chunk, as long as it has room
    if (tokens < shortThreshold && chunks.length > 0) {
      const prev = chunks[chunks.length - 1];
      const merged = prev.content + "\n\n" + fullText;
      const mergedTokens = estimateTokens(merged);
      if (mergedTokens <= maxTokens) {
        prev.content = merged;
        prev.turnEnd = turn.turnIndex;
        prev.tokenCount = mergedTokens;
        continue;
      }
    }

    // Split long turns
    if (tokens > maxTokens) {
      const parts = splitLongTurn(fullText, maxTokens);
      for (let j = 0; j < parts.length; j++) {
        chunks.push({
          content: parts[j],
          role: "turn",
          timestamp: turn.timestamp,
          turnStart: turn.turnIndex,
          turnEnd: turn.turnIndex,
          tokenCount: estimateTokens(parts[j]),
        });
      }
      continue;
    }

    chunks.push({
      content: fullText,
      role: "turn",
      timestamp: turn.timestamp,
      turnStart: turn.turnIndex,
      turnEnd: turn.turnIndex,
      tokenCount: tokens,
    });
  }

  return chunks;
}

/** Split at blank lines; a paragraph that is still too long at its lines, then by length. */
function splitLongTurn(text: string, maxTokens: number, separators = ["\n\n", "\n"]): string[] {
  const [separator, ...finer] = separators;
  if (!separator) return cutByLength(text, maxTokens);

  const parts: string[] = [];
  let current = "";
  for (const piece of text.split(separator === "\n\n" ? /\n\n+/ : separator)) {
    const combined = current ? current + separator + piece : piece;
    if (estimateTokens(combined) <= maxTokens) {
      current = combined;
      continue;
    }
    if (current) parts.push(current);
    current = piece;
    if (estimateTokens(piece) > maxTokens) {
      const pieces = splitLongTurn(piece, maxTokens, finer);
      current = pieces.pop() ?? "";
      for (const part of pieces) parts.push(part);
    }
  }
  if (current.trim()) parts.push(current);
  return parts;
}

function cutByLength(text: string, maxTokens: number): string[] {
  const parts: string[] = [];
  let start = 0;
  while (start < text.length) {
    // The two rates of estimateTokens
    let length = Math.max(maxTokens * 4, 2);
    if (estimateTokens(text.slice(start, start + length)) > maxTokens) length = Math.max(Math.floor(maxTokens * 1.5), 2);
    let end = start + length;
    if (end < text.length) {
      const space = text.lastIndexOf(" ", end);
      if (space > start + length / 2) end = space;
      else if (/[\uD800-\uDBFF]/.test(text[end - 1])) end--; // keep both halves of a character together
    }
    const part = text.slice(start, end);
    if (part.trim()) parts.push(part);
    start = end;
  }
  return parts;
}
