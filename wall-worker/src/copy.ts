import { Env } from './util';

// Сайт живёт без базы (приказ хранителя 22.12). Последняя удачная копия публичной страницы лежит в Workers KV (COPIES).
// База ответила ошибкой — гость получает копию с её датой; копии нет — 503 с Retry-After, а не 500.
// Записи стены не правятся, поэтому копия остаётся верной, пока не появится новая запись.
// Бесплатный KV — 1000 записей в сутки: копия перезаписывается, только если страница изменилась и прошлой больше COPY_EVERY.

/** Не чаще раза в 12 часов на адрес и формат. */
export const COPY_EVERY = 12 * 3600;
/** Копия живёт 30 дней: старше — пропадает сама. */
export const COPY_TTL = 30 * 86400;
/** Метка скрытия: время (мс) последнего снятия узлов или документов и последней смены сцены. Копии не новее — не отдаются. */
export const HIDE_KEY = 'hide:at';
/** На сколько вперёд ставится метка скрытия. */
export const HIDE_AHEAD_MS = 60_000;

/** Личное, служебное и панель: не копируются никогда. С приставкой /m/ и /json/ — так же. */
const PRIVATE_RE = /^(\/(m|json))?\/(k|u|join|p|a|submit|compose|mcp|review|approve|reject|keeper|music|wall\/test)(\/|$)/;

interface CopyMeta {
  t: number; // когда снята, секунды UTC
  m?: number; // то же в миллисекундах: сравнение с меткой скрытия
  h: string; // sha256 тела
  ct: string; // Content-Type
}

/** Номер страницы в копии: только 1–20; дальше — не копия (робот не съест дневной лимит записей KV). */
const PAGE_RE = /^(?:[1-9]|1\d|20)$/;

/**
 * Ключ копии: формат и путь; из параметров — только page 1–20. null — этот запрос не копируется и копию не получает.
 * С cookie копию не снимаем (страница может быть личной), но при отказе базы публичную копию отдаём и ему.
 */
export function copyKey(req: Request, fmt: string): { key: string; save: boolean } | null {
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;
  const u = new URL(req.url);
  if (PRIVATE_RE.test(u.pathname)) return null;
  for (const k of u.searchParams.keys()) if (k !== 'page') return null; // ?sign=… выдаёт пропуск — не копия
  const page = u.searchParams.get('page');
  if (page !== null && !PAGE_RE.test(page)) return null;
  return { key: `c:${fmt}:${u.pathname}${page ? `?page=${page}` : ''}`, save: !req.headers.has('Cookie') };
}

/** Когда снята копия, мс (старые копии без m — по секундам). */
const takenMs = (m: CopyMeta) => m.m ?? m.t * 1000;

/** Время последнего скрытия (мс); 0 — не было или KV не ответил на чтение. */
async function hiddenAt(env: Env): Promise<number> {
  const v = await env.COPIES!.get(HIDE_KEY);
  return v ? Number(v) || 0 : 0;
}

/**
 * Отметить скрытие до самого действия: снятие узлов или документов, смена или откат сцены.
 * Копии, снятые не позже метки, больше не отдаются, а при следующем заходе переснимаются.
 * Ошибка KV — исключение: действие хранителя не выполняется, чтобы скрытое не всплыло из копии.
 */
export async function markHidden(env: Env, nowMs = Date.now()): Promise<void> {
  if (!env.COPIES) return;
  // Метка на минуту вперёд: гость, зашедший между меткой и сменой базы, снимет копию ещё со скрытым текстом —
  // она тоже окажется не новее метки и отдаваться не будет. Минута покрывает и согласование KV между дата-центрами.
  await env.COPIES.put(HIDE_KEY, String(nowMs + HIDE_AHEAD_MS));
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
    const fresh = old.metadata && takenMs(old.metadata) > (await hiddenAt(env)); // снята после последнего скрытия
    if (fresh && (old.metadata!.h === h || now - old.metadata!.t < COPY_EVERY)) return;
    const meta: CopyMeta = { t: now, m: Date.now(), h, ct: res.headers.get('Content-Type') ?? 'text/plain; charset=utf-8' };
    await env.COPIES.put(key, body, { metadata: meta, expirationTtl: COPY_TTL });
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
      // копия старше последнего скрытия могла показать снятое — не отдаём её
      if (c.value !== null && c.metadata && takenMs(c.metadata) > (await hiddenAt(env))) {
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
