import { z } from 'zod';

const uuidSchema = z.string().uuid();

export function parseUuid(value: unknown): string | null {
  const parsed = uuidSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/**
 * Validates optional query date/timestamp strings (YYYY-MM-DD or ISO-8601)
 * before passing them to PostgreSQL ::timestamptz parameters.
 */
export function parseDateQueryParam(
  raw: unknown,
  label = 'date'
): { ok: true; value: string | null } | { ok: false; error: string } {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, value: null };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: `Invalid ${label} parameter` };
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: true, value: null };
  }

  // Must start with YYYY-MM-DD
  const datePrefixMatch = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T\s].*)/.exec(trimmed);
  if (!datePrefixMatch) {
    return { ok: false, error: `Invalid ${label} format; expected ISO date or timestamp` };
  }

  const year = Number(datePrefixMatch[1]);
  const month = Number(datePrefixMatch[2]);
  const day = Number(datePrefixMatch[3]);
  const probe = new Date(Date.UTC(year, month - 1, day));
  if (
    probe.getUTCFullYear() !== year ||
    probe.getUTCMonth() + 1 !== month ||
    probe.getUTCDate() !== day
  ) {
    return { ok: false, error: `Invalid calendar ${label}` };
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) {
    return { ok: false, error: `Invalid ${label} timestamp` };
  }

  return { ok: true, value: trimmed };
}

const PURE_NUMERIC_RE = /^-?\d+(?:\.\d+)?$/;
const DANGEROUS_CSV_PREFIX_RE = /^[\s\u0000-\u001f]*[=+\-@]/;

/**
 * Neutralizes CSV/spreadsheet formula injection while preserving legitimate numeric values.
 */
export function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) {
    return '""';
  }
  if (typeof val === 'number') {
    return Number.isFinite(val) ? `"${String(val)}"` : '""';
  }
  const str = String(val);
  const trimmed = str.trim();
  const safe =
    DANGEROUS_CSV_PREFIX_RE.test(str) && !PURE_NUMERIC_RE.test(trimmed)
      ? `'${str}`
      : str;
  return `"${safe.replace(/"/g, '""')}"`;
}

export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
