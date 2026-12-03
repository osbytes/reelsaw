ALTER TABLE "projects" ADD COLUMN "retention_keep" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "projects" ADD COLUMN "retention_notice_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "projects_idle_retention_idx" ON "projects" USING btree ("updated_at") WHERE "projects"."deleted_at" is null and not "projects"."retention_keep";