import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261208064713 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_helpdesk_conversation" add column if not exists "tags" jsonb null, add column if not exists "ai_state" text null, add column if not exists "ai_reason" text null, add column if not exists "escalation" jsonb null, add column if not exists "escalated_at" timestamptz null, add column if not exists "last_business_reply_at" timestamptz null, add column if not exists "last_customer_message_at" timestamptz null, add column if not exists "triage" jsonb null, add column if not exists "suggestion" jsonb null, add column if not exists "customer_notified_at" timestamptz null, add column if not exists "ai_auto_replies" integer not null default 0;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_helpdesk_conversation" drop column if exists "tags", drop column if exists "ai_state", drop column if exists "ai_reason", drop column if exists "escalation", drop column if exists "escalated_at", drop column if exists "last_business_reply_at", drop column if exists "last_customer_message_at", drop column if exists "triage", drop column if exists "suggestion", drop column if exists "customer_notified_at", drop column if exists "ai_auto_replies";`);
  }

}
