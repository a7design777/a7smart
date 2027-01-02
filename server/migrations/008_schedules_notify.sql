-- Розклад сценаріїв і пам'ять про надіслані сповіщення.
-- Окремі таблиці, а не колонки в scenes: без міграції сценарії й далі працюють.
CREATE TABLE IF NOT EXISTS scene_schedules (
  scene_id INTEGER PRIMARY KEY REFERENCES scenes(id) ON DELETE CASCADE,
  time     TEXT NOT NULL,
  days     TEXT NOT NULL,
  last_run TEXT
);

CREATE TABLE IF NOT EXISTS notify_state (
  key     TEXT PRIMARY KEY,
  message TEXT NOT NULL
);
