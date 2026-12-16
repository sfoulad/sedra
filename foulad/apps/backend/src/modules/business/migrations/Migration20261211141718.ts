import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261211141718 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_business_contact_verification" drop constraint if exists "foulad_business_contact_verification_tenant_id_channel_unique";`);
    this.addSql(`create table if not exists "foulad_business_contact_verification" ("id" text not null, "tenant_id" text not null, "channel" text check ("channel" in ('phone', 'email')) not null, "verified_value" text null, "verified_at" timestamptz null, "verified_by" text null, "pending_target" text null, "pending_ref" text null, "pending_expires_at" timestamptz null, "pending_attempts" integer not null default 0, "pending_started_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_business_contact_verification_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_business_contact_verification_tenant_id" ON "foulad_business_contact_verification" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_business_contact_verification_deleted_at" ON "foulad_business_contact_verification" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_business_contact_verification_tenant_id_channel_unique" ON "foulad_business_contact_verification" ("tenant_id", "channel") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_business_contact_verification" cascade;`);
  }

}
