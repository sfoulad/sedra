import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261130153108 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`drop index if exists "IDX_foulad_app_notification_user_id";`);

    this.addSql(`alter table if exists "foulad_app_notification" add column if not exists "specialist" text null, add column if not exists "severity" text check ("severity" in ('info', 'warning', 'critical')) not null default 'info', add column if not exists "requires_action" boolean not null default false, add column if not exists "action_resolved_at" timestamptz null, add column if not exists "action_ref" text null;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_app_notification_user_id_read_at" ON "foulad_app_notification" ("user_id", "read_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_app_notification_action_ref" ON "foulad_app_notification" ("action_ref") WHERE action_ref IS NOT NULL AND deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "IDX_foulad_app_notification_user_id_read_at";`);
    this.addSql(`drop index if exists "IDX_foulad_app_notification_action_ref";`);
    this.addSql(`alter table if exists "foulad_app_notification" drop column if exists "specialist", drop column if exists "severity", drop column if exists "requires_action", drop column if exists "action_resolved_at", drop column if exists "action_ref";`);

    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_app_notification_user_id" ON "foulad_app_notification" ("user_id") WHERE deleted_at IS NULL;`);
  }

}
