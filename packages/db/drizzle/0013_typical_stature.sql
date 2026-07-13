CREATE TABLE "telegram_conversation_topics" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"topic_id" integer NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "telegram_conversation_topics" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "telegram_groups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"chat_id" text NOT NULL,
	"title" text,
	"is_forum" boolean DEFAULT false NOT NULL,
	"bot_is_admin" boolean DEFAULT false NOT NULL,
	"can_manage_topics" boolean DEFAULT false NOT NULL,
	"in_pool" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"topic_count" integer DEFAULT 0 NOT NULL,
	"topic_capacity" integer DEFAULT 5000 NOT NULL,
	"orders_topic_id" integer,
	"detected_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "telegram_groups" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "telegram_conversation_topics" ADD CONSTRAINT "telegram_conversation_topics_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_conversation_topics" ADD CONSTRAINT "telegram_conversation_topics_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_conversation_topics" ADD CONSTRAINT "telegram_conversation_topics_group_id_telegram_groups_id_fk" FOREIGN KEY ("group_id") REFERENCES "public"."telegram_groups"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_groups" ADD CONSTRAINT "telegram_groups_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_conv_topics_tenant_conv_idx" ON "telegram_conversation_topics" USING btree ("tenant_id","conversation_id");--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_conv_topics_group_topic_idx" ON "telegram_conversation_topics" USING btree ("tenant_id","group_id","topic_id");--> statement-breakpoint
CREATE UNIQUE INDEX "telegram_groups_tenant_chat_idx" ON "telegram_groups" USING btree ("tenant_id","chat_id");--> statement-breakpoint
CREATE INDEX "telegram_groups_tenant_pool_idx" ON "telegram_groups" USING btree ("tenant_id","in_pool","position");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "telegram_conversation_topics" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "telegram_groups" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
ALTER TABLE "telegram_conversation_topics" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "telegram_groups" FORCE ROW LEVEL SECURITY;