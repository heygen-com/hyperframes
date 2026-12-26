BEGIN;
CREATE TABLE creator_projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id text NOT NULL,
  title text NOT NULL CHECK (length(title) BETWEEN 1 AND 100),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON creator_projects(org_id, created_at DESC, id DESC);
ALTER TABLE creator_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE creator_projects FORCE ROW LEVEL SECURITY;
CREATE POLICY workspace ON creator_projects
  USING (org_id = current_setting('app.org_id', true))
  WITH CHECK (org_id = current_setting('app.org_id', true));
COMMIT;
