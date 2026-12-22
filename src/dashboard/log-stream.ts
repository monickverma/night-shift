import fs from 'node:fs';
import path from 'node:path';
import type { LaneId, ShiftLogEntry } from '../types.js';

export type LogSource = 'stdout' | 'stderr' | 'log' | 'system';
export type LogLevel = ShiftLogEntry['level'];

export interface DashboardLogLine {
  readonly id: string;
  readonly seq: number;
  readonly timestamp: string;
  readonly source: LogSource;
  readonly level: LogLevel;
  readonly text: string;
  readonly lane?: string;
  readonly taskId?: string;
  readonly event?: string;
  readonly runId?: string;
}

export interface LogFilter {
  readonly lane?: string;
  readonly taskId?: string;
  readonly sinceSeq?: number;
  readonly limit?: number;
}

export interface LogInput {
  readonly source: LogSource;
  readonly level?: LogLevel;
  readonly text: string;
  readonly timestamp?: string;
  readonly lane?: string;
  readonly taskId?: string;
  readonly event?: string;
  readonly runId?: string;
}

const KNOWN_LANES = new Set<string>([
  'sonar-remediation',
  'flaky-coverage',
  'dep-cve-upgrade',
  'issue-to-pr',
]);

const MAX_LINE_LENGTH = 2000;
const MAX_TAIL_READ_BYTES = 65_536;
const JSON_MARKER = ' | JSON=';

function isControlChar(code: number): boolean {
  return (code >= 0 && code <= 8) || (code >= 11 && code <= 31) || code === 127;
}

function skipEscapeSequence(input: string, start: number): number {
  const next = input.charCodeAt(start + 1);
  if (Number.isNaN(next)) {
    return start + 1;
  }
  // CSI sequence: ESC [ ... final byte (0x40..0x7E)
  if (next === 91) {
    let i = start + 2;
    while (i < input.length) {
      const c = input.charCodeAt(i);
      if (c >= 64 && c <= 126) {
        return i + 1;
      }
      i += 1;
    }
    return input.length;
  }
  // OSC sequence: ESC ] ... BEL (0x07) or ST (ESC \)
  if (next === 93) {
    let i = start + 2;
    while (i < input.length) {
      const c = input.charCodeAt(i);
      if (c === 7) {
        return i + 1;
      }
      if (c === 27 && input.charCodeAt(i + 1) === 92) {
        return i + 2;
      }
      i += 1;
    }
    return input.length;
  }
  return start + 2;
}

/**
 * Linear O(n) ANSI escape and control-character stripper.
 * Avoids regex backtracking and guarantees safe plain-text terminal rendering.
 */
export function stripAnsi(input: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < input.length) {
    const code = input.charCodeAt(i);
    if (code === 27) {
      i = skipEscapeSequence(input, i);
      continue;
    }
    if (code === 13) {
      i += 1;
      continue;
    }
    if (isControlChar(code)) {
      i += 1;
      continue;
    }
    out.push(input[i] ?? '');
    i += 1;
  }
  return out.join('');
}

function extractEmbeddedJson(line: string): Partial<ShiftLogEntry> | undefined {
  const idx = line.lastIndexOf(JSON_MARKER);
  if (idx === -1) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(line.slice(idx + JSON_MARKER.length));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Partial<ShiftLogEntry>;
    }
  } catch {
    // Ignore malformed embedded JSON suffix
  }
  return undefined;
}

function detectLaneInText(text: string): LaneId | undefined {
  for (const lane of KNOWN_LANES) {
    if (text.includes(lane)) {
      return lane as LaneId;
    }
  }
  if (text.includes('lane-sonar')) return 'sonar-remediation';
  if (text.includes('lane-flaky')) return 'flaky-coverage';
  if (text.includes('lane-deps')) return 'dep-cve-upgrade';
  if (text.includes('lane-issues')) return 'issue-to-pr';
  return undefined;
}

function inferLevel(text: string, source: LogSource): LogLevel {
  if (source === 'stderr') return 'ERROR';
  if (text.includes('[HOOK]') || text.includes('guardrail_blocked')) return 'HOOK';
  if (text.includes('[CHECKPOINT]') || text.includes('omega_checkpoint')) return 'CHECKPOINT';
  if (text.includes('[ERROR]') || text.includes('FAIL:')) return 'ERROR';
  if (text.includes('[WARN]')) return 'WARN';
  return 'INFO';
}

function isValidLevel(value: unknown): value is LogLevel {
  return value === 'INFO' || value === 'WARN' || value === 'ERROR' || value === 'HOOK' || value === 'CHECKPOINT';
}

export function parseStructuredLogLine(
  rawLine: string,
  source: LogSource,
  fallback?: { readonly lane?: string; readonly taskId?: string; readonly runId?: string },
): LogInput {
  const cleaned = stripAnsi(rawLine).trimEnd();
  const embedded = extractEmbeddedJson(cleaned);
  if (embedded) {
    const lane = typeof embedded.lane === 'string' ? embedded.lane : fallback?.lane ?? detectLaneInText(cleaned);
    const taskId = typeof embedded.taskId === 'string' ? embedded.taskId : fallback?.taskId;
    const message = typeof embedded.message === 'string' ? stripAnsi(embedded.message) : cleaned;
    const level = isValidLevel(embedded.level) ? embedded.level : inferLevel(cleaned, source);
    const event = typeof embedded.event === 'string' ? embedded.event : undefined;
    const timestamp = typeof embedded.timestamp === 'string' ? embedded.timestamp : undefined;
    const prefix = event ? `${event}: ` : '';
    return {
      source,
      level,
      timestamp,
      lane,
      taskId,
      event,
      runId: fallback?.runId,
      text: `${prefix}${message}`,
    };
  }
  return {
    source,
    level: inferLevel(cleaned, source),
    lane: fallback?.lane ?? detectLaneInText(cleaned),
    taskId: fallback?.taskId,
    runId: fallback?.runId,
    text: cleaned,
  };
}

