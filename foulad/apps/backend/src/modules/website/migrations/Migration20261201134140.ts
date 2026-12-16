import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261201134140 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_website_schedule" drop constraint if exists "foulad_website_schedule_tenant_id_unique";`);
    this.addSql(`alter table if exists "foulad_theme_favourite" drop constraint if exists "foulad_theme_favourite_tenant_id_user_id_theme_id_unique";`);
    this.addSql(`create table if not exists "foulad_theme_favourite" ("id" text not null, "tenant_id" text not null, "user_id" text not null, "theme_id" text not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_theme_favourite_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_theme_favourite_tenant_id" ON "foulad_theme_favourite" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_theme_favourite_deleted_at" ON "foulad_theme_favourite" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_theme_favourite_tenant_id_user_id_theme_id_unique" ON "foulad_theme_favourite" ("tenant_id", "user_id", "theme_id") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_website_schedule" ("id" text not null, "tenant_id" text not null, "run_at" timestamptz not null, "state" text not null default 'scheduled', "draft_revision" text not null, "theme_id" text not null, "theme_version" integer not null, "config" jsonb not null, "note" text null, "scheduled_by" text not null, "idempotency_key" text null, "cancelled_by" text null, "published_version" integer null, "outcome" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_website_schedule_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_website_schedule_tenant_id" ON "foulad_website_schedule" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_website_schedule_run_at" ON "foulad_website_schedule" ("run_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_website_schedule_deleted_at" ON "foulad_website_schedule" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_website_schedule_tenant_id_unique" ON "foulad_website_schedule" ("tenant_id") WHERE state = 'scheduled' AND deleted_at IS NULL;`);

    this.addSql(`alter table if exists "foulad_website" add column if not exists "preview_params" jsonb null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_theme_favourite" cascade;`);

    this.addSql(`drop table if exists "foulad_website_schedule" cascade;`);

    this.addSql(`alter table if exists "foulad_website" drop column if exists "preview_params";`);
  }

}
