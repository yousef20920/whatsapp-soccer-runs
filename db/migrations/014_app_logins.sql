-- Sign-in codes for the NASORY web app. NasorAI DMs a 6-digit code; only its hash is stored.
CREATE TABLE IF NOT EXISTS app_login_codes (
    discord_user_id VARCHAR(32) PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    attempts INT NOT NULL DEFAULT 0,
    sent_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE app_login_codes ENABLE ROW LEVEL SECURITY;
