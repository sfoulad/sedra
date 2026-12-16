import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261201115513 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_expense" drop constraint if exists "foulad_expense_tenant_id_created_by_idempotency_key_unique";`);
    this.addSql(`create table if not exists "foulad_expense" ("id" text not null, "tenant_id" text not null, "vendor_id" text null, "expense_date" text not null, "amount" numeric not null, "currency_code" text not null, "category" text check ("category" in ('inventory_purchase', 'rent', 'salaries', 'utilities', 'marketing', 'delivery', 'fees', 'equipment', 'other')) not null, "description" text null, "supplier" text null, "payment_method" text check ("payment_method" in ('cash', 'bank_transfer', 'card', 'other')) not null, "attachment_id" text null, "revision" integer not null default 1, "created_by" text not null, "created_by_name" text null, "updated_by" text null, "deleted_by" text null, "delete_reason" text null, "idempotency_key" text null, "raw_amount" jsonb not null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_expense_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_expense_tenant_id" ON "foulad_expense" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_expense_deleted_at" ON "foulad_expense" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_expense_tenant_id_created_by_idempotency_key_unique" ON "foulad_expense" ("tenant_id", "created_by", "idempotency_key") WHERE deleted_at IS NULL AND idempotency_key IS NOT NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_expense_tenant_id_expense_date" ON "foulad_expense" ("tenant_id", "expense_date") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_expense_event" ("id" text not null, "tenant_id" text not null, "expense_id" text not null, "kind" text not null, "actor" text not null, "actor_name" text null, "channel" text null, "approval_id" text null, "revision" integer not null, "changes" jsonb null, "reason" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_expense_event_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_expense_event_tenant_id" ON "foulad_expense_event" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_expense_event_expense_id" ON "foulad_expense_event" ("expense_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_expense_event_deleted_at" ON "foulad_expense_event" ("deleted_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_expense" cascade;`);

    this.addSql(`drop table if exists "foulad_expense_event" cascade;`);
  }

}
