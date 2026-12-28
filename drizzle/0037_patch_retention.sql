ALTER TABLE "github_pull_requests" ALTER COLUMN "file_facts_digest" DROP EXPRESSION;--> statement-breakpoint
ALTER TABLE "github_commits" ADD COLUMN "file_facts_stored_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "github_pull_requests" ADD COLUMN "file_facts_pruned_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "github_pull_requests" ADD COLUMN "file_facts_stored_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "github_work_units" ADD COLUMN "patch_retry_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "github_work_units" ADD COLUMN "patch_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "github_work_units" ADD COLUMN "patch_snapshot_id" uuid;--> statement-breakpoint
CREATE INDEX "gh_work_units_patch_due" ON "github_work_units" USING btree ("patch_retry_at") WHERE "github_work_units"."patch_retry_at" is not null;
--> statement-breakpoint
-- Preserve file order, counters, binary flags and metadata-only changes.
CREATE FUNCTION public.github_without_patches(facts jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path = pg_catalog AS $$
  SELECT coalesce(jsonb_agg(
    CASE WHEN value->>'patch' IS NULL THEN value
         ELSE value || jsonb_build_object('patch', null, 'patchComplete', false) END
    ORDER BY position), '[]'::jsonb)
  FROM jsonb_array_elements(facts) WITH ORDINALITY AS entry(value, position)
$$;
--> statement-breakpoint
-- The existing commit trigger follows the function through its rename.
ALTER FUNCTION public.record_github_commit_file_digest() RENAME TO record_github_file_digest;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.record_github_file_digest() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.file_facts_pruned_at IS NOT NULL THEN
    IF TG_OP <> 'UPDATE' OR OLD.file_facts_digest IS NULL
       OR NEW.file_facts IS DISTINCT FROM public.github_without_patches(OLD.file_facts) THEN
      RAISE EXCEPTION 'Pruning cannot change compact GitHub facts';
    END IF;
    NEW.file_facts_digest := OLD.file_facts_digest;
    NEW.file_facts_stored_at := OLD.file_facts_stored_at;
  ELSE
    NEW.file_facts_digest := encode(sha256(jsonb_send(NEW.file_facts)), 'hex');
    IF TG_OP = 'INSERT' OR OLD.file_facts IS DISTINCT FROM NEW.file_facts THEN
      NEW.file_facts_stored_at := CASE WHEN NEW.file_facts IS NOT NULL THEN clock_timestamp() END;
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER record_github_pull_request_file_digest BEFORE INSERT OR UPDATE OF file_facts, file_facts_pruned_at
ON public.github_pull_requests FOR EACH ROW EXECUTE FUNCTION public.record_github_file_digest();
--> statement-breakpoint
-- Protect ongoing work, not permanent branch or PR membership. Use the same
-- projection lock as publication and skip rows being changed by ingestion.
CREATE FUNCTION public.prune_github_patches(batch_size integer) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  cutoff timestamptz := now() - interval '30 days';
  busy text[];
  commits integer;
  prs integer;
BEGIN
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 256 THEN
    RAISE EXCEPTION 'Invalid patch cleanup batch size';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('github-work-unit-projection-v1'));
  IF NOT EXISTS (SELECT 1 FROM public.github_public_feed_head WHERE history_initialized_at IS NOT NULL) THEN
    RAISE EXCEPTION 'Initialize saved history before retention';
  END IF;
  busy := ARRAY(
    SELECT id FROM public.github_repositories WHERE projection_request_token IS NOT NULL
    UNION SELECT repository_id FROM public.github_work_unit_summary_attempts
      WHERE state IN ('pending', 'processing', 'retryable')
    UNION SELECT repository_id FROM public.github_work_units WHERE patch_retry_at IS NOT NULL
  );
  WITH candidates AS (
    SELECT repository_id, sha FROM public.github_commits
    WHERE file_facts_pruned_at IS NULL AND file_facts_digest IS NOT NULL
      AND coalesce(file_facts_stored_at, first_observed_at) < cutoff
      AND enrichment_state = 'complete' AND pr_discovery_state = 'complete'
      AND repository_id <> ALL(busy)
      AND file_facts @? '$[*].patch ? (@.type() == "string")'
    ORDER BY first_observed_at, repository_id, sha LIMIT batch_size FOR UPDATE SKIP LOCKED
  )
  UPDATE public.github_commits c
  SET file_facts_pruned_at = clock_timestamp(), file_facts = public.github_without_patches(c.file_facts)
  FROM candidates b WHERE c.repository_id = b.repository_id AND c.sha = b.sha;
  GET DIAGNOSTICS commits = ROW_COUNT;

  WITH candidates AS (
    SELECT node_id FROM public.github_pull_requests
    WHERE file_facts_pruned_at IS NULL AND file_facts_digest IS NOT NULL
      AND coalesce(file_facts_stored_at, snapshot_observed_at, first_observed_at) < cutoff
      AND repository_id <> ALL(busy)
      AND file_facts @? '$[*].patch ? (@.type() == "string")'
    ORDER BY first_observed_at, node_id LIMIT batch_size FOR UPDATE SKIP LOCKED
  )
  UPDATE public.github_pull_requests p
  SET file_facts_pruned_at = clock_timestamp(), file_facts = public.github_without_patches(p.file_facts)
  FROM candidates b WHERE p.node_id = b.node_id;
  GET DIAGNOSTICS prs = ROW_COUNT;
  RETURN jsonb_build_object('commitPatches', commits, 'pullRequestPatches', prs);
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION public.cleanup_activity_history() RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE patches jsonb; logs integer := 0;
BEGIN
  patches := public.prune_github_patches(256);
  IF to_regclass('cron.job_run_details') IS NOT NULL THEN
    EXECUTE 'DELETE FROM cron.job_run_details WHERE end_time < now() - interval ''7 days''';
    GET DIAGNOSTICS logs = ROW_COUNT;
  END IF;
  RETURN patches || jsonb_build_object('cronLogs', logs);
END;
$$;
--> statement-breakpoint
DROP FUNCTION public.github_commit_evidence_needed(text, text);
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.github_without_patches(jsonb), public.record_github_file_digest(),
  public.prune_github_patches(integer), public.cleanup_activity_history() FROM PUBLIC;
--> statement-breakpoint
DO $$
DECLARE api_role name;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.github_without_patches(jsonb), public.record_github_file_digest(), public.prune_github_patches(integer), public.cleanup_activity_history() FROM %I', api_role);
  END LOOP;
END;
$$;
