-- ListCub v1.0 Simplified Auth Migration
-- Adds passcode_fingerprint so changing ACCESS_PASSCODE in Cloudflare Secrets
-- automatically bumps auth_epoch and invalidates all prior sessions.

ALTER TABLE instance ADD COLUMN passcode_fingerprint TEXT;
