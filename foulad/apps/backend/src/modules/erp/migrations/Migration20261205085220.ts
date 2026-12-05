import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205085220 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_inbound" drop constraint if exists "foulad_erp_inbound_tenant_event_unique";`);
    this.addSql(`create table if not exists "foulad_erp_inbound" ("id" text not null, "event_id" text not null, "tenant_id" text not null, "erp_business_id" text not null, "type" text check ("type" in ('invoice.issued', 'credit_note.issued', 'depreciation.posted')) not null, "entity_type" text not null, "entity_id" text not null, "entity_version" integer not null, "correlation_id" text null, "causation_id" text null, "erp_actor_id" text null, "erp_timestamp" timestamptz not null, "data" jsonb not null, "status" text check ("status" in ('applied', 'ignored_stale')) not null default 'applied', "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_erp_inbound_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_inbound_tenant_id" ON "foulad_erp_inbound" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_inbound_deleted_at" ON "foulad_erp_inbound" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_inbound_tenant_event_unique" ON "foulad_erp_inbound" ("tenant_id", "event_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_inbound_entity" ON "foulad_erp_inbound" ("tenant_id", "entity_type", "entity_id") WHERE deleted_at IS NULL;`);

    this.addSql(`alter table if exists "foulad_erp_business" add column if not exists "feed_cursor" text null, add column if not exists "feed_pulled_at" timestamptz null, add column if not exists "feed_error_reason" text null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_erp_inbound" cascade;`);

    this.addSql(`alter table if exists "foulad_erp_business" drop column if exists "feed_cursor", drop column if exists "feed_pulled_at", drop column if exists "feed_error_reason";`);
  }

}
