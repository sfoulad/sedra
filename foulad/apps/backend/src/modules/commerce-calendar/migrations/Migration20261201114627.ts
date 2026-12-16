import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261201114627 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_calendar_preference" drop constraint if exists "foulad_calendar_preference_tenant_id_unique";`);
    this.addSql(`alter table if exists "foulad_calendar_occurrence" drop constraint if exists "foulad_calendar_occurrence_tenant_id_event_key_country_year_unique";`);
    this.addSql(`alter table if exists "foulad_calendar_occurrence" drop constraint if exists "foulad_calendar_occurrence_event_key_country_year_unique";`);
    this.addSql(`alter table if exists "foulad_calendar_event" drop constraint if exists "foulad_calendar_event_tenant_id_key_unique";`);
    this.addSql(`alter table if exists "foulad_calendar_event" drop constraint if exists "foulad_calendar_event_key_unique";`);
    this.addSql(`create table if not exists "foulad_calendar_event" ("id" text not null, "tenant_id" text null, "key" text not null, "source" text check ("source" in ('dataset', 'merchant')) not null default 'dataset', "dataset_version" integer not null default 0, "kind" text not null, "name" jsonb not null, "countries" jsonb not null, "industries" jsonb not null, "recurrence" jsonb not null, "tier" integer not null default 3, "lead_days" integer not null default 21, "suggested_packs" jsonb not null, "tentative" boolean not null default false, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_calendar_event_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_calendar_event_deleted_at" ON "foulad_calendar_event" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_calendar_event_key_unique" ON "foulad_calendar_event" ("key") WHERE tenant_id IS NULL AND deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_calendar_event_tenant_id_key_unique" ON "foulad_calendar_event" ("tenant_id", "key") WHERE tenant_id IS NOT NULL AND deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_calendar_occurrence" ("id" text not null, "tenant_id" text null, "event_key" text not null, "country" text not null, "year" integer not null, "starts_on" text not null, "ends_on" text not null, "timezone" text not null, "status" text check ("status" in ('confirmed', 'tentative', 'cancelled')) not null default 'tentative', "confidence" text check ("confidence" in ('fixed', 'rule', 'computed', 'approximate', 'merchant')) not null default 'fixed', "confirmed_by" text null, "confirmed_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_calendar_occurrence_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_calendar_occurrence_deleted_at" ON "foulad_calendar_occurrence" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_calendar_occurrence_event_key_country_year_unique" ON "foulad_calendar_occurrence" ("event_key", "country", "year") WHERE tenant_id IS NULL AND deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_calendar_occurrence_tenant_id_event_key_country_year_unique" ON "foulad_calendar_occurrence" ("tenant_id", "event_key", "country", "year") WHERE tenant_id IS NOT NULL AND deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_calendar_occurrence_starts_on" ON "foulad_calendar_occurrence" ("starts_on") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_calendar_preference" ("id" text not null, "tenant_id" text not null, "countries" jsonb not null, "hidden_event_keys" jsonb not null, "lead_days" integer null, "max_discount_pct" integer null, "updated_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_calendar_preference_pkey" primary key ("id"));`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_calendar_preference_tenant_id_unique" ON "foulad_calendar_preference" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_calendar_preference_deleted_at" ON "foulad_calendar_preference" ("deleted_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_calendar_event" cascade;`);

    this.addSql(`drop table if exists "foulad_calendar_occurrence" cascade;`);

    this.addSql(`drop table if exists "foulad_calendar_preference" cascade;`);
  }

}
