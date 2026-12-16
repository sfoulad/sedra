import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261201155458 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_business_profile" drop constraint if exists "foulad_business_profile_tenant_id_unique";`);
    this.addSql(`create table if not exists "foulad_business_profile" ("id" text not null, "tenant_id" text not null, "trading_name_en" text null, "trading_name_ar" text null, "legal_name_en" text null, "legal_name_ar" text null, "legal_entity_type" text null, "cr_number" text null, "cr_branch" text null, "registered_address_en" text null, "registered_address_ar" text null, "contact_phone" text null, "contact_whatsapp" text null, "contact_email" text null, "contact_address_en" text null, "contact_address_ar" text null, "opening_hours_en" text null, "opening_hours_ar" text null, "logo_asset_id" text null, "logo_url" text null, "favicon_asset_id" text null, "favicon_url" text null, "social" jsonb null, "provenance" jsonb null, "verified_identity" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_business_profile_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_business_profile_tenant_id" ON "foulad_business_profile" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_business_profile_deleted_at" ON "foulad_business_profile" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_business_profile_tenant_id_unique" ON "foulad_business_profile" ("tenant_id") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_business_profile" cascade;`);
  }

}
