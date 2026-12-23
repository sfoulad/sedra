import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261222192129 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_act_as_grant" add column if not exists "session_id" text null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_act_as_grant" drop column if exists "session_id";`);
  }

}
