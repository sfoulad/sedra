import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261130102424 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_booking_hold_expires_at" ON "foulad_booking" ("hold_expires_at") WHERE status = 'hold' AND deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "IDX_foulad_booking_hold_expires_at";`);
  }

}
