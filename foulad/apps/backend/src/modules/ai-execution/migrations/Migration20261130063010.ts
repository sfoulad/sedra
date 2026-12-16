import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261130063010 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_ai_execution_control" drop constraint if exists "foulad_ai_execution_control_key_unique";`);
    this.addSql(`create table if not exists "foulad_ai_execution_control" ("id" text not null, "key" text not null, "enabled" boolean not null default false, "allowed_tenants" jsonb null, "office_activations" jsonb null, "period_credit_usd_e4" integer null, "safety_margin_usd_e4" integer null, "platform_ceiling_usd_e4" integer null, "tenant_ceiling_usd_e4" integer not null default 50000, "tenant_ceilings" jsonb null, "approval_threshold_usd_e4" integer not null default 2500, "run_ceiling_usd_e4" integer not null default 10000, "suspended_at" timestamptz null, "model_prices" jsonb null, "warned_level" integer null, "warned_period" text null, "suspended_reason" text null, "version" integer not null default 1, "updated_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_ai_execution_control_pkey" primary key ("id"));`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_ai_execution_control_key_unique" ON "foulad_ai_execution_control" ("key") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_ai_execution_control_deleted_at" ON "foulad_ai_execution_control" ("deleted_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_ai_run" ("id" text not null, "tenant_id" text not null, "period" text not null, "purpose" text not null, "assignment_id" text null, "specialist" text null, "trigger_type" text check ("trigger_type" in ('person', 'assistant', 'schedule', 'system')) not null, "trigger_id" text null, "provider" text not null, "simulated" boolean not null default false, "model" text not null, "effort" text null, "status" text check ("status" in ('reserved', 'running', 'succeeded', 'refused', 'failed', 'abandoned')) not null default 'reserved', "reserved_usd_e4" integer not null default 0, "actual_usd_e4" integer null, "input_tokens" integer null, "output_tokens" integer null, "cache_read_tokens" integer null, "cache_write_tokens" integer null, "runtime_ms" integer null, "request_id" text null, "provider_request_id" text null, "stop_reason" text null, "error" text null, "settled_at" timestamptz null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_ai_run_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_ai_run_tenant_id" ON "foulad_ai_run" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_ai_run_deleted_at" ON "foulad_ai_run" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_ai_run_period_tenant_id" ON "foulad_ai_run" ("period", "tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_ai_run_status" ON "foulad_ai_run" ("status") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_ai_run_assignment_id" ON "foulad_ai_run" ("assignment_id") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_ai_execution_control" cascade;`);

    this.addSql(`drop table if exists "foulad_ai_run" cascade;`);
  }

}
