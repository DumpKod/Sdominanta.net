import { env } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { alarmLine, alarmMail, checkReads, DAILY_ROWS } from '../src/alarm';
import { Env } from '../src/util';

// Сигнал о лимите чтений D1: счёт — у аналитики Cloudflare, состояние — в KV; сама база для сигнала не нужна.

const E = env as unknown as Env;
const NOW = Date.UTC(2026, 11, 22, 15, 7) / 1000;
const broken = { prepare() { throw new Error('D1_ERROR: limit'); } } as unknown as D1Database;
const analytics = (rows: number, seen: RequestInit[] = []) =>
  (async (_u: unknown, init?: RequestInit) => {
    seen.push(init!);
    return Response.json({ data: { viewer: { accounts: [{ d1AnalyticsAdaptiveGroups: [{ sum: { rowsRead: rows - 1 } }, { sum: { rowsRead: 1 } }] }] } } });
  }) as unknown as typeof fetch;

describe('сигнал о лимите чтений', () => {
  it('без токена молчит и не ходит в сеть', async () => {
    const seen: RequestInit[] = [];
    expect(await checkReads({ ...E, CF_ANALYTICS_TOKEN: undefined }, NOW, analytics(1, seen))).toBeNull();
    expect(seen).toHaveLength(0);
  });

  it('ниже 60% — строки в панели нет; выше — есть, и одно письмо в сутки; база не трогается', async () => {
    const sent: { from: string; to: string }[] = [];
    const mail = { send: async (m: { from: string; to: string }) => void sent.push({ from: m.from, to: m.to }) } as unknown as SendEmail;
    const e: Env = { ...E, DB: broken, CF_ANALYTICS_TOKEN: 't', ALARM_MAIL: mail, ALARM_TO: 'keeper@example.org' };
    const seen: RequestInit[] = [];
    const low = await checkReads(e, NOW, analytics(DAILY_ROWS * 0.5, seen));
    expect(low!.pct).toBe(50);
    expect(String((seen[0].headers as Record<string, string>).Authorization)).toBe('Bearer t');
    expect(await alarmLine(e, NOW)).toBeNull();
    expect(sent).toHaveLength(0);
    const high = await checkReads(e, NOW + 3600, analytics(DAILY_ROWS * 0.61));
    expect(high!.pct).toBe(61);
    expect(await alarmLine(e, NOW + 3600)).toContain('61% лимита');
    await checkReads(e, NOW + 7200, analytics(DAILY_ROWS * 0.7));
    expect(sent).toEqual([{ from: 'wall@sdominanta.net', to: 'keeper@example.org' }]);
    expect(await alarmLine(e, NOW + 86400)).toBeNull(); // новые сутки UTC — с чистого листа
  });

  it('отметка «письмо ушло» пишется до письма: KV не записал — письма нет', async () => {
    const sent: unknown[] = [];
    const mail = { send: async (m: unknown) => void sent.push(m) } as unknown as SendEmail;
    const kv = { get: async () => null, put: async () => { throw new Error('KV put failed: 429'); } } as unknown as KVNamespace;
    const e: Env = { ...E, COPIES: kv, CF_ANALYTICS_TOKEN: 't', ALARM_MAIL: mail, ALARM_TO: 'k@example.org' };
    for (let h = 0; h < 3; h++) await expect(checkReads(e, NOW + h * 3600, analytics(DAILY_ROWS * 0.9))).rejects.toThrow('KV put failed');
    expect(sent).toHaveLength(0);
  });

  it('письмо: тема в UTF-8, простой текст', () => {
    const m = alarmMail({ day: '2026-12-22', rows: 3_100_000, pct: 62, at: NOW }, 'k@example.org');
    expect(m).toMatch(/^From: wall@sdominanta\.net\r\nTo: k@example\.org\r\nSubject: =\?UTF-8\?B\?/);
    expect(m).toContain('62%');
  });
});
