import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261222080000 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_type_check";`);

    this.addSql(`alter table if exists "foulad_erp_opening_balance" add column if not exists "supplier_id" text null, add column if not exists "supplier_name" text null, add column if not exists "due_date" text null;`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_type_check" check("type" in ('order.invoiced', 'payment.captured', 'order.returned', 'order.cancelled', 'payment.refunded', 'deposit.received', 'payout.settled', 'chargeback.opened', 'customer.upserted', 'product.upserted', 'profile.updated', 'purchase.invoiced', 'purchase.paid', 'bank.cleared', 'department.upserted', 'bank_account.upserted', 'bank.statement_imported', 'vat.period_closed', 'opening.receivable', 'cost_center.upserted', 'asset.acquired', 'budget.set', 'expense.recorded', 'expense.reversed', 'quotation.upserted', 'quotation.sent', 'quotation.lost', 'quotation.converted', 'inventory.movement', 'order.fulfilled', 'supplier.upserted', 'purchase.returned', 'purchase.refunded', 'tax.registration_upserted', 'payment.reversed', 'inventory.adjusted', 'inventory.counted', 'inventory.transferred', 'inventory.written_off', 'inventory.reversed', 'supplier.advance_paid', 'supplier.advance_allocated', 'vat.payment_recorded', 'opening.payable', 'opening.balance'));`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_type_check";`);

    this.addSql(`alter table if exists "foulad_erp_opening_balance" drop column if exists "supplier_id", drop column if exists "supplier_name", drop column if exists "due_date";`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_type_check" check("type" in ('order.invoiced', 'payment.captured', 'order.returned', 'order.cancelled', 'payment.refunded', 'deposit.received', 'payout.settled', 'chargeback.opened', 'customer.upserted', 'product.upserted', 'profile.updated', 'purchase.invoiced', 'purchase.paid', 'bank.cleared', 'department.upserted', 'bank_account.upserted', 'bank.statement_imported', 'vat.period_closed', 'opening.receivable', 'cost_center.upserted', 'asset.acquired', 'budget.set', 'expense.recorded', 'expense.reversed', 'quotation.upserted', 'quotation.sent', 'quotation.lost', 'quotation.converted', 'inventory.movement', 'order.fulfilled', 'supplier.upserted', 'purchase.returned', 'purchase.refunded', 'tax.registration_upserted', 'payment.reversed', 'inventory.adjusted', 'inventory.counted', 'inventory.transferred', 'inventory.written_off', 'inventory.reversed', 'supplier.advance_paid', 'supplier.advance_allocated'));`);
  }

}
