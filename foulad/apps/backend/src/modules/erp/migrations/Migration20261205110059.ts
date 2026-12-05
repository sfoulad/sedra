import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205110059 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_inbound" drop constraint if exists "foulad_erp_inbound_type_check";`);

    this.addSql(`alter table if exists "foulad_erp_business" add column if not exists "feed_reconcile_status" text null, add column if not exists "feed_reconciled_at" timestamptz null;`);

    this.addSql(`alter table if exists "foulad_erp_inbound" add column if not exists "reconcile_status" text check ("reconcile_status" in ('matched', 'mismatch', 'erp_missing')) null, add column if not exists "reconciled_at" timestamptz null;`);
    this.addSql(`alter table if exists "foulad_erp_inbound" add constraint "foulad_erp_inbound_type_check" check("type" in ('invoice.issued', 'credit_note.issued', 'depreciation.posted', 'invoice.cancelled', 'credit_note.cancelled', 'depreciation.cancelled'));`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_inbound" drop constraint if exists "foulad_erp_inbound_type_check";`);

    this.addSql(`alter table if exists "foulad_erp_business" drop column if exists "feed_reconcile_status", drop column if exists "feed_reconciled_at";`);

    this.addSql(`alter table if exists "foulad_erp_inbound" drop column if exists "reconcile_status", drop column if exists "reconciled_at";`);

    this.addSql(`alter table if exists "foulad_erp_inbound" add constraint "foulad_erp_inbound_type_check" check("type" in ('invoice.issued', 'credit_note.issued', 'depreciation.posted'));`);
  }

}
