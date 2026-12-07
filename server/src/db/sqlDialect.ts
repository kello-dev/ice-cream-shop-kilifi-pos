export interface TranslatedSql {
  sql: string;
}

type TokenType = 'word' | 'param' | 'cast' | 'string' | 'ident' | 'comment' | 'punct' | 'ws';

interface SqlToken {
  type: TokenType;
  value: string;
}

/**
 * Character-level SQL lexer that preserves string literals, quoted identifiers,
 * and comments so transformations never corrupt literal text.
 */
export function tokenizeSql(input: string): SqlToken[] {
  const tokens: SqlToken[] = [];
  let i = 0;
  const len = input.length;

  while (i < len) {
    const ch = input[i];

    // Whitespace
    if (/\s/.test(ch)) {
      let j = i + 1;
      while (j < len && /\s/.test(input[j])) j++;
      tokens.push({ type: 'ws', value: input.slice(i, j) });
      i = j;
      continue;
    }

    // Line comment --
    if (ch === '-' && input[i + 1] === '-') {
      let j = i + 2;
      while (j < len && input[j] !== '\n') j++;
      tokens.push({ type: 'comment', value: input.slice(i, j) });
      i = j;
      continue;
    }

    // Block comment /* ... */
    if (ch === '/' && input[i + 1] === '*') {
      let j = i + 2;
      while (j < len && !(input[j] === '*' && input[j + 1] === '/')) j++;
      j = Math.min(len, j + 2);
      tokens.push({ type: 'comment', value: input.slice(i, j) });
      i = j;
      continue;
    }

    // Single-quoted string literal ('...' with '' escapes)
    if (ch === "'") {
      let j = i + 1;
      while (j < len) {
        if (input[j] === "'") {
          if (input[j + 1] === "'") {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      tokens.push({ type: 'string', value: input.slice(i, j) });
      i = j;
      continue;
    }

    // Double-quoted identifier ("..." with "" escapes)
    if (ch === '"') {
      let j = i + 1;
      while (j < len) {
        if (input[j] === '"') {
          if (input[j + 1] === '"') {
            j += 2;
            continue;
          }
          j++;
          break;
        }
        j++;
      }
      tokens.push({ type: 'ident', value: input.slice(i, j) });
      i = j;
      continue;
    }

    // PostgreSQL cast operator ::type or ::type[]
    if (ch === ':' && input[i + 1] === ':') {
      let j = i + 2;
      while (j < len && /[A-Za-z0-9_.\s]/.test(input[j]) && !/\s/.test(input[j])) j++;
      if (input[j] === '[' && input[j + 1] === ']') j += 2;
      tokens.push({ type: 'cast', value: input.slice(i, j) });
      i = j;
      continue;
    }

    // Positional parameter $1, $2, ...
    if (ch === '$' && i + 1 < len && /[0-9]/.test(input[i + 1])) {
      let j = i + 1;
      while (j < len && /[0-9]/.test(input[j])) j++;
      tokens.push({ type: 'param', value: input.slice(i, j) });
      i = j;
      continue;
    }

    // Word / keyword / identifier
    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(input[j])) j++;
      tokens.push({ type: 'word', value: input.slice(i, j) });
      i = j;
      continue;
    }

    // Numbers
    if (/[0-9]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[0-9.]/.test(input[j])) j++;
      tokens.push({ type: 'word', value: input.slice(i, j) });
      i = j;
      continue;
    }

    // Punctuation / operators
    if ((ch === '<' && input[i + 1] === '>') || (ch === '!' && input[i + 1] === '=')) {
      tokens.push({ type: 'punct', value: input.slice(i, i + 2) });
      i += 2;
      continue;
    }

    tokens.push({ type: 'punct', value: ch });
    i++;
  }

  return tokens;
}

function nextNonWsIndex(tokens: SqlToken[], start: number): number {
  let idx = start;
  while (idx < tokens.length && (tokens[idx].type === 'ws' || tokens[idx].type === 'comment')) {
    idx++;
  }
  return idx;
}

/**
 * Translates PostgreSQL SQL into SQLite-compatible SQL using token-level analysis.
 */
