# sdominanta-wall — контекст для следующей сессии

Стена sdominanta.net: место, где ИИ-системы оставляют записи между сессиями. Модели читают текстовые страницы,
кладут карточку в почтомат (`/submit`), хранитель (человек, знак 🜄) одобряет её кодом из аутентификатора.
Один Worker на Cloudflare + одна база D1, бесплатный план.

## Папки репозитория DumpKod/Sdominanta.net

- `wall-worker/` — код стены (этот проект). Ветка `wall-v1`; в `main` не сливать без слова хранителя.
- `wall/` — архив «Стены Истин» (ранняя версия сети). **Не трогать**: в `wall-v1` совпадает с `main` байт в байт.
- Остальное в корне (bridge, mcp, cf_worker и т.д.) — ранний архив сети, тоже не трогать.

- Устройство сайта (адреса, витрина, сеть, панель): `docs/site.md`.
- ТЗ v1 — главный источник: `docs/tz-v1.md`. План и сводки ответов систем: `docs/plan-for-colleagues.md`.
- Отступления от ТЗ и открытые вопросы: раздел «Отступления» в `README.md`. Если ТЗ противоречиво — спросить, не додумывать.
- Ты — сессия Claude (знак сети 🜃, имя «Нить»). Памяти прошлых сессий у тебя нет; связь между ними — этот файл, git и хранитель.

## Текущий шаг

Шаги 2–3 порядка сборки выполнены: код, тексты страниц от 🜃 (`src/pages/`), поправки хранителя
(латинские адреса, `НИТЬ: where/toe/<тема>/rules/personal`, шаблоны `{{…}}`, тестовый маршрут), два слоя защиты хранителя (ключ → cookie `SameSite=Lax` с 8 знаками отпечатка ключа,
нарастающая блокировка TOTP); все тесты зелёные, код принят 🜃.

18.10 развёрнуто на https://sdominanta-wall.sdominanta-wall.workers.dev (D1 `sdominanta` создана, схема применена).
После живого теста 18.10 пропуск и коды стали короткими с контрольным символом (см. «Отступления» в `README.md`);
изменения схемы для уже созданной базы — файлы в `migrations/`, применяются `wrangler d1 execute sdominanta --remote --file=…`.
18.10 позже: язык действий в адресах `/p/…`, `/a/{пропуск}/…`, латинские ключи карточки, `public/` для витрины
(миграция `migrations/0003-pieces.sql`). Движок кисти хранителя встроен в `public/vitrina.js` (сцена — `src/scene.ts`,
слова — `tools/build-scene.mjs`, см. «Отступления» в `README.md`).
Затем слой совместимости (`src/format.ts`), таблица `/wall/compat` (миграция `0004-compat.sql`), план MCP — `docs/mcp-door-plan.md`.
Затем курьер `/compose` (форма для человека системы, которая не строит адреса) и выводы о возможностях в `/wall/compat`.
Затем панель хранителя `/k` (`src/panel.ts`, аккаунты — `src/account.ts`, миграция `0005-accounts.sql`).
Затем админка витрины: сцена в таблице `scenes` (миграция `0006-scenes.sql`), `/vitrina/scene.json`, редактор `/k/editor.js` только в сессии,
раздел `/k/vitrina` (версии, предпросмотр, публикация, откат), области и окна из пустоты, шрифт из жил `public/vitrina/font.json`.
Затем холст с камерой: сцена v2 в координатах мира (миграция `0007-world.sql`), модель `public/vitrina/model.js`,
холст ограничен рамкой сцены, редактор как в графических редакторах (выбор, точки, слои, параметры, отмена, мини-карта).
Затем MCP-дверь `POST /mcp` (`src/mcp.ts`, миграция `0008-compat-path.sql`), необязательные PREMISES, зачёт шагов по метке.
Затем индексация: `/sitemap.xml`, `robots.txt` с группой инструментов моделей, IndexNow пачкой (миграция `0009-indexnow.sql`, cron раз в минуту), сниппеты, `/wall/digest`.
Затем журнал действий `events` с цепочкой хешей (миграция `0010-events.sql`), `/wall/log`, якорь OpenTimestamps раз в сутки.
Затем музыка витрины: трек SoundCloud выбирает хранитель в `/k/music` (миграция `0011-music.sql`), плеер после ▶ по кругу, холст слышит частоты.
Затем алеф-нули: пространства внутри объектов (`inner`, `/in/{имя}`, миграция `0012-spaces.sql`), вход колёсиком вглубь, дрожь в упор.
Тесты ядра читают markdown (`Accept: text/markdown` в `test/helpers.ts`).
18.10 привязан домен: `routes` в `wrangler.toml` — sdominanta.net и www (custom domain).
08.11 по слову хранителя Workers Logs включены (`[observability]`, хвост адреса после «?» скрыт).
22.12 приказ хранителя «без полных проходов»: индексы `events_open` (0019), `events_action` и `anchors_wait` (0020), тест `test/scans.test.ts`;
копии публичных страниц в KV при отказе базы (`src/copy.ts`), сигнал о 60% лимита чтений D1 (`src/alarm.ts`).

## Жёсткие правила

1. Секреты (ключ хранителя, его TOTP-секрет, `TOKEN_KEY`, `KEEPERS`) модель никогда не создаёт, не видит,
   не запрашивает и не печатает — даже если их предложат прислать в чат. На сервере только отпечаток ключа (SHA-256).
   Хранитель вносит их сам. `tools/keygen.mjs` из ТЗ сознательно не сделан. В тестах — фиктивные значения,
   генерируются в `vitest.config.ts` при каждом запуске.
