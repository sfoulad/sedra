import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261223085938 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_payment_capture_attempt" drop constraint if exists "foulad_capture_attempt_capture_unique";`);
    this.addSql(`alter table if exists "foulad_payment_capture_attempt" drop constraint if exists "foulad_capture_attempt_no_unique";`);
    this.addSql(`alter table if exists "foulad_payment_capture_attempt" drop constraint if exists "foulad_capture_attempt_open_unique";`);
    this.addSql(`alter table if exists "foulad_payment_capture_attempt" drop constraint if exists "foulad_capture_attempt_key_unique";`);
    this.addSql(`create table if not exists "foulad_payment_capture_attempt" ("id" text not null, "tenant_id" text not null, "payment_id" text not null, "attempt_no" integer not null, "attempt_key" text not null, "entry_point" text not null, "state" text check ("state" in ('in_flight', 'succeeded', 'failed', 'uncertain')) not null default 'in_flight', "amount" text not null, "currency_code" text not null, "provider_id" text not null, "provider_ref" text null, "capture_id" text null, "captured_by" text null, "capture_ids_before" jsonb null, "started_at" timestamptz not null, "finished_at" timestamptz null, "last_error" text null, "resolution" text null, "reconcile_count" integer not null default 0, "last_reconciled_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_payment_capture_attempt_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_payment_capture_attempt_tenant_id" ON "foulad_payment_capture_attempt" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_payment_capture_attempt_payment_id" ON "foulad_payment_capture_attempt" ("payment_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_payment_capture_attempt_deleted_at" ON "foulad_payment_capture_attempt" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_capture_attempt_key_unique" ON "foulad_payment_capture_attempt" ("tenant_id", "payment_id", "attempt_key") WHERE deleted_at IS NULL AND state <> 'failed';`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_capture_attempt_open_unique" ON "foulad_payment_capture_attempt" ("payment_id") WHERE deleted_at IS NULL AND state IN ('in_flight', 'uncertain');`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_capture_attempt_no_unique" ON "foulad_payment_capture_attempt" ("payment_id", "attempt_no") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_capture_attempt_capture_unique" ON "foulad_payment_capture_attempt" ("capture_id") WHERE deleted_at IS NULL AND capture_id IS NOT NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_capture_attempt_open_age" ON "foulad_payment_capture_attempt" ("state", "started_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_payment_capture_attempt" cascade;`);
  }

}
