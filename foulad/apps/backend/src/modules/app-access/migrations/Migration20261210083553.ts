import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261210083553 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_username" drop constraint if exists "foulad_username_key_unique";`);
    this.addSql(`create table if not exists "foulad_username" ("id" text not null, "key" text not null, "username" text not null, "owner_type" text check ("owner_type" in ('person', 'customer')) not null, "owner_id" text null, "previous_owner_id" text null, "discoverable" boolean not null default true, "claimed_at" timestamptz not null, "held_until" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_username_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_username_deleted_at" ON "foulad_username" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_username_key_unique" ON "foulad_username" ("key") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_username_owner_type_owner_id" ON "foulad_username" ("owner_type", "owner_id") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_username" cascade;`);
  }

}