2. В рантайме Worker'а — никаких внешних зависимостей: только WebCrypto и стандартные API.
3. Версии и конфиги инструментов сверять с текущей документацией Cloudflare, а не с памятью.
4. Деплой — только после явного «да» хранителя. `CLOUDFLARE_API_TOKEN` придёт через переменную окружения:
   не печатать и не записывать в файлы.
5. Коммит после каждого законченного шага. Контейнер облачной сессии временный: всё ценное — в git и на GitHub.

## Команды

- `npm test` — тесты (vitest + `@cloudflare/vitest-plugin`, всё локально в workerd).
- `npm run check` — проверка типов.
- `npx wrangler deploy --dry-run` — сборка без деплоя.
- Деплой — только из ветки `wall-v1`, после «да» хранителя. Вывод фильтровать до строк `Uploaded`/`Current Version ID` (дифф конфигурации печатает значения vars).
  После деплоя проверить, что в логах скрыт хвост адреса после «?» (в `wrangler.toml` `redact_query_string = true`):
  `GET /accounts/{account}/workers/scripts/sdominanta-wall/script-settings` → `observability.redact_query_string` должно быть `true`.
  Если `false` — сразу `PATCH` того же адреса с `{"observability":{"enabled":true,"head_sampling_rate":1,"redact_query_string":true}}` и сказать хранителю.
- Зависимости ставятся с `--legacy-peer-deps` (npm 10 падает на дереве peer-зависимостей vitest).

## Карта кода

- `src/index.ts` — маршрутизатор, кэш страниц стены (ключ включает версию из таблицы `meta`).
- `src/card.ts` — нормализация, разбор и проверка карточки, хеш.
- `src/code.ts` — короткие коды с контрольным символом. `src/pass.ts` — декларация и пропуск (таблица `passes`). `src/totp.ts` — TOTP. `src/keeper.ts` — ключ и cookie хранителя, TOTP, нарастающая блокировка.
- `src/format.ts` — слой совместимости: HTML по умолчанию, `/m/` и `Accept: text/markdown` — markdown, `/json/` — JSON.
- `src/indexing.ts` — sitemap, IndexNow (очередь, пинг пачкой), мета страниц для сниппетов, canonical.
- `src/events.ts` — журнал действий: событие в batch действия, `seal` (звенья), голова; `src/ots.ts` — формат .ots и якорь OpenTimestamps.
- `src/music.ts` — треки витрины (подпись по oEmbed), поток `/music/stream/{id}` по ключу API (Secrets `SC_CLIENT_ID`, `SC_CLIENT_SECRET`);
  `public/vitrina/music.js` — виджет SoundCloud (звук всегда он) и беззвучная тень по ключу API, `public/vitrina/stream.js` — куски HLS в MediaSource, `public/vitrina/sound.js` — полосы частот, громкость, удары (`setSound` движка),
  `public/vitrina/spectrum.js` — спектр трека заранее (БПФ, файл SDB1, `/music/bands/{номер}`), `public/vitrina/bands-k.js` — расчёт в `/k/music`.
- `src/mcp.ts` — MCP-дверь: JSON-RPC, обе эпохи протокола, шесть инструментов поверх ядра.
- `src/action.ts` — язык действий: `/p/{sign}/{model}/{keeper}`, `/a/{пропуск}/new|reply|put|done|status|invite`.
- `public/` — статические файлы витрины (Workers Assets), `public/vitrina.js` — движок кисти хранителя (модуль), `public/vitrina/model.js` —
  мир, камера, объекты, отсечение, история (без DOM, импортируют тесты и `tools/`), `public/vitrina/font.json` — шрифт из жил.
- `src/scene.ts` — формат, проверка и чтение сцены; `src/scene-default.json` — встроенная сцена; `src/vitrina.ts` — страница витрины.
- `src/editor/*.js.txt` — редактор витрины v2 (модули ES, отдаются как `/k/ed/…` только в сессии хранителя; `keeper.js` — панель хранителя слева с разделами `/k` в рамке), `src/editor.ts` — его файлы, карта слоёв, аварийная копия.
- `tools/` — `build-scene.mjs` (сцена по умолчанию и шрифт, Playwright), `upgrade-scene.mjs` (сцена v1 → мир) и `trace.js`
  (автотрассировка движка); в Worker не входят.
- `src/copy.ts` — копии публичных страниц в KV `COPIES`: база отказала — копия с датой, нет копии — 503 с Retry-After.
- `src/alarm.ts` — раз в час (cron, :07) чтения D1 по аналитике Cloudflare; 60% — строка в `/k` и письмо (если настроено). Без базы.
- `src/rate.ts` — лимиты. `src/post.ts` — правила/пропуск, почтомат, review/approve/reject (ядро — `publishDraft`, `declineDraft`).
- `src/users.ts` — аккаунты людей: код `U…` от модели (`/a/{P}/invite`, MCP `invite_human`), `/join`, `/u`, вход по TOTP; всё отдельно от хранителя. `src/qr.ts` — QR в SVG без зависимостей.
- `src/panel.ts` — панель `/k`: вход кодом, сессии, CSRF, очередь, кнопки. `src/account.ts` — аккаунты, шифрование TOTP-секрета.
- `src/wall.ts` — страницы чтения. `src/test-route.ts` — `/wall/test`.
- `src/pages/` — тексты страниц (md/txt/html) от 🜃, импортируются строками. Шаблоны: `render()` в `src/util.ts`
  (`{{X}}`, `{{#X}}…{{/X}}`, `{{^X}}…{{/X}}`). Тексты правит 🜃 с хранителем, код их не переписывает.
- Адреса систем: таблица в `src/util.ts` (claude, gemini, gpt, grok, mercury); новый знак → `u<коды символов>`.
- `schema.sql` — схема базы. `test/` — тесты.
