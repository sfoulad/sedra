import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261207120913 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "foulad_act_as_grant" ("id" text not null, "user_id" text not null, "tenant_id" text not null, "reason" text not null, "role" text not null default 'manager', "expires_at" timestamptz not null, "ended_at" timestamptz null, "ended_by" text null, "end_reason" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_act_as_grant_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_act_as_grant_user_id" ON "foulad_act_as_grant" ("user_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_act_as_grant_tenant_id" ON "foulad_act_as_grant" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_act_as_grant_deleted_at" ON "foulad_act_as_grant" ("deleted_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_act_as_grant" cascade;`);
  }

}
