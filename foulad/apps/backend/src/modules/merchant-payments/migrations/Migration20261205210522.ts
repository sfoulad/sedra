import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205210522 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_expense" add column if not exists "vat_amount" numeric null, add column if not exists "supplier_vat_number" text null, add column if not exists "document_number" text null, add column if not exists "source" text not null default 'manual', add column if not exists "source_id" text null, add column if not exists "raw_vat_amount" jsonb null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_expense" drop column if exists "vat_amount", drop column if exists "supplier_vat_number", drop column if exists "document_number", drop column if exists "source", drop column if exists "source_id", drop column if exists "raw_vat_amount";`);
  }

}
