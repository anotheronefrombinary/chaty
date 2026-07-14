CREATE TABLE "telegram_help_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"conversation_id" uuid NOT NULL,
	"question" text NOT NULL,
	"group_chat_id" text NOT NULL,
	"topic_id" integer NOT NULL,
	"question_message_id" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"answer" text,
	"holding_sent_at" timestamp with time zone,
	"answered_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "telegram_help_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "telegram_help_requests" ADD CONSTRAINT "telegram_help_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_help_requests" ADD CONSTRAINT "telegram_help_requests_conversation_id_conversations_id_fk" FOREIGN KEY ("conversation_id") REFERENCES "public"."conversations"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tg_help_req_msg_idx" ON "telegram_help_requests" USING btree ("tenant_id","group_chat_id","question_message_id");--> statement-breakpoint
CREATE INDEX "tg_help_req_conv_idx" ON "telegram_help_requests" USING btree ("tenant_id","conversation_id","status");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "telegram_help_requests" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);--> statement-breakpoint
ALTER TABLE "telegram_help_requests" FORCE ROW LEVEL SECURITY;
