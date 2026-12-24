import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261223122049 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_supersedes_unique";`);
    this.addSql(`alter table if exists "foulad_erp_outbox" add column if not exists "supersedes" text null;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_outbox_supersedes_unique" ON "foulad_erp_outbox" ("supersedes") WHERE supersedes IS NOT NULL AND deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "IDX_foulad_erp_outbox_supersedes_unique";`);
    this.addSql(`alter table if exists "foulad_erp_outbox" drop column if exists "supersedes";`);
  }

}
