import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import eventsSrc from '../src/events.ts?raw';
import otsSrc from '../src/ots.ts?raw';
import wallSrc from '../src/wall.ts?raw';
import indexingSrc from '../src/indexing.ts?raw';
import panelSrc from '../src/panel.ts?raw';

// Приказ хранителя 22.12: ни одна фоновая задача и ни одна частая страница не читает журнал или якоря целиком —
// цена минуты не должна расти с возрастом сети. Проверка — планом запроса SQLite (EXPLAIN QUERY PLAN).
// Тексты запросов сверяются с исходниками, чтобы тест не разошёлся с кодом.

const SRC: Record<string, string> = { 'events.ts': eventsSrc, 'ots.ts': otsSrc, 'wall.ts': wallSrc, 'indexing.ts': indexingSrc, 'panel.ts': panelSrc };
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

  it('sitemap: дети узла ищутся по nodes_parent, а не перебором всех опубликованных; список тот же', async () => {
    const sql = `SELECT n.id, n.created_at AS lm FROM nodes n WHERE n.state = 'опубликован' AND (n.parent IS NULL OR EXISTS (SELECT 1 FROM nodes c WHERE c.parent = n.id AND +c.state = 'опубликован')) ORDER BY n.id`;
    expect(src('indexing.ts')).toContain(sql);
    const p = await plan(sql, []);
    expect(p).toMatch(/SEARCH c USING (COVERING )?INDEX nodes_parent/);
    expect(p).not.toMatch(/SEARCH c USING (COVERING )?INDEX nodes_state/);
    // дерево: корень, ветви, листья, черновики — тот же список, что у прежнего запроса без «+»
    await env.DB.prepare('DELETE FROM nodes').run();
    const ins = env.DB.prepare(`INSERT INTO nodes (id, parent, pos, title, body, status, by_sign, links, state, created_at) VALUES (?, ?, ?, 't', 'b', 's', 'x', '[]', ?, 0)`);
    const rows = Array.from({ length: 60 }, (_, i) => ins.bind(`n${i}`, i ? `n${Math.floor((i - 1) / 4)}` : null, i, i % 7 === 3 ? 'черновик' : 'опубликован'));
    await env.DB.batch(rows);
    const ids = async (q: string) => (await env.DB.prepare(q).all<{ id: string }>()).results.map((r) => r.id);
    const now = await ids(sql);
    expect(now.length).toBeGreaterThan(3);
    expect(now).toEqual(await ids(sql.replace('+c.state', 'c.state')));
  });

  it('прочие запросы, где в одном условии родитель и состояние узла, идут по nodes_parent или по ключу', async () => {
    const tree = `WITH RECURSIVE sub(id, top) AS (SELECT id, id FROM nodes WHERE parent = ?1 UNION ALL SELECT n.id, sub.top FROM nodes n JOIN sub ON n.parent = sub.id)`;
    expect(src('panel.ts')).toContain(tree);
    const up = 'WITH RECURSIVE sub(id) AS (SELECT ?3 UNION ALL SELECT n.id FROM nodes n JOIN sub ON n.parent = sub.id) UPDATE nodes SET state = ?1 WHERE +state = ?2 AND id IN (SELECT id FROM sub)';
    expect(src('panel.ts')).toContain(up);
    expect(await plan(tree + ' SELECT id FROM sub', ['n0'])).not.toMatch(/\bSCAN (n|nodes)\b(?! USING)|INDEX nodes_state/);
    const pu = await plan(up, ['x', 'y', 'n0']);
    expect(pu).toContain('nodes_parent');
    expect(pu).not.toContain('nodes_state');
  });
});
