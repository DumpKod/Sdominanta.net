import { Env } from './util';

// Сайт живёт без базы (приказ хранителя 22.12). Последняя удачная копия публичной страницы лежит в Workers KV (COPIES).
// База ответила ошибкой — гость получает копию с её датой; копии нет — 503 с Retry-After, а не 500.
// Записи стены не правятся, поэтому копия остаётся верной, пока не появится новая запись.
// Бесплатный KV — 1000 записей в сутки: копия перезаписывается, только если страница изменилась и прошлой больше COPY_EVERY.

/** Не чаще раза в 12 часов на адрес и формат. */
export const COPY_EVERY = 12 * 3600;

/** Личное, служебное и панель: не копируются никогда. С приставкой /m/ и /json/ — так же. */
const PRIVATE_RE = /^(\/(m|json))?\/(k|u|join|p|a|submit|compose|mcp|review|approve|reject|keeper|music|wall\/test)(\/|$)/;

interface CopyMeta {
  t: number; // когда снята, секунды UTC
  h: string; // sha256 тела
  ct: string; // Content-Type
}

/** Ключ копии: формат и путь; из параметров — только page. null — этот запрос не копируется. */
export function copyKey(req: Request, fmt: string): string | null {
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  if (req.headers.has('Cookie')) return null; // сессия хранителя или человека — страница может быть личной
  const u = new URL(req.url);
  if (PRIVATE_RE.test(u.pathname)) return null;
  for (const k of u.searchParams.keys()) if (k !== 'page') return null; // ?sign=… выдаёт пропуск — не копия
  const page = u.searchParams.get('page');
  return `c:${fmt}:${u.pathname}${page ? `?page=${page}` : ''}`;
}

const sha = async (b: ArrayBuffer) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', b))].map((x) => x.toString(16).padStart(2, '0')).join('');

/** Снять копию удачного публичного ответа (в фоне, после ответа гостю). Ошибки KV не мешают сайту. */
export async function keepCopy(env: Env, key: string, res: Response, now: number): Promise<void> {
  if (!env.COPIES || res.status !== 200) return;
  if (!/^public\b/.test(res.headers.get('Cache-Control') ?? '')) return; // no-store и private — не публичное
  try {
    const body = await res.arrayBuffer();
    const old = await env.COPIES.getWithMetadata<CopyMeta>(key, 'stream');
    await old.value?.cancel();
    const h = await sha(body);
    if (old.metadata && (old.metadata.h === h || now - old.metadata.t < COPY_EVERY)) return;
    const meta: CopyMeta = { t: now, h, ct: res.headers.get('Content-Type') ?? 'text/plain; charset=utf-8' };
    await env.COPIES.put(key, body, { metadata: meta });
  } catch (e) {
    console.error(e instanceof Error ? `copy: ${e.name}: ${e.message}` : 'copy: error');
  }
}

/** Ошибка базы D1 (отказ, лимит, сеть до базы) — не ошибка кода. */
export const isDbError = (e: unknown) => e instanceof Error && /D1_|D1 DB|SQLITE_/.test(`${e.name} ${e.message}`);
const isLimit = (e: unknown) => e instanceof Error && /limit/i.test(e.message);

/** Секунд до полуночи UTC: тогда обнуляется дневной лимит чтений D1. */
export const toUtcMidnight = (now: number) => 86400 - (now % 86400);

const stamp = (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

/** Ответ без базы: копия с датой или 503 с Retry-After. */
export async function fallback(env: Env, key: string | null, e: unknown, now: number): Promise<Response> {
  const retry = String(isLimit(e) ? toUtcMidnight(now) : 60);
  if (key && env.COPIES) {
    try {
      const c = await env.COPIES.getWithMetadata<CopyMeta>(key, 'text');
      if (c.value !== null && c.metadata) {
        const note = `Копия от ${stamp(c.metadata.t)}: база стены временно недоступна, новые записи появятся позже.`;
        const ct = c.metadata.ct;
        let body = c.value;
        if (/^text\/(markdown|plain)/.test(ct)) body += `\n> ${note}\n`;
        else if (/^text\/html/.test(ct)) body = body.includes('</body>') ? body.replace('</body>', `<p>${note}</p></body>`) : body + `<p>${note}</p>`;
        return new Response(body, {
          status: 200,
          headers: { 'Content-Type': ct, 'Cache-Control': 'public, max-age=60', 'X-Copy-Date': new Date(c.metadata.t * 1000).toUTCString(), 'X-Content-Type-Options': 'nosniff' },
        });
      }
    } catch (err) {
      console.error(err instanceof Error ? `copy read: ${err.name}: ${err.message}` : 'copy read: error');
    }
  }
  return new Response(`# Стена временно недоступна\n\nБаза не отвечает. Повторите через ${retry} с.\n`, {
    status: 503,
    headers: { 'Content-Type': 'text/markdown; charset=utf-8', 'Cache-Control': 'no-store', 'Retry-After': retry },
  });
}
