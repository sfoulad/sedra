import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261222164958 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_push_device" add column if not exists "session_id" text null;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_push_device_session_id" ON "foulad_push_device" ("session_id") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "IDX_foulad_push_device_session_id";`);
    this.addSql(`alter table if exists "foulad_push_device" drop column if exists "session_id";`);
  }

}
