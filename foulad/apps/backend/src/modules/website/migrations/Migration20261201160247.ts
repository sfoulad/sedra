import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261201160247 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_website" add column if not exists "unpublished_at" timestamptz null, add column if not exists "unpublished_by" text null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_website" drop column if exists "unpublished_at", drop column if exists "unpublished_by";`);
  }

}
