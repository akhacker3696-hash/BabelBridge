/**
 * Structured JSON logging with mandatory redaction (02-RULES §7, 05-SECURITY C-11).
 *
 * Message text must never be logged: callers pass `textLength` / `textHash`.
 * The redactor is a safety net, not a licence to pass the raw value.
 */

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY = /(pass(word)?|secret|token|authorization|cookie|api[-_]?key|credential)/i;
/** Message content keys: drop the value, keep the shape of the log line. */
const CONTENT_KEY = /^(text|translatedText|original|messageText|body)$/i;

const MAX_STRING = 400;
const REDACTED = '[redacted]';

export type LogFields = Record<string, unknown>;

export type Logger = {
  readonly level: LogLevel;
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  child(fields: LogFields): Logger;
};

type LoggerOptions = {
  readonly level: LogLevel;
  readonly base?: LogFields;
  /** Test seam: capture lines instead of writing to stdout. */
  readonly sink?: (line: string) => void;
};

function sanitize(value: unknown, depth = 0): unknown {
  if (depth > 4) return '[depth]';
  if (value instanceof Error) {
    return { name: value.name, message: value.message };
  }
  if (Array.isArray(value)) return value.slice(0, 20).map((item) => sanitize(item, depth + 1));
  if (value !== null && typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(source)) {
      if (SENSITIVE_KEY.test(key)) {
        out[key] = REDACTED;
      } else if (CONTENT_KEY.test(key)) {
        out[key] = typeof entry === 'string' ? `[redacted ${entry.length} chars]` : REDACTED;
      } else {
        out[key] = sanitize(entry, depth + 1);
      }
    }
    return out;
  }
  if (typeof value === 'string') {
    return value.length > MAX_STRING ? `${value.slice(0, MAX_STRING)}…` : value;
  }
  return value;
}

export function createLogger(options: LoggerOptions): Logger {
  const threshold = LEVEL_WEIGHT[options.level];
  const base = options.base ?? {};
  const write = options.sink ?? ((line: string) => process.stdout.write(`${line}\n`));

  const emit = (level: LogLevel, message: string, fields?: LogFields): void => {
    if (LEVEL_WEIGHT[level] < threshold) return;
    const context = sanitize(base) as Record<string, unknown>;
    const extra = fields === undefined ? {} : (sanitize(fields) as Record<string, unknown>);
    const line = JSON.stringify({
      level,
      time: new Date().toISOString(),
      msg: message,
      ...context,
      ...extra,
    });
    write(line);
  };

  return {
    level: options.level,
    debug: (message, fields) => emit('debug', message, fields),
    info: (message, fields) => emit('info', message, fields),
    warn: (message, fields) => emit('warn', message, fields),
    error: (message, fields) => emit('error', message, fields),
    child: (fields) => createLogger({ ...options, base: { ...base, ...fields } }),
  };
}

/** Boot-time failures happen before a logger exists. */
export function fatal(message: string): void {
  process.stderr.write(`${message}\n`);
}
