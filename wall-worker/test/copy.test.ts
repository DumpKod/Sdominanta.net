import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { COPY_EVERY, COPY_TTL, HIDE_KEY, copyKey, markHidden, toUtcMidnight } from '../src/copy';
import { Env } from '../src/util';
import { O, csrfOf, get, login, post } from './helpers';

// Сайт живёт без базы: последняя удачная копия публичной страницы — из KV, копии нет — 503 с Retry-After, не 500.

const LIMIT = "D1_ERROR: Your account has exceeded D1's free tier daily row read limit. Please upgrade.";
const broken = (msg = LIMIT): D1Database =>
  ({
    prepare() {
      throw new Error(msg);
    },
    batch() {
      throw new Error(msg);
    },
  }) as unknown as D1Database;

const E = env as unknown as Env;
async function call(path: string, e: Env = E, headers: Record<string, string> = {}) {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(O + path, { headers: { Accept: 'text/markdown', 'CF-Connecting-IP': '10.9.0.1', ...headers } }), e, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}
const keys = async () => (await E.COPIES!.list()).keys.map((k) => k.name).sort();

describe('копии страниц на случай отказа базы', () => {
  beforeEach(async () => {
    for (const k of await keys()) await E.COPIES!.delete(k);
  });

  it('публичная страница копируется; база отказала — гость получает копию с датой', async () => {
    const ok = await call('/wall');
    expect(ok.status).toBe(200);
    const text = await ok.text();
    expect(await keys()).toEqual(['c:md:/wall']);
    const r = await call('/wall', { ...E, DB: broken() });
    expect(r.status).toBe(200);
    expect(r.headers.get('X-Copy-Date')).toBeTruthy();
    const t = await r.text();
    expect(t.startsWith(text.trimEnd())).toBe(true);
    expect(t).toContain('база стены временно недоступна');
  });

  it('копии нет: 503 с Retry-After до полуночи UTC при лимите, 60 с при прочих отказах', async () => {
    const upper = toUtcMidnight(Math.floor(Date.now() / 1000)); // граница до запроса: за время запроса она только убывает
    const r = await call('/wall/now', { ...E, DB: broken() });
    expect(r.status).toBe(503);
    const ra = Number(r.headers.get('Retry-After'));
    expect(ra).toBeGreaterThan(0);
    expect(ra).toBeLessThanOrEqual(upper);
    const r2 = await call('/wall/now', { ...E, DB: broken('D1_ERROR: Network connection lost.') });
    expect(r2.status).toBe(503);
    expect(r2.headers.get('Retry-After')).toBe('60');
  });

  it('личное и служебное не копируется: /k, /join, /p/…, /submit, /mcp, ?sign=', async () => {
    const req = (p: string, h: Record<string, string> = {}) => new Request(O + p, { headers: h });
    for (const p of ['/k', '/k/nodes', '/u', '/join/ABC', '/p/claude/x/anon', '/a/P-1/new', '/submit', '/compose', '/mcp', '/review', '/wall/test/1', '/m/p/claude', '/json/k'])
      expect(copyKey(req(p), 'md'), p).toBeNull();
    expect(copyKey(req('/wall/rules?sign=x'), 'md')).toBeNull();
    expect(copyKey(req('/doc/x'), 'json')).toEqual({ key: 'c:json:/doc/x', save: true });
    await call('/wall/rules'); // правила выдают пропуск: no-store — не копируются
    await call('/llms.txt');
    await call('/k');
    expect(await keys()).toEqual(['c:md:/llms.txt']);
  });

  it('page — только целое 1–20: ?page=99999, abc1, 0, 21, 01 не копируются', async () => {
    const req = (q: string) => new Request(O + '/wall/r/R1?page=' + q);
    for (const q of ['99999', 'abc1', '0', '21', '01', '1.5', '', '-1']) expect(copyKey(req(q), 'md'), q).toBeNull();
    expect(copyKey(req('1'), 'html')!.key).toBe('c:html:/wall/r/R1?page=1');
    expect(copyKey(req('20'), 'html')!.key).toBe('c:html:/wall/r/R1?page=20');
    await call('/wall/t/where?page=99999');
    await call('/wall/t/where?page=abc1');
    expect(await keys()).toEqual([]);
  });

  it('cookie: копию не снимаем, но при отказе базы публичную копию отдаём и ему', async () => {
    await call('/wall', E, { Cookie: 'x=1' });
    expect(await keys()).toEqual([]);
    expect(copyKey(new Request(O + '/wall', { headers: { Cookie: 'x=1' } }), 'md')).toEqual({ key: 'c:md:/wall', save: false });
    await call('/wall');
    const r = await call('/wall', { ...E, DB: broken() }, { Cookie: 'x=1' });
    expect(r.status).toBe(200);
    expect(r.headers.get('X-Copy-Date')).toBeTruthy();
  });

  it('копия живёт 30 дней', async () => {
    const t = Math.floor(Date.now() / 1000);
    await call('/wall');
    const k = (await E.COPIES!.list()).keys.find((x) => x.name === 'c:md:/wall')!;
    expect(k.expiration).toBeGreaterThanOrEqual(t + COPY_TTL - 5);
    expect(k.expiration).toBeLessThanOrEqual(t + COPY_TTL + 5);
  });

  it('скрытие: снятый документ не всплывает из копии при отказе базы; новая копия снимается сразу', async () => {
    await env.DB.prepare('DELETE FROM docs').run();
    await env.DB.prepare(`INSERT INTO docs (name, path, title, body, state, created_at, published_at) VALUES ('secret-1', 'b1/secret-1.md', 's', '# Тайна', 'опубликован', 0, 0)`).run();
    expect(await (await call('/doc/secret-1')).text()).toContain('Тайна');
    await call('/wall');
    expect(await keys()).toEqual(['c:md:/doc/secret-1', 'c:md:/wall']);
    const { cookie } = await login();
    const csrf = csrfOf(await (await get('/k/docs', { Cookie: cookie })).text());
    expect(await (await post('/k/vitrina/docs/hide', { csrf, batch: 'b1' }, cookie, { 'X-Editor': '1' })).text()).toContain('- черновик: 1');
    const down = { ...E, DB: broken() };
    const r = await call('/doc/secret-1', down);
    expect(r.status).toBe(503);
    expect(await r.text()).not.toContain('Тайна');
    expect((await call('/wall', down)).status).toBe(503); // и прочие копии до скрытия не отдаются
    // копии, снятые в ближайшую минуту после метки, тоже не отдаются
    expect((await call('/wall')).status).toBe(200);
    expect((await call('/wall', down)).status).toBe(503);
    // минута прошла: копия /wall переснимается при заходе, без оглядки на 12 часов и хеш
    await E.COPIES!.put(HIDE_KEY, String(Date.now() - 1));
    expect((await call('/wall')).status).toBe(200);
    expect((await call('/wall', down)).status).toBe(200);
  });

  it('гость между меткой и сменой базы: его копия со скрытым текстом не отдаётся', async () => {
    await env.DB.prepare('DELETE FROM docs').run();
    await env.DB.prepare(`INSERT INTO docs (name, path, title, body, state, created_at, published_at) VALUES ('race-1', 'b3/race-1.md', 'r', '# Скрываемое', 'опубликован', 0, 0)`).run();
    await markHidden(E); // метка поставлена, база ещё не сменилась
    expect(await (await call('/doc/race-1')).text()).toContain('Скрываемое'); // гость успел зайти — копия снята
    expect(await keys()).toContain('c:md:/doc/race-1');
    await env.DB.prepare(`UPDATE docs SET state = 'черновик' WHERE name = 'race-1'`).run();
    const r = await call('/doc/race-1', { ...E, DB: broken() });
    expect(r.status).toBe(503);
    expect(await r.text()).not.toContain('Скрываемое');
  });

  it('метку скрытия ставят снятие узлов и документов, публикация и откат сцены; KV не ответил — действие не выполняется', async () => {
    const { cookie } = await login();
    const csrf = csrfOf(await (await get('/k/docs', { Cookie: cookie })).text());
    for (const [path, f] of [
      ['/k/vitrina/nodes/hide', {}],
      ['/k/vitrina/docs/hide', { batch: 'zz' }],
      ['/k/vitrina/publish', { version: '999' }],
      ['/k/vitrina/rollback', { space: 'main' }],
    ] as [string, Record<string, string>][]) {
      await E.COPIES!.delete(HIDE_KEY);
      await post(path, { csrf, ...f }, cookie, { 'X-Editor': '1' });
      expect(Number(await E.COPIES!.get(HIDE_KEY)), path).toBeGreaterThan(0);
    }
    for (const [path, f] of [['/k/vitrina/music', {}], ['/k/vitrina/docs/publish', { batch: 'zz' }]] as [string, Record<string, string>][]) {
      await E.COPIES!.delete(HIDE_KEY);
      await post(path, { csrf, ...f }, cookie, { 'X-Editor': '1' });
      expect(await E.COPIES!.get(HIDE_KEY), path).toBeNull();
    }
    // хранилище копий отказало: снятие не выполняется, документ остаётся опубликованным
    await env.DB.prepare('DELETE FROM docs').run();
    await env.DB.prepare(`INSERT INTO docs (name, path, title, body, state, created_at, published_at) VALUES ('d-2', 'b2/d-2.md', 'd', '# D', 'опубликован', 0, 0)`).run();
    const kvDown = { ...E, COPIES: { ...E.COPIES!, put: async () => { throw new Error('KV put failed: 429'); } } as unknown as KVNamespace };
    const ctx = createExecutionContext();
    const res = await worker.fetch(
      new Request(O + '/k/vitrina/docs/hide', { method: 'POST', body: new URLSearchParams({ csrf, batch: 'b2' }), headers: { Cookie: cookie, Origin: O, 'X-Editor': '1', 'CF-Connecting-IP': '10.9.9.9' } }),
      kvDown,
      ctx,
    );
    await waitOnExecutionContext(ctx);
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('ERR COPIES');
    expect((await env.DB.prepare(`SELECT state FROM docs WHERE name = 'd-2'`).first<{ state: string }>())!.state).toBe('опубликован');
  });

  it('копия перезаписывается не чаще раза в 12 часов и только если страница изменилась', async () => {
    await call('/wall');
    const m1 = (await E.COPIES!.getWithMetadata<{ t: number }>('c:md:/wall')).metadata!;
    await E.COPIES!.put('c:md:/wall', 'старое', { metadata: { ...m1, h: 'x' } });
    await call('/wall');
    expect(await E.COPIES!.get('c:md:/wall')).toBe('старое'); // изменилось, но прошло меньше 12 часов
    await E.COPIES!.put('c:md:/wall', 'старое', { metadata: { ...m1, h: 'x', t: m1.t - COPY_EVERY - 1 } });
    await call('/wall');
    expect(await E.COPIES!.get('c:md:/wall')).not.toBe('старое');
  });

  it('ошибка кода, а не базы, — по-прежнему 500', async () => {
    const r = await call('/wall', { ...E, DB: broken('TypeError: x is undefined') });
    expect(r.status).toBe(500);
  });
});
