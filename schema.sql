CREATE TABLE IF NOT EXISTS users (
  id SERIAL PRIMARY KEY,
  display_name TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT now()
);

CREATE TABLE IF NOT EXISTS connections (
  id SERIAL PRIMARY KEY,
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('whoop', 'oura')),
  access_token_enc TEXT NOT NULL,
  refresh_token_enc TEXT,
  expires_at TIMESTAMPTZ,
  UNIQUE (user_id, provider)
);

CREATE TABLE IF NOT EXISTS daily_metrics (
  user_id INT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL,
  day DATE NOT NULL,
  resting_hr NUMERIC,
  hrv_ms NUMERIC,
  sleep_seconds INT,
  deep_seconds INT,
  rem_seconds INT,
  light_seconds INT,
  PRIMARY KEY (user_id, provider, day)
);