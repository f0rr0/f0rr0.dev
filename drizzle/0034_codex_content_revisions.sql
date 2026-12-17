-- Keep timestamps in the ledger for merge ordering. The public charts use
-- the reporting dates and values, so a successful poll alone changes neither
-- the closed-history cache nor the published view.
CREATE FUNCTION public.codex_day_content(payload jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE SET search_path = pg_catalog AS $$
  SELECT payload
    #- '{analytics,activity,fetchedAt}'
    #- '{analytics,delegation,fetchedAt}'
    #- '{analytics,plugins,fetchedAt}'
    #- '{analytics,skills,fetchedAt}'
    #- '{analytics,plugins,response,data_freshness_ts}'
    #- '{analytics,skills,response,data_freshness_ts}'
$$;
--> statement-breakpoint
DROP TRIGGER advance_codex_usage_revision ON public.codex_usage_days;
--> statement-breakpoint
CREATE TRIGGER advance_codex_usage_revision
AFTER INSERT OR DELETE ON public.codex_usage_days
FOR EACH ROW EXECUTE FUNCTION public.advance_codex_public_revision();
--> statement-breakpoint
CREATE TRIGGER advance_codex_usage_content_revision
AFTER UPDATE ON public.codex_usage_days
FOR EACH ROW WHEN (
  (OLD.account_id, OLD.day) IS DISTINCT FROM (NEW.account_id, NEW.day)
  OR public.codex_day_content(OLD.payload) IS DISTINCT FROM public.codex_day_content(NEW.payload)
) EXECUTE FUNCTION public.advance_codex_public_revision();
