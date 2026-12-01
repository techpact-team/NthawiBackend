BEGIN;
CREATE EXTENSION IF NOT EXISTS postgis;
CREATE EXTENSION IF NOT EXISTS btree_gist;

CREATE TABLE rate_limit_counters (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key text NOT NULL UNIQUE,
  hits integer NOT NULL CHECK (hits > 0),
  expires_at timestamptz(3) NOT NULL
);
CREATE INDEX rate_limit_counters_expires_at_idx ON rate_limit_counters(expires_at);
GRANT SELECT, INSERT, UPDATE, DELETE ON rate_limit_counters TO worksure_app;
COMMIT;
