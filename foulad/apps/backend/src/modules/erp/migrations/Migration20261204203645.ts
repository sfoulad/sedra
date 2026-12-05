import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261204203645 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_event_id_unique";`);
    this.addSql(`alter table if exists "foulad_erp_business" drop constraint if exists "foulad_erp_business_erp_business_id_unique";`);
    this.addSql(`alter table if exists "foulad_erp_business" drop constraint if exists "foulad_erp_business_tenant_id_unique";`);
    this.addSql(`create table if not exists "foulad_erp_business" ("id" text not null, "tenant_id" text not null, "erp_business_id" text not null, "state" text check ("state" in ('requested', 'provisioning', 'ready', 'suspended', 'failed')) not null default 'requested', "requested_at" timestamptz not null, "state_changed_at" timestamptz not null, "erp_company" text null, "last_error_reason" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_erp_business_pkey" primary key ("id"));`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_business_tenant_id_unique" ON "foulad_erp_business" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_business_erp_business_id_unique" ON "foulad_erp_business" ("erp_business_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_business_deleted_at" ON "foulad_erp_business" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_erp_outbox" ("id" text not null, "event_id" text not null, "tenant_id" text not null, "erp_business_id" text not null, "type" text check ("type" in ('order.invoiced', 'payment.captured')) not null, "source_id" text not null, "payload" jsonb not null, "actor_type" text check ("actor_type" in ('user', 'ai', 'system')) not null default 'system', "actor_id" text null, "correlation_id" text null, "status" text check ("status" in ('pending', 'sent', 'applied', 'failed_permanent')) not null default 'pending', "attempts" integer not null default 0, "next_attempt_at" timestamptz not null, "last_error_reason" text null, "last_http_status" integer null, "erp_document" text null, "applied_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_erp_outbox_pkey" primary key ("id"));`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_outbox_event_id_unique" ON "foulad_erp_outbox" ("event_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_outbox_tenant_id" ON "foulad_erp_outbox" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_outbox_deleted_at" ON "foulad_erp_outbox" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_outbox_due" ON "foulad_erp_outbox" ("status", "next_attempt_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_erp_business" cascade;`);

    this.addSql(`drop table if exists "foulad_erp_outbox" cascade;`);
  }

}
