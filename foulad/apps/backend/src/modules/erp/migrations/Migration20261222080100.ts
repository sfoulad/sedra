import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261222080100 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_opening_balance" add column if not exists "supplier_id" text null, add column if not exists "supplier_name" text null, add column if not exists "due_date" text null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_opening_balance" drop column if exists "supplier_id", drop column if exists "supplier_name", drop column if exists "due_date";`);
  }

}
