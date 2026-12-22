-- Без полных проходов (приказ хранителя 22.12): цена минуты не растёт с возрастом сети.
-- Хронология записи (/wall/r/R…/log): оспаривания «…←R» ищутся только среди событий contest.
CREATE INDEX IF NOT EXISTS events_action ON events (action);
-- Cron: проверка ждущих якорей OpenTimestamps (src/ots.ts, upgradeAnchors).
CREATE INDEX IF NOT EXISTS anchors_wait ON anchors (state, checked_at);
