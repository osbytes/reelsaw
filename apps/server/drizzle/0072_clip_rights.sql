CREATE TABLE "creator_rights" (
	"ref" text NOT NULL,
	"provider" text NOT NULL,
	"signals" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"checked_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "creator_rights_ref_provider_pk" PRIMARY KEY("ref","provider")
);
--> statement-breakpoint
CREATE TABLE "rights_campaign_refs" (
	"campaign_id" text NOT NULL,
	"ref" text NOT NULL,
	CONSTRAINT "rights_campaign_refs_campaign_id_ref_pk" PRIMARY KEY("campaign_id","ref")
);
--> statement-breakpoint
CREATE TABLE "rights_campaigns" (
	"id" text PRIMARY KEY NOT NULL,
	"site" text NOT NULL,
	"url" text NOT NULL,
	"title" text NOT NULL,
	"organization" text,
	"status" text NOT NULL,
	"platforms" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"payouts" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"source_modified_at" timestamp with time zone,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"ended_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "rights_dismissals" (
	"user_id" text NOT NULL,
	"ref" text NOT NULL,
	"reason" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "rights_dismissals_user_id_ref_pk" PRIMARY KEY("user_id","ref")
);
--> statement-breakpoint
CREATE TABLE "rights_url_refs" (
	"url" text PRIMARY KEY NOT NULL,
	"refs" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"resolved_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "rights_campaign_refs" ADD CONSTRAINT "rights_campaign_refs_campaign_id_rights_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."rights_campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "rights_dismissals" ADD CONSTRAINT "rights_dismissals_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "creator_rights_expires_idx" ON "creator_rights" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "rights_campaign_refs_ref_idx" ON "rights_campaign_refs" USING btree ("ref");--> statement-breakpoint
CREATE INDEX "rights_campaigns_site_idx" ON "rights_campaigns" USING btree ("site","last_seen_at");--> statement-breakpoint
CREATE INDEX "rights_campaigns_ended_idx" ON "rights_campaigns" USING btree ("ended_at") WHERE "rights_campaigns"."ended_at" is not null;--> statement-breakpoint
CREATE INDEX "rights_url_refs_expires_idx" ON "rights_url_refs" USING btree ("expires_at");