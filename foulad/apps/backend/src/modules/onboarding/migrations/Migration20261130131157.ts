import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261130131157 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_sms_counter" drop constraint if exists "foulad_sms_counter_key_unique";`);
    this.addSql(`create table if not exists "foulad_sms_counter" ("id" text not null, "key" text not null, "count" integer not null default 0, "window_end" timestamptz not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_sms_counter_pkey" primary key ("id"));`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_sms_counter_key_unique" ON "foulad_sms_counter" ("key") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_sms_counter_window_end" ON "foulad_sms_counter" ("window_end") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_sms_counter_deleted_at" ON "foulad_sms_counter" ("deleted_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_sms_counter" cascade;`);
  }

}
