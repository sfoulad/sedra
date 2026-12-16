import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205161315 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_plan" add column if not exists "offer" jsonb null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_plan" drop column if exists "offer";`);
  }

}
