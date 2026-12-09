import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261207124150 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "foulad_helpdesk_attachment" ("id" text not null, "tenant_id" text null, "uploader_party" text check ("uploader_party" in ('business', 'sedra', 'customer')) not null, "uploaded_by" text not null, "conversation_id" text null, "message_id" text null, "filename" text not null, "content_type" text not null, "size" integer not null, "sha256" text not null, "data_base64" text not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_helpdesk_attachment_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_attachment_tenant_id" ON "foulad_helpdesk_attachment" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_attachment_conversation_id" ON "foulad_helpdesk_attachment" ("conversation_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_attachment_deleted_at" ON "foulad_helpdesk_attachment" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_helpdesk_conversation" ("id" text not null, "kind" text check ("kind" in ('customer_business', 'business_sedra', 'customer_sedra')) not null, "tenant_id" text not null, "customer_id" text null, "subject" text not null, "status" text check ("status" in ('open', 'pending', 'resolved', 'closed')) not null default 'open', "category" text not null, "priority" text check ("priority" in ('low', 'normal', 'high', 'urgent')) not null default 'normal', "escalated" boolean not null default false, "assignee_type" text null, "assignee_id" text null, "sedra_assignee_id" text null, "links" jsonb null, "history" jsonb null, "created_by_type" text not null, "created_by_id" text not null, "last_message_at" timestamptz not null, "last_public_preview" text null, "last_public_at" timestamptz null, "message_count" integer not null default 0, "status_changed_at" timestamptz null, "idempotency_key" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_helpdesk_conversation_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_conversation_tenant_id" ON "foulad_helpdesk_conversation" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_conversation_last_message_at" ON "foulad_helpdesk_conversation" ("last_message_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_conversation_deleted_at" ON "foulad_helpdesk_conversation" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_helpdesk_message" ("id" text not null, "conversation_id" text not null, "tenant_id" text not null, "sender_party" text check ("sender_party" in ('business', 'sedra', 'customer', 'system')) not null, "sender_type" text check ("sender_type" in ('person', 'specialist', 'customer', 'sedra', 'system')) not null, "sender_id" text null, "sender_name" text null, "origin" text check ("origin" in ('human', 'ai', 'system')) not null default 'human', "visibility" text check ("visibility" in ('public', 'internal', 'sedra_internal', 'draft')) not null default 'public', "text" text not null, "attachment_ids" jsonb null, "edited_at" timestamptz null, "original_text" text null, "deleted" boolean not null default false, "idempotency_key" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_helpdesk_message_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_message_conversation_id" ON "foulad_helpdesk_message" ("conversation_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_message_tenant_id" ON "foulad_helpdesk_message" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_message_deleted_at" ON "foulad_helpdesk_message" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_helpdesk_read_state" ("id" text not null, "conversation_id" text not null, "user_id" text not null, "read_at" timestamptz not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_helpdesk_read_state_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_read_state_conversation_id" ON "foulad_helpdesk_read_state" ("conversation_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_read_state_user_id" ON "foulad_helpdesk_read_state" ("user_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_helpdesk_read_state_deleted_at" ON "foulad_helpdesk_read_state" ("deleted_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_helpdesk_attachment" cascade;`);

    this.addSql(`drop table if exists "foulad_helpdesk_conversation" cascade;`);

    this.addSql(`drop table if exists "foulad_helpdesk_message" cascade;`);

    this.addSql(`drop table if exists "foulad_helpdesk_read_state" cascade;`);
  }

}
