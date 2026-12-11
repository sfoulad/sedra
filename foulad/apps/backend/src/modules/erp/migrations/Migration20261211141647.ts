import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261211141647 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "foulad_erp_opening_balance" ("id" text not null, "tenant_id" text not null, "line_id" text not null, "kind" text check ("kind" in ('receivable', 'payable', 'bank', 'cash', 'inventory', 'fixed_asset', 'customer_advance', 'supplier_advance', 'opening_equity')) not null, "side" text check ("side" in ('debit', 'credit')) not null, "reference" text not null, "as_of" text not null, "amount" text not null, "order_id" text null, "status" text check ("status" in ('captured', 'held', 'sent')) not null default 'captured', "held_reason" text null, "event_id" text null, "created_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_erp_opening_balance_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_opening_balance_deleted_at" ON "foulad_erp_opening_balance" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_opening_balance_line" ON "foulad_erp_opening_balance" ("tenant_id", "line_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_erp_opening_balance_tenant" ON "foulad_erp_opening_balance" ("tenant_id", "kind") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_erp_opening_balance" cascade;`);
  }

}
