import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261204233444 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_type_check";`);

    this.addSql(`alter table if exists "foulad_erp_business" add column if not exists "erp_step" text null, add column if not exists "provision_attempts" integer not null default 0, add column if not exists "provision_next_at" timestamptz null;`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add column if not exists "depends_on" jsonb not null default '[]', add column if not exists "meta" jsonb null;`);
    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_type_check" check("type" in ('order.invoiced', 'payment.captured', 'order.returned', 'order.cancelled', 'payment.refunded', 'deposit.received', 'payout.settled', 'chargeback.opened', 'customer.upserted', 'product.upserted', 'profile.updated'));`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_type_check";`);

    this.addSql(`alter table if exists "foulad_erp_business" drop column if exists "erp_step", drop column if exists "provision_attempts", drop column if exists "provision_next_at";`);

    this.addSql(`alter table if exists "foulad_erp_outbox" drop column if exists "depends_on", drop column if exists "meta";`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_type_check" check("type" in ('order.invoiced', 'payment.captured'));`);
  }

}
