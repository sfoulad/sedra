import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261211141545 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_inventory_movement" drop constraint if exists "foulad_erp_inventory_movement_movement_id_unique";`);
    this.addSql(`create table if not exists "foulad_erp_inventory_movement" ("id" text not null, "movement_id" text not null, "tenant_id" text not null, "type" text check ("type" in ('sale', 'return', 'adjustment', 'opening')) not null, "reason" text not null, "note" text null, "source_ref" text not null, "variant_id" text null, "sku" text null, "inventory_item_id" text not null, "location_id" text not null, "quantity" integer not null, "stock_before" integer null, "stock_after" integer null, "effective_at" timestamptz not null, "seq" integer not null, "reverses" text null, "actor_type" text check ("actor_type" in ('user', 'ai', 'system')) not null default 'system', "actor_id" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_erp_inventory_movement_pkey" primary key ("id"));`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_inventory_movement_movement_id_unique" ON "foulad_erp_inventory_movement" ("movement_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_inventory_movement_tenant_id" ON "foulad_erp_inventory_movement" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_inventory_movement_deleted_at" ON "foulad_erp_inventory_movement" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_inv_movement_chain" ON "foulad_erp_inventory_movement" ("tenant_id", "inventory_item_id", "location_id", "seq") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_inv_movement_source" ON "foulad_erp_inventory_movement" ("tenant_id", "type", "source_ref", "inventory_item_id", "location_id") WHERE reverses IS NULL AND deleted_at IS NULL;`);

    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_type_check";`);
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_status_check";`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_type_check" check("type" in ('order.invoiced', 'payment.captured', 'order.returned', 'order.cancelled', 'payment.refunded', 'deposit.received', 'payout.settled', 'chargeback.opened', 'customer.upserted', 'product.upserted', 'profile.updated', 'purchase.invoiced', 'purchase.paid', 'bank.cleared', 'department.upserted', 'bank_account.upserted', 'bank.statement_imported', 'vat.period_closed', 'opening.receivable', 'cost_center.upserted', 'asset.acquired', 'budget.set', 'expense.recorded', 'expense.reversed', 'quotation.upserted', 'quotation.sent', 'quotation.lost', 'quotation.converted', 'inventory.movement', 'order.fulfilled'));`);
    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_status_check" check("status" in ('pending', 'sent', 'applied', 'failed_permanent', 'skipped', 'held'));`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_erp_inventory_movement" cascade;`);

    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_type_check";`);
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_status_check";`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_type_check" check("type" in ('order.invoiced', 'payment.captured', 'order.returned', 'order.cancelled', 'payment.refunded', 'deposit.received', 'payout.settled', 'chargeback.opened', 'customer.upserted', 'product.upserted', 'profile.updated', 'purchase.invoiced', 'purchase.paid', 'bank.cleared', 'department.upserted', 'bank_account.upserted', 'bank.statement_imported', 'vat.period_closed', 'opening.receivable', 'cost_center.upserted', 'asset.acquired', 'budget.set', 'expense.recorded', 'expense.reversed', 'quotation.upserted', 'quotation.sent', 'quotation.lost', 'quotation.converted'));`);
    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_status_check" check("status" in ('pending', 'sent', 'applied', 'failed_permanent', 'skipped'));`);
  }

}
