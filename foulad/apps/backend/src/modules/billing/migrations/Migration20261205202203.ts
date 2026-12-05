import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261205202203 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_billing_subscription_event" drop constraint if exists "foulad_billing_subscription_event_provider_provider_event_id_unique";`);
    this.addSql(`create table if not exists "foulad_billing_subscription_event" ("id" text not null, "provider" text check ("provider" in ('sandbox', 'apple', 'tap', 'manual')) not null, "provider_event_id" text not null, "tenant_id" text null, "provider_subscription_id" text null, "type" text not null, "from_plan_code" text null, "to_plan_code" text null, "outcome" text not null, "result" jsonb null, "payload" jsonb not null, "occurred_at" timestamptz not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_billing_subscription_event_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_billing_subscription_event_deleted_at" ON "foulad_billing_subscription_event" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_billing_subscription_event_provider_provider_event_id_unique" ON "foulad_billing_subscription_event" ("provider", "provider_event_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_billing_subscription_event_tenant_id_occurred_at" ON "foulad_billing_subscription_event" ("tenant_id", "occurred_at") WHERE deleted_at IS NULL;`);

    this.addSql(`alter table if exists "foulad_billing_account" add column if not exists "provider" text check ("provider" in ('sandbox', 'apple', 'tap', 'manual')) null, add column if not exists "provider_subscription_id" text null, add column if not exists "grace_ends_at" timestamptz null, add column if not exists "cancel_at_period_end" boolean not null default false, add column if not exists "scheduled_plan_code" text null, add column if not exists "scheduled_cycle" text check ("scheduled_cycle" in ('monthly', 'yearly')) null, add column if not exists "trials_used" jsonb null, add column if not exists "payment_method" jsonb null;`);

    this.addSql(`alter table if exists "foulad_billing_invoice" add column if not exists "provider" text null, add column if not exists "kind" text null, add column if not exists "fee_source" text null, add column if not exists "fee_rate" text null, add column if not exists "fee_amount" text null, add column if not exists "net_amount" text null, add column if not exists "attempts" integer not null default 0, add column if not exists "next_attempt_at" timestamptz null, add column if not exists "first_failed_at" timestamptz null, add column if not exists "provider_charge_id" text null, add column if not exists "payment_url" text null;`);

    this.addSql(`alter table if exists "foulad_billing_ledger" add column if not exists "provider" text null, add column if not exists "fee_source" text null, add column if not exists "fee_rate" text null, add column if not exists "fee_amount" text null, add column if not exists "net_amount" text null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_billing_subscription_event" cascade;`);

    this.addSql(`alter table if exists "foulad_billing_account" drop column if exists "provider", drop column if exists "provider_subscription_id", drop column if exists "grace_ends_at", drop column if exists "cancel_at_period_end", drop column if exists "scheduled_plan_code", drop column if exists "scheduled_cycle", drop column if exists "trials_used", drop column if exists "payment_method";`);

    this.addSql(`alter table if exists "foulad_billing_invoice" drop column if exists "provider", drop column if exists "kind", drop column if exists "fee_source", drop column if exists "fee_rate", drop column if exists "fee_amount", drop column if exists "net_amount", drop column if exists "attempts", drop column if exists "next_attempt_at", drop column if exists "first_failed_at", drop column if exists "provider_charge_id", drop column if exists "payment_url";`);

    this.addSql(`alter table if exists "foulad_billing_ledger" drop column if exists "provider", drop column if exists "fee_source", drop column if exists "fee_rate", drop column if exists "fee_amount", drop column if exists "net_amount";`);
  }

}