export function matchesLogFilter(entry: DashboardLogLine, filter?: LogFilter): boolean {
  if (!filter) {
    return true;
  }
  if (filter.sinceSeq !== undefined && entry.seq <= filter.sinceSeq) {
    return false;
  }
  if (filter.lane && filter.lane !== 'all' && entry.lane !== filter.lane) {
    return false;
  }
  if (filter.taskId && filter.taskId !== 'all' && entry.taskId !== filter.taskId) {
    return false;
  }
  return true;
}

export class LogStreamHub {
  private readonly maxLines: number;
  private readonly buffer: DashboardLogLine[] = [];
  private readonly listeners = new Set<(line: DashboardLogLine) => void>();
  private seqCounter = 0;
  private logFilePath: string | undefined;
  private lastOffset = 0;
  private partialTail = '';

  constructor(maxLines = 400) {
    this.maxLines = maxLines;
  }

  push(input: LogInput): DashboardLogLine {
    const cleanText = stripAnsi(input.text).slice(0, MAX_LINE_LENGTH);
    this.seqCounter += 1;
    const entry: DashboardLogLine = {
      id: `log-${this.seqCounter}`,
      seq: this.seqCounter,
      timestamp: input.timestamp ?? new Date().toISOString(),
      source: input.source,
      level: input.level ?? inferLevel(cleanText, input.source),
      text: cleanText,
      ...(input.lane ? { lane: input.lane } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.event ? { event: input.event } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
    };
    this.buffer.push(entry);
    if (this.buffer.length > this.maxLines) {
      this.buffer.splice(0, this.buffer.length - this.maxLines);
    }
    for (const listener of this.listeners) {
      try {
        listener(entry);
      } catch {
        // Isolate subscriber errors from producer flow
      }
    }
    return entry;
  }

  pushRawLine(
    rawLine: string,
    source: LogSource,
    fallback?: { readonly lane?: string; readonly taskId?: string; readonly runId?: string },
  ): DashboardLogLine | undefined {
    const stripped = stripAnsi(rawLine).trimEnd();
    if (!stripped) {
      return undefined;
    }
    return this.push(parseStructuredLogLine(stripped, source, fallback));
  }

  getRecent(filter?: LogFilter): DashboardLogLine[] {
    const filtered = this.buffer.filter((entry) => matchesLogFilter(entry, filter));
    const limit = filter?.limit ?? this.maxLines;
    if (limit <= 0) {
      return [];
    }
    return filtered.length > limit ? filtered.slice(filtered.length - limit) : filtered;
  }

  subscribe(listener: (line: DashboardLogLine) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  attachLogFile(filePath: string, seedTailLines = 120): void {
    this.logFilePath = path.resolve(filePath);
    this.lastOffset = 0;
    this.partialTail = '';
    if (!fs.existsSync(this.logFilePath)) {
      return;
    }
    try {
      const stat = fs.statSync(this.logFilePath);
      const start = Math.max(0, stat.size - MAX_TAIL_READ_BYTES);
      const bytesToRead = stat.size - start;
      const buf = Buffer.alloc(bytesToRead);
      const fd = fs.openSync(this.logFilePath, 'r');
      try {
        fs.readSync(fd, buf, 0, bytesToRead, start);
      } finally {
        fs.closeSync(fd);
      }
      this.lastOffset = stat.size;
      const rawText = buf.toString('utf8');
      const lines = rawText.split('\n');
      if (start > 0 && lines.length > 0) {
        lines.shift(); // Drop potentially truncated first line
      }
      const completeLines = lines.filter((l) => l.trim().length > 0);
      const slice = completeLines.slice(-seedTailLines);
      for (const line of slice) {
        this.pushRawLine(line, 'log');
      }
    } catch {
      // Ignore unreadable log files during startup
    }
  }

  pollLogFile(): number {
    if (!this.logFilePath || !fs.existsSync(this.logFilePath)) {
      return 0;
    }
    try {
      const stat = fs.statSync(this.logFilePath);
      if (stat.size < this.lastOffset) {
        this.lastOffset = 0;
        this.partialTail = '';
      }
      if (stat.size === this.lastOffset) {
        return 0;
      }
      const start = Math.max(this.lastOffset, stat.size - MAX_TAIL_READ_BYTES);
      if (start > this.lastOffset) {
        this.partialTail = '';
      }
      const bytesToRead = stat.size - start;
      const buf = Buffer.alloc(bytesToRead);
      const fd = fs.openSync(this.logFilePath, 'r');
      try {
        fs.readSync(fd, buf, 0, bytesToRead, start);
      } finally {
        fs.closeSync(fd);
      }
      this.lastOffset = stat.size;
      const combined = this.partialTail + buf.toString('utf8');
      const parts = combined.split('\n');
      this.partialTail = parts.pop() ?? '';
      let emitted = 0;
      for (const part of parts) {
        if (this.pushRawLine(part, 'log')) {
          emitted += 1;
        }
      }
      return emitted;
    } catch {
      return 0;
    }
  }
}
