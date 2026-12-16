import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205221651 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_billing_ledger" drop constraint if exists "foulad_billing_ledger_kind_check";`);

    this.addSql(`alter table if exists "foulad_billing_ledger" add constraint "foulad_billing_ledger_kind_check" check("kind" in ('invoice_paid', 'credit', 'refund', 'adjustment', 'overpayment'));`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_billing_ledger" drop constraint if exists "foulad_billing_ledger_kind_check";`);

    this.addSql(`alter table if exists "foulad_billing_ledger" add constraint "foulad_billing_ledger_kind_check" check("kind" in ('invoice_paid', 'credit', 'refund', 'adjustment'));`);
  }

}
