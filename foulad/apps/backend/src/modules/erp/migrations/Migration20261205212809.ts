import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205212809 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_document" drop constraint if exists "foulad_erp_document_unique";`);
    this.addSql(`create table if not exists "foulad_erp_document" ("id" text not null, "tenant_id" text not null, "event_id" text not null, "kind" text check ("kind" in ('invoice', 'credit_note')) not null, "language" text check ("language" in ('en', 'ar')) not null, "document" text not null, "storage_key" text not null, "sha256" text not null, "size" integer not null, "content_type" text not null default 'application/pdf', "issued_at" timestamptz null, "stored_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_erp_document_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_document_deleted_at" ON "foulad_erp_document" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_document_unique" ON "foulad_erp_document" ("tenant_id", "event_id", "kind", "language") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_erp_document" cascade;`);
  }

}
