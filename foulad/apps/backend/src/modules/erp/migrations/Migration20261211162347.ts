import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261211162347 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_erp_opening_balance_order" ON "foulad_erp_opening_balance" ("tenant_id", "order_id") WHERE deleted_at IS NULL AND order_id IS NOT NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "IDX_foulad_erp_opening_balance_order";`);
  }

}
