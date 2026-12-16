import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205221549 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_expense" add column if not exists "vat_recoverable" boolean not null default true;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_expense" drop column if exists "vat_recoverable";`);
  }

}
