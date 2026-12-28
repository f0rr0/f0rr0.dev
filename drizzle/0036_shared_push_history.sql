CREATE TABLE "github_push_history_blocks" (
	"id" serial PRIMARY KEY NOT NULL,
	"payload" "bytea" NOT NULL,
	CONSTRAINT "github_push_history_blocks_payload_unique" UNIQUE("payload"),
	CONSTRAINT "github_push_history_blocks_size" CHECK (octet_length("github_push_history_blocks"."payload") between 20 and 320 and octet_length("github_push_history_blocks"."payload") % 20 = 0)
);
--> statement-breakpoint
ALTER TABLE "github_push_history_blocks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "github_push_observations" ADD COLUMN "history_blocks" integer[];--> statement-breakpoint
ALTER TABLE "github_push_observations" ADD CONSTRAINT "github_push_observations_history_blocks" CHECK ("github_push_observations"."history_blocks" IS NULL OR ("github_push_observations"."state" = 'complete' AND cardinality("github_push_observations"."known_shas") = 0 AND cardinality("github_push_observations"."history_blocks") > 0 AND array_position("github_push_observations"."history_blocks", NULL) IS NULL));--> statement-breakpoint
-- Each ID references an immutable block of up to 16 full 20-byte Git commit
-- IDs. Keep the sequence on its observation so reading a single push never
-- depends on another push, its current state, or its repository's live refs.
CREATE FUNCTION public.read_github_push_history(block_ids integer[]) RETURNS text[]
LANGUAGE plpgsql STABLE STRICT SET search_path = pg_catalog AS $$
DECLARE
  shas text[];
BEGIN
  SELECT array_agg(encode(substr(b.payload, p.offset_bytes, 20), 'hex')
                   ORDER BY r.ordinal, p.offset_bytes)
    INTO shas
    FROM unnest(block_ids) WITH ORDINALITY AS r(id, ordinal)
    LEFT JOIN public.github_push_history_blocks b ON b.id = r.id
    LEFT JOIN LATERAL generate_series(1, octet_length(b.payload), 20) p(offset_bytes) ON true;

  -- Array elements cannot have foreign keys. Never validate a webhook
  -- against a silently shortened sequence if a block is missing.
  IF shas IS NULL OR array_position(shas, NULL) IS NOT NULL THEN
    RAISE EXCEPTION 'Missing GitHub push history block';
  END IF;
  RETURN shas;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.read_github_push_history(integer[]) FROM PUBLIC;
--> statement-breakpoint
CREATE FUNCTION public.store_github_push_history(shas text[]) RETURNS integer[]
LANGUAGE plpgsql VOLATILE STRICT SET search_path = pg_catalog AS $$
DECLARE
  packed bytea := decode(array_to_string(shas, ''), 'hex');
  blocks bytea[];
  block_ids integer[];
BEGIN
  SELECT array_agg(substr(packed, pos, 320) ORDER BY pos)
    INTO blocks FROM generate_series(1, octet_length(packed), 320) AS g(pos);

  -- Use exact byte equality. Skip existing blocks before allocating serial
  -- IDs, and acquire unique keys in one order across concurrent writers.
  INSERT INTO public.github_push_history_blocks(payload)
    SELECT DISTINCT part FROM unnest(blocks) AS parts(part)
    WHERE NOT EXISTS (
      SELECT 1 FROM public.github_push_history_blocks b WHERE b.payload = part
    )
    ORDER BY part
    ON CONFLICT (payload) DO NOTHING;

  -- A separate statement sees a concurrent insertion after ON CONFLICT waits.
  SELECT array_agg(b.id ORDER BY r.ordinal)
    INTO block_ids
    FROM unnest(blocks) WITH ORDINALITY AS r(part, ordinal)
    LEFT JOIN public.github_push_history_blocks b ON b.payload = r.part;

  IF public.read_github_push_history(block_ids) IS DISTINCT FROM shas THEN
    RAISE EXCEPTION 'GitHub push history did not round-trip';
  END IF;
  RETURN block_ids;
END;
$$;
--> statement-breakpoint
REVOKE ALL ON FUNCTION public.store_github_push_history(text[]) FROM PUBLIC;
--> statement-breakpoint
-- Supabase also grants access directly to API roles by default. Local
-- PostgreSQL installations may have none of these roles.
DO $$
DECLARE
  api_role name;
BEGIN
  FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role') LOOP
    EXECUTE format('REVOKE ALL ON TABLE public.github_push_history_blocks FROM %I', api_role);
    EXECUTE format('REVOKE ALL ON SEQUENCE public.github_push_history_blocks_id_seq FROM %I', api_role);
    EXECUTE format('REVOKE ALL ON FUNCTION public.read_github_push_history(integer[]), public.store_github_push_history(text[]) FROM %I', api_role);
  END LOOP;
END;
$$;
