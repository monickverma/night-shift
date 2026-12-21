import fs from 'node:fs';
import path from 'node:path';
import type { LaneId, ShiftLogEntry } from '../types.js';

export type ShiftLogListener = (entry: ShiftLogEntry) => void;

export class ShiftLogger {
  readonly logPath: string;
  private readonly listeners = new Set<ShiftLogListener>();

  constructor(logPath?: string) {
    this.logPath = path.resolve(logPath ?? path.join(process.cwd(), 'runs', 'night-shift.log'));
  }

  subscribe(listener: ShiftLogListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  log(
    level: ShiftLogEntry['level'],
    event: string,
    message: string,
    options?: {
      readonly lane?: LaneId;
      readonly taskId?: string;
      readonly data?: Record<string, unknown>;
    },
  ): ShiftLogEntry {
    const entry: ShiftLogEntry = {
      timestamp: new Date().toISOString(),
      level,
      event,
      lane: options?.lane,
      taskId: options?.taskId,
      message,
      data: options?.data,
    };
    this.appendEntry(entry);
    for (const listener of this.listeners) {
      listener(entry);
    }
    return entry;
  }

  info(event: string, message: string, options?: { lane?: LaneId; taskId?: string; data?: Record<string, unknown> }): ShiftLogEntry {
    return this.log('INFO', event, message, options);
  }

  warn(event: string, message: string, options?: { lane?: LaneId; taskId?: string; data?: Record<string, unknown> }): ShiftLogEntry {
    return this.log('WARN', event, message, options);
  }

  error(event: string, message: string, options?: { lane?: LaneId; taskId?: string; data?: Record<string, unknown> }): ShiftLogEntry {
    return this.log('ERROR', event, message, options);
  }

  hook(event: string, message: string, options?: { lane?: LaneId; taskId?: string; data?: Record<string, unknown> }): ShiftLogEntry {
    return this.log('HOOK', event, message, options);
  }

  checkpoint(event: string, message: string, options?: { lane?: LaneId; taskId?: string; data?: Record<string, unknown> }): ShiftLogEntry {
    return this.log('CHECKPOINT', event, message, options);
  }

  readEntries(): ShiftLogEntry[] {
    if (!fs.existsSync(this.logPath)) {
      return [];
    }
    const lines = fs.readFileSync(this.logPath, 'utf8').split(/\r?\n/).filter(Boolean);
    const parsed: ShiftLogEntry[] = [];
    for (const line of lines) {
      const jsonIdx = line.indexOf(' | JSON=');
      if (jsonIdx !== -1) {
        try {
          parsed.push(JSON.parse(line.slice(jsonIdx + 8)) as ShiftLogEntry);
          continue;
        } catch {
          // Fall through to raw JSON parse
        }
      }
      if (line.startsWith('{')) {
        try {
          parsed.push(JSON.parse(line) as ShiftLogEntry);
        } catch {
          // Ignore non-JSON lines
        }
      }
    }
    return parsed;
  }

  private appendEntry(entry: ShiftLogEntry): void {
    const dir = path.dirname(this.logPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const laneTag = entry.lane ? ` [${entry.lane}]` : '';
    const taskTag = entry.taskId ? ` (${entry.taskId})` : '';
    const humanLine = `[${entry.timestamp}] [${entry.level}]${laneTag}${taskTag} ${entry.event}: ${entry.message} | JSON=${JSON.stringify(entry)}`;
    fs.appendFileSync(this.logPath, `${humanLine}\n`, 'utf8');
  }
}

export const defaultShiftLogger = new ShiftLogger();

export function logJson(entry: Record<string, unknown>, logPath?: string): void {
  const logger = logPath ? new ShiftLogger(logPath) : defaultShiftLogger;
  const event = typeof entry.event === 'string' ? entry.event : 'shift_event';
  const message = typeof entry.message === 'string' ? entry.message : event;
  logger.info(event, message, { data: entry });
}

export function logHuman(message: string, logPath?: string): void {
  const logger = logPath ? new ShiftLogger(logPath) : defaultShiftLogger;
  logger.info('human_log', message);
}
