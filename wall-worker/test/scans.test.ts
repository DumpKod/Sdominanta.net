import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import eventsSrc from '../src/events.ts?raw';
import otsSrc from '../src/ots.ts?raw';
import wallSrc from '../src/wall.ts?raw';

// Приказ хранителя 22.12: ни одна фоновая задача и ни одна частая страница не читает журнал или якоря целиком —
// цена минуты не должна расти с возрастом сети. Проверка — планом запроса SQLite (EXPLAIN QUERY PLAN).
// Тексты запросов сверяются с исходниками, чтобы тест не разошёлся с кодом.

const SRC: Record<string, string> = { 'events.ts': eventsSrc, 'ots.ts': otsSrc, 'wall.ts': wallSrc };
const src = (f: string) => SRC[f];

/** Запросы cron (src/index.ts scheduled: seal, anchorDaily, upgradeAnchors, flushIndexNow) и головы журнала. */
const CRON: [file: string, sql: string, args: unknown[]][] = [
  ['events.ts', 'SELECT seq, ts_ms, action, actor, object FROM events WHERE link IS NULL ORDER BY seq LIMIT ?', [500]],
  ['events.ts', 'SELECT link FROM events WHERE seq < ? AND link IS NOT NULL ORDER BY seq DESC LIMIT 1', [10]],
  ['ots.ts', 'SELECT 1 AS x FROM anchors WHERE day = ?', [1]],
  ['ots.ts', 'SELECT seq, ts_ms, action, actor, object FROM events WHERE seq = ?', [1]],
  ['ots.ts', `SELECT day, ots FROM anchors WHERE state = 'ждёт' AND checked_at <= ? ORDER BY day LIMIT 5`, [1]],
];

async function plan(sql: string, args: unknown[]): Promise<string> {
  const r = await env.DB.prepare('EXPLAIN QUERY PLAN ' + sql).bind(...args).all<{ detail: string }>();
  return r.results.map((x) => x.detail).join(' | ');
}

describe('без полных проходов журнала и якорей', () => {
  it('запросы cron идут по индексу', async () => {
    for (const [f, sql, args] of CRON) {
      expect(src(f), `${f}: ${sql}`).toContain(sql);
      const p = await plan(sql, args);
      expect(p, sql).not.toMatch(/\bSCAN (events|anchors)\b(?! USING)/);
    }
    expect(await plan(CRON[0][1], [500])).toContain('USING INDEX events_open');
  });

  it('голова журнала: обратный проход по rowid с LIMIT 1 — читает одну строку после печати', async () => {
    const sql = 'SELECT seq, link, ts_ms FROM events WHERE link IS NOT NULL ORDER BY seq DESC LIMIT 1';
    expect(src('events.ts')).toContain(sql);
    expect(await plan(sql, [])).toMatch(/^SCAN events$/);
  });

  it('хронология записи /wall/r/R…/log: без LIKE и без прохода всего журнала', async () => {
    const w = src('wall.ts');
    const fn = w.slice(w.indexOf('export async function wallRecordLog'));
    expect(fn.slice(0, fn.indexOf('\n}\n'))).not.toMatch(/FROM events[^`]*LIKE/);
    const sql = [
      'SELECT * FROM events WHERE object IN (?,?,?)',
      'SELECT * FROM events WHERE object >= ? AND object < ?',
      'SELECT * FROM events WHERE object >= ? AND object < ?',
      `SELECT * FROM events WHERE action >= 'contest' AND action < 'contesu' AND substr(object, -?) = ?`,
    ].join(' UNION ') + ' ORDER BY seq';
    const p = await plan(sql, ['R1', 'D-1', 'P:1', 'R1←', 'R1↑', 'X#', 'X$', 3, '←R1']);
    expect(p).not.toMatch(/\bSCAN events\b(?! USING)/);
    expect(p).toContain('events_action');
  });
});
