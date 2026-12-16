import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261201114628 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "foulad_campaign" ("id" text not null, "tenant_id" text not null, "revision" integer not null default 1, "title" text not null, "pack_id" text null, "pack_version" integer null, "occurrence_id" text null, "overlay" jsonb not null, "starts_at" timestamptz not null, "ends_at" timestamptz not null, "timezone" text not null, "state" text check ("state" in ('draft', 'pending_approval', 'scheduled', 'active', 'expired', 'cancelled', 'failed')) not null default 'draft', "snapshot_hash" text null, "approval_id" text null, "approved_by" text null, "approved_at" timestamptz null, "failure" jsonb null, "activated_at" timestamptz null, "ended_at" timestamptz null, "preview_token_hash" text null, "preview_expires_at" timestamptz null, "created_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_campaign_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_tenant_id" ON "foulad_campaign" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_deleted_at" ON "foulad_campaign" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_state_starts_at" ON "foulad_campaign" ("state", "starts_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_tenant_id_state" ON "foulad_campaign" ("tenant_id", "state") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_campaign_event" ("id" text not null, "tenant_id" text not null, "campaign_id" text not null, "from_state" text null, "to_state" text not null, "revision" integer not null, "actor_type" text not null, "actor_id" text not null, "channel" text not null, "reason" text null, "details" jsonb null, "at" timestamptz not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_campaign_event_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_event_tenant_id" ON "foulad_campaign_event" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_event_campaign_id" ON "foulad_campaign_event" ("campaign_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_event_deleted_at" ON "foulad_campaign_event" ("deleted_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_campaign" cascade;`);

    this.addSql(`drop table if exists "foulad_campaign_event" cascade;`);
  }

}
