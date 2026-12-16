import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205204523 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_billing_refund" drop constraint if exists "foulad_billing_refund_provider_provider_refund_id_unique";`);
    this.addSql(`alter table if exists "foulad_billing_refund" drop constraint if exists "foulad_billing_refund_idempotency_key_unique";`);
    this.addSql(`create table if not exists "foulad_billing_refund" ("id" text not null, "tenant_id" text not null, "invoice_id" text not null, "account_id" text not null, "provider" text check ("provider" in ('sandbox', 'apple', 'tap', 'manual')) not null, "mode" text check ("mode" in ('sandbox', 'live')) not null default 'sandbox', "provider_refund_id" text null, "source" text check ("source" in ('admin', 'provider_refund', 'chargeback')) not null default 'admin', "provider_charge_id" text not null, "currency_code" text not null, "amount" text not null, "reason" text not null, "status" text check ("status" in ('pending', 'succeeded', 'failed')) not null default 'pending', "provider_status" text null, "failure_reason" text null, "end_subscription" boolean not null default false, "subscription_ended" boolean not null default false, "fee_refunded" text null, "credit_note_id" text null, "idempotency_key" text not null, "request_hash" text not null, "requested_by" text not null, "settled_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_billing_refund_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_billing_refund_tenant_id" ON "foulad_billing_refund" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_billing_refund_invoice_id" ON "foulad_billing_refund" ("invoice_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_billing_refund_deleted_at" ON "foulad_billing_refund" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_billing_refund_idempotency_key_unique" ON "foulad_billing_refund" ("idempotency_key") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_billing_refund_provider_provider_refund_id_unique" ON "foulad_billing_refund" ("provider", "provider_refund_id") WHERE deleted_at IS NULL AND provider_refund_id IS NOT NULL;`);

    this.addSql(`alter table if exists "foulad_billing_invoice" add column if not exists "credit_for_invoice_id" text null, add column if not exists "refunded_total" text not null default '0';`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_billing_refund" cascade;`);

    this.addSql(`alter table if exists "foulad_billing_invoice" drop column if exists "credit_for_invoice_id", drop column if exists "refunded_total";`);
  }

}
