CREATE TABLE "public_page_refreshes" (
	"path" text PRIMARY KEY NOT NULL,
	"versions" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"pending" boolean DEFAULT true NOT NULL,
	"urgent" boolean DEFAULT false NOT NULL,
	"lease_token" uuid,
	"lease_until" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "public_page_refreshes" ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Retention protects a whole repository during a summary. Re-fetching needs
-- a concrete dependency on the commit. The provider has its saved payload.
CREATE VIEW public.github_referenced_commits WITH (security_invoker = true) AS
  SELECT logical_repository_id AS repository_id, logical_sha AS sha
  FROM public.github_work_unit_memberships
  UNION ALL
  SELECT commit_repository_id, commit_sha FROM public.github_ref_memberships
  UNION ALL
  SELECT m.commit_repository_id, m.commit_sha
  FROM public.github_pull_request_memberships m
  JOIN public.github_pull_requests p ON p.snapshot_id = m.version_id;
--> statement-breakpoint
REVOKE ALL ON public.github_referenced_commits FROM PUBLIC;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION github_commit_evidence_needed(repo text, commit_sha text) RETURNS boolean
LANGUAGE sql STABLE SET search_path = public AS $$
  SELECT EXISTS (SELECT 1 FROM github_referenced_commits WHERE repository_id = repo AND sha = $2)
    OR EXISTS (SELECT 1 FROM github_work_unit_summary_attempts WHERE repository_id = repo
      AND state IN ('pending', 'processing', 'retryable'))
$$;
--> statement-breakpoint
-- Public snapshots also depend on current repository visibility, before projection.
CREATE OR REPLACE FUNCTION advance_github_repository_visibility_revision() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE visibility_revision bigint;
BEGIN
  IF EXISTS (
    SELECT 1 FROM previous_repositories previous
    JOIN current_repositories current USING (id)
    WHERE previous.visibility IS DISTINCT FROM current.visibility
      AND EXISTS (
        SELECT 1 FROM github_activity_snapshots snapshots
        WHERE snapshots.repository_id = current.id
      )
  ) THEN
    -- Advance once per statement, after all repository rows have been updated.
    UPDATE github_public_feed_head
    SET feed_revision = feed_revision + 1,
        head_content_revision = head_content_revision + 1,
        ordering_revision = ordering_revision + 1,
        last_published_at = now()
    WHERE id = true RETURNING feed_revision INTO visibility_revision;
    IF NOT FOUND THEN RAISE EXCEPTION 'The GitHub public feed head is missing'; END IF;
    -- A visibility change bypasses the normal HTML batch and supersedes
    -- any in-flight warm. The new lease cannot be cleared by its predecessor.
    INSERT INTO public_page_refreshes AS p (path, urgent, versions)
    SELECT path, true, jsonb_build_object('visibility', visibility_revision::text)
    FROM (VALUES ('/'), ('/work')) AS paths(path)
    ON CONFLICT (path) DO UPDATE SET pending = true, urgent = true,
      versions = (p.versions - 'github') || excluded.versions,
      lease_token = null, lease_until = null;
  END IF;
  RETURN NULL;
END;
$$;
