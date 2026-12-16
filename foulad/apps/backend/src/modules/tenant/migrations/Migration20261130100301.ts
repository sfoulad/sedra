import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261130100301 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_api_client" add column if not exists "test_identity" boolean not null default false;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_api_client" drop column if exists "test_identity";`);
  }

}
