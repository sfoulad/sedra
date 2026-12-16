import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261201150359 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_campaign_opportunity" drop constraint if exists "foulad_campaign_opportunity_tenant_id_occurrence_id_unique";`);
    this.addSql(`create table if not exists "foulad_campaign_opportunity" ("id" text not null, "tenant_id" text not null, "occurrence_id" text not null, "event_key" text not null, "country" text not null, "specialist" text not null default 'marketing', "status" text check ("status" in ('open', 'dismissed', 'converted', 'expired')) not null default 'open', "priority" text check ("priority" in ('high', 'medium', 'low')) not null default 'medium', "starts_at" timestamptz not null, "ends_at" timestamptz not null, "timezone" text not null, "evidence" jsonb not null, "proposal" jsonb not null, "campaign_id" text null, "decided_by" text null, "decided_at" timestamptz null, "dismiss_reason" text null, "notified_open_at" timestamptz null, "notified_d1_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_campaign_opportunity_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_opportunity_tenant_id" ON "foulad_campaign_opportunity" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_opportunity_deleted_at" ON "foulad_campaign_opportunity" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_campaign_opportunity_tenant_id_occurrence_id_unique" ON "foulad_campaign_opportunity" ("tenant_id", "occurrence_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_campaign_opportunity_status_starts_at" ON "foulad_campaign_opportunity" ("status", "starts_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_campaign_opportunity" cascade;`);
  }

}
