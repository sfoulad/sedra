import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205223429 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_status_check";`);

    this.addSql(`alter table if exists "foulad_erp_business" add column if not exists "books_start_at" timestamptz null, add column if not exists "provision_started_at" timestamptz null, add column if not exists "setup_notice_state" text null, add column if not exists "setup_notice_ref" text null;`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_status_check" check("status" in ('pending', 'sent', 'applied', 'failed_permanent', 'skipped'));`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_erp_outbox" drop constraint if exists "foulad_erp_outbox_status_check";`);

    this.addSql(`alter table if exists "foulad_erp_business" drop column if exists "books_start_at", drop column if exists "provision_started_at", drop column if exists "setup_notice_state", drop column if exists "setup_notice_ref";`);

    this.addSql(`alter table if exists "foulad_erp_outbox" add constraint "foulad_erp_outbox_status_check" check("status" in ('pending', 'sent', 'applied', 'failed_permanent'));`);
  }

}
