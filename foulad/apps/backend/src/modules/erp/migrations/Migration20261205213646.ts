import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205213646 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_type_check";`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_type_check" check("type" in ('order.invoiced', 'payment.captured', 'order.returned', 'order.cancelled', 'payment.refunded', 'deposit.received', 'payout.settled', 'chargeback.opened', 'customer.upserted', 'product.upserted', 'profile.updated', 'quotation.upserted', 'quotation.sent', 'quotation.lost', 'quotation.converted'));`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_type_check";`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_type_check" check("type" in ('order.invoiced', 'payment.captured', 'order.returned', 'order.cancelled', 'payment.refunded', 'deposit.received', 'payout.settled', 'chargeback.opened', 'customer.upserted', 'product.upserted', 'profile.updated'));`);
  }

}