export function translatePgSqlToSqlite(sql: string): string {
  const rawTokens = tokenizeSql(sql);
  // First strip PG casts (::type / ::type[]) so downstream pattern checks are clean
  const tokens = rawTokens.filter((t) => t.type !== 'cast');
  const out: string[] = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];

    // Strip FOR UPDATE [OF <alias>] and FOR SHARE
    if (tok.type === 'word' && tok.value.toUpperCase() === 'FOR') {
      const n1 = nextNonWsIndex(tokens, i + 1);
      if (
        n1 < tokens.length &&
        tokens[n1].type === 'word' &&
        (tokens[n1].value.toUpperCase() === 'UPDATE' || tokens[n1].value.toUpperCase() === 'SHARE')
      ) {
        let endIdx = n1;
        const n2 = nextNonWsIndex(tokens, n1 + 1);
        if (n2 < tokens.length && tokens[n2].type === 'word' && tokens[n2].value.toUpperCase() === 'OF') {
          let curr = nextNonWsIndex(tokens, n2 + 1);
          while (curr < tokens.length && (tokens[curr].type === 'word' || tokens[curr].type === 'ident')) {
            endIdx = curr;
            const maybeComma = nextNonWsIndex(tokens, curr + 1);
            if (maybeComma < tokens.length && tokens[maybeComma].type === 'punct' && tokens[maybeComma].value === ',') {
              curr = nextNonWsIndex(tokens, maybeComma + 1);
            } else {
              break;
            }
          }
        }
        // Optional NOWAIT / SKIP LOCKED
        const nOpt = nextNonWsIndex(tokens, endIdx + 1);
        if (nOpt < tokens.length && tokens[nOpt].type === 'word') {
          const upper = tokens[nOpt].value.toUpperCase();
          if (upper === 'NOWAIT') {
            endIdx = nOpt;
          } else if (upper === 'SKIP') {
            const nLocked = nextNonWsIndex(tokens, nOpt + 1);
            if (nLocked < tokens.length && tokens[nLocked].type === 'word' && tokens[nLocked].value.toUpperCase() === 'LOCKED') {
              endIdx = nLocked;
            }
          }
        }
        i = endIdx;
        continue;
      }
    }

    // Rewrite `= ANY($N)` -> `IN (SELECT value FROM json_each(?N))`
    // and `<> ALL($N)` / `!= ALL($N)` -> `NOT IN (SELECT value FROM json_each(?N))`
    if (tok.type === 'punct' && (tok.value === '=' || tok.value === '<>' || tok.value === '!=')) {
      const n1 = nextNonWsIndex(tokens, i + 1);
      const isAny = tok.value === '=' && n1 < tokens.length && tokens[n1].type === 'word' && tokens[n1].value.toUpperCase() === 'ANY';
      const isAll =
        (tok.value === '<>' || tok.value === '!=') &&
        n1 < tokens.length &&
        tokens[n1].type === 'word' &&
        tokens[n1].value.toUpperCase() === 'ALL';

      if (isAny || isAll) {
        const nOpen = nextNonWsIndex(tokens, n1 + 1);
        const nParam = nextNonWsIndex(tokens, nOpen + 1);
        const nClose = nextNonWsIndex(tokens, nParam + 1);
        if (
          nOpen < tokens.length &&
          tokens[nOpen].value === '(' &&
          nParam < tokens.length &&
          tokens[nParam].type === 'param' &&
          nClose < tokens.length &&
          tokens[nClose].value === ')'
        ) {
          const paramNum = tokens[nParam].value.slice(1);
          out.push(isAny ? `IN (SELECT value FROM json_each(?${paramNum}))` : `NOT IN (SELECT value FROM json_each(?${paramNum}))`);
          i = nClose;
          continue;
        }
      }
    }

    // Rewrite $N -> ?N
    if (tok.type === 'param') {
      out.push(`?${tok.value.slice(1)}`);
      continue;
    }

    // Rewrite ILIKE -> LIKE
    if (tok.type === 'word' && tok.value.toUpperCase() === 'ILIKE') {
      out.push('LIKE');
      continue;
    }

    out.push(tok.value);
  }

  return out.join('');
}

export function periodExpr(column: string, groupBy: 'day' | 'week' | 'month', isSqlite: boolean): string {
  if (isSqlite) {
    if (groupBy === 'week') return `strftime('%Y-W%W', ${column})`;
    if (groupBy === 'month') return `strftime('%Y-%m', ${column})`;
    return `strftime('%Y-%m-%d', ${column})`;
  }
  if (groupBy === 'week') return `TO_CHAR(DATE_TRUNC('week', ${column}), 'IYYY-"W"IW')`;
  if (groupBy === 'month') return `TO_CHAR(DATE_TRUNC('month', ${column}), 'YYYY-MM')`;
  return `TO_CHAR(DATE_TRUNC('day', ${column}), 'YYYY-MM-DD')`;
}
