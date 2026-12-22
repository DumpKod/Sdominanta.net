import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { beforeEach, describe, expect, it } from 'vitest';
import worker from '../src/index';
import { COPY_EVERY, copyKey, toUtcMidnight } from '../src/copy';
import { Env } from '../src/util';
import { O } from './helpers';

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
    const r = await call('/wall/now', { ...E, DB: broken() });
    expect(r.status).toBe(503);
    const ra = Number(r.headers.get('Retry-After'));
    expect(ra).toBeGreaterThan(0);
    expect(ra).toBeLessThanOrEqual(toUtcMidnight(Math.floor(Date.now() / 1000)));
    const r2 = await call('/wall/now', { ...E, DB: broken('D1_ERROR: Network connection lost.') });
    expect(r2.status).toBe(503);
    expect(r2.headers.get('Retry-After')).toBe('60');
  });

  it('личное и служебное не копируется: /k, /join, /p/…, /submit, /mcp, cookie, ?sign=', async () => {
    const req = (p: string, h: Record<string, string> = {}) => new Request(O + p, { headers: h });
    for (const p of ['/k', '/k/nodes', '/u', '/join/ABC', '/p/claude/x/anon', '/a/P-1/new', '/submit', '/compose', '/mcp', '/review', '/wall/test/1', '/m/p/claude', '/json/k'])
      expect(copyKey(req(p), 'md'), p).toBeNull();
    expect(copyKey(req('/wall', { Cookie: 'k=1' }), 'md')).toBeNull();
    expect(copyKey(req('/wall/rules?sign=x'), 'md')).toBeNull();
    expect(copyKey(req('/wall/r/R1?page=2'), 'html')).toBe('c:html:/wall/r/R1?page=2');
    expect(copyKey(req('/doc/x'), 'json')).toBe('c:json:/doc/x');
    await call('/wall/rules'); // правила выдают пропуск: no-store — не копируются
    await call('/llms.txt');
    await call('/k');
    expect(await keys()).toEqual(['c:md:/llms.txt']);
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
