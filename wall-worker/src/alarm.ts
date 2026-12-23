import { EmailMessage } from 'cloudflare:email';
import { Env } from './util';

// Сигнал о лимите чтений D1 (приказ хранителя 22.12). Не зависит от самой базы: счёт берётся у аналитики Cloudflare
// (токен только на чтение аналитики, Secrets хранителя CF_ANALYTICS_TOKEN), состояние — в KV (COPIES), не в D1.
// Раз в час из cron. При 60% дневного лимита — строка в панели /k и, если настроена почта, одно письмо в сутки.

/** Аккаунт Cloudflare стены: не секрет, по нему аналитика считает чтения всех баз аккаунта. */
export const ACCOUNT = 'f32b811e482a896ea1e49dcdfaa92538';
/** Бесплатный дневной лимит чтений строк D1 на аккаунт; обнуляется в полночь UTC. */
export const DAILY_ROWS = 5_000_000;
export const ALARM_AT = 0.6;
export const ALARM_FROM = 'wall@sdominanta.net';

export interface Alarm {
  day: string; // ГГГГ-ММ-ДД UTC
  rows: number;
  pct: number; // 0..100
  at: number; // секунды UTC, когда посчитано
  mailed?: boolean;
}

const dayOf = (now: number) => new Date(now * 1000).toISOString().slice(0, 10);
const keyOf = (day: string) => `alarm:${day}`;

/** Прочитано строк за сутки UTC по аналитике Cloudflare. null — нет токена или аналитика не ответила. */
export async function rowsToday(env: Env, now: number, f: typeof fetch = fetch): Promise<number | null> {
  if (!env.CF_ANALYTICS_TOKEN) return null;
  const day = dayOf(now);
  const query = `query($a:String!,$d:Date!){viewer{accounts(filter:{accountTag:$a}){d1AnalyticsAdaptiveGroups(limit:1000,filter:{date:$d}){sum{rowsRead}}}}}`;
  const r = await f('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, variables: { a: ACCOUNT, d: day } }),
  });
  if (!r.ok) return null;
  const j = (await r.json()) as { data?: { viewer?: { accounts?: { d1AnalyticsAdaptiveGroups?: { sum: { rowsRead: number } }[] }[] } } };
  const g = j.data?.viewer?.accounts?.[0]?.d1AnalyticsAdaptiveGroups;
  return g ? g.reduce((s, x) => s + (x.sum?.rowsRead ?? 0), 0) : null;
}

/** Письмо хранителю: простой текст, без внешних библиотек. */
export function alarmMail(a: Alarm, to: string): string {
  const subj = `=?UTF-8?B?${btoa(String.fromCharCode(...new TextEncoder().encode(`Стена: ${a.pct}% дневного лимита чтений D1`)))}?=`;
  const body = [
    `За ${a.day} (UTC) база стены прочитала ${a.rows.toLocaleString('ru-RU')} строк из ${DAILY_ROWS.toLocaleString('ru-RU')} — ${a.pct}%.`,
    'На 100% база до полуночи UTC отвечает отказом; гости видят копии страниц или 503.',
    'Подробно: панель Cloudflare → D1 → sdominanta → Overview; панель стены /k.',
  ].join('\r\n');
  return [
    `From: ${ALARM_FROM}`,
    `To: ${to}`,
    `Subject: ${subj}`,
    `Message-ID: <alarm-${a.day}-${a.at}@sdominanta.net>`,
    `Date: ${new Date(a.at * 1000).toUTCString()}`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: 8bit',
    '',
    body,
  ].join('\r\n');
}

/** Раз в час: посчитать, запомнить в KV, при пороге — одно письмо в сутки. Ошибки не мешают остальному cron. */
export async function checkReads(env: Env, now: number, f: typeof fetch = fetch): Promise<Alarm | null> {
  if (!env.COPIES) return null;
  const rows = await rowsToday(env, now, f);
  if (rows === null) return null;
  const day = dayOf(now);
  const old = await env.COPIES.get<Alarm>(keyOf(day), 'json');
  const a: Alarm = { day, rows, pct: Math.round((rows / DAILY_ROWS) * 100), at: now, mailed: old?.mailed };
  if (rows >= DAILY_ROWS * ALARM_AT && !a.mailed && env.ALARM_MAIL && env.ALARM_TO) {
    // Сначала отметка «письмо ушло», потом письмо: не записалась — не шлём (иначе при отказе KV письмо каждый час).
    a.mailed = true;
    await env.COPIES.put(keyOf(day), JSON.stringify(a), { expirationTtl: 3 * 86400 });
    await env.ALARM_MAIL.send(new EmailMessage(ALARM_FROM, env.ALARM_TO, alarmMail(a, env.ALARM_TO)));
    return a;
  }
  await env.COPIES.put(keyOf(day), JSON.stringify(a), { expirationTtl: 3 * 86400 });
  return a;
}

/** Строка для панели /k: только если сегодня порог пройден. Читает KV, не базу. */
export async function alarmLine(env: Env, now: number): Promise<string | null> {
  if (!env.COPIES) return null;
  try {
    const a = await env.COPIES.get<Alarm>(keyOf(dayOf(now)), 'json');
    if (!a || a.rows < DAILY_ROWS * ALARM_AT) return null;
    return `Чтения D1 за сутки: ${a.pct}% лимита (${a.rows.toLocaleString('ru-RU')} строк, на ${new Date(a.at * 1000).toISOString().slice(11, 16)} UTC)`;
  } catch {
    return null;
  }
}
