import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261209091742 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_platform_media" drop constraint if exists "foulad_platform_media_sha256_unique";`);
    this.addSql(`create table if not exists "foulad_platform_media" ("id" text not null, "sha256" text not null, "url" text not null, "content_type" text not null, "width" integer null, "height" integer null, "bytes" integer not null, "total_bytes" integer not null, "variants" jsonb null, "title" jsonb null, "alt" jsonb null, "tags" jsonb null, "collection" text null, "licence_id" text not null, "licence_url" text not null, "author" text not null, "source_url" text not null, "attribution_required" boolean not null default false, "attribution_text" text null, "verified_at" text not null, "verified_by" text not null, "status" text check ("status" in ('active', 'withdrawn')) not null default 'active', "withdrawn_reason" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_platform_media_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_platform_media_deleted_at" ON "foulad_platform_media" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_platform_media_sha256_unique" ON "foulad_platform_media" ("sha256") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_platform_media_status_collection" ON "foulad_platform_media" ("status", "collection") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_platform_media" cascade;`);
  }

}
