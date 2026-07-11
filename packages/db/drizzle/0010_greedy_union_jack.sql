CREATE TABLE "faq_drafts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"question" text NOT NULL,
	"question_display" text NOT NULL,
	"examples" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ask_count" integer DEFAULT 0 NOT NULL,
	"last_conversation_id" uuid,
	"last_asked_at" timestamp with time zone,
	"status" text DEFAULT 'pending' NOT NULL,
	"approved_document_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "faq_drafts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "faq_drafts" ADD CONSTRAINT "faq_drafts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_drafts" ADD CONSTRAINT "faq_drafts_last_conversation_id_conversations_id_fk" FOREIGN KEY ("last_conversation_id") REFERENCES "public"."conversations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "faq_drafts" ADD CONSTRAINT "faq_drafts_approved_document_id_documents_id_fk" FOREIGN KEY ("approved_document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "faq_drafts_tenant_question_idx" ON "faq_drafts" USING btree ("tenant_id","question");--> statement-breakpoint
CREATE INDEX "faq_drafts_tenant_status_idx" ON "faq_drafts" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE POLICY "tenant_isolation" ON "faq_drafts" AS PERMISSIVE FOR ALL TO public USING (tenant_id = current_setting('app.tenant_id')::uuid) WITH CHECK (tenant_id = current_setting('app.tenant_id')::uuid);
--> statement-breakpoint
ALTER TABLE "faq_drafts" FORCE ROW LEVEL SECURITY;
