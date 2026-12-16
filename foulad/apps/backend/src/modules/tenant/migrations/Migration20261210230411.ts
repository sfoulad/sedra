import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261210230411 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_customer_relationship" add column if not exists "customer_kind" text check ("customer_kind" in ('retail', 'business', 'both')) not null default 'retail', add column if not exists "kind_source" text not null default 'default', add column if not exists "company_name" text null, add column if not exists "cr_number" text null, add column if not exists "vat_number" text null, add column if not exists "billing_address" jsonb null, add column if not exists "payment_terms" text null, add column if not exists "kind_updated_at" timestamptz null;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_customer_relationship_tenant_id_customer_kind" ON "foulad_customer_relationship" ("tenant_id", "customer_kind") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop index if exists "IDX_foulad_customer_relationship_tenant_id_customer_kind";`);
    this.addSql(`alter table if exists "foulad_customer_relationship" drop column if exists "customer_kind", drop column if exists "kind_source", drop column if exists "company_name", drop column if exists "cr_number", drop column if exists "vat_number", drop column if exists "billing_address", drop column if exists "payment_terms", drop column if exists "kind_updated_at";`);
  }

}
