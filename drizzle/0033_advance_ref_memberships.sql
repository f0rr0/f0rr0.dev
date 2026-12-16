ALTER TABLE "github_ref_memberships" DROP CONSTRAINT "gh_ref_memberships_generation_fk";
--> statement-breakpoint
ALTER TABLE "github_ref_memberships" ADD CONSTRAINT "gh_ref_memberships_generation_fk" FOREIGN KEY ("repository_id","ref_name","generation") REFERENCES "public"."github_ref_generations"("repository_id","ref_name","generation") ON DELETE cascade ON UPDATE cascade;