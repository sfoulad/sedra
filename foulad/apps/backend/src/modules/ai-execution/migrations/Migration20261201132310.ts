import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261201132310 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "foulad_ai_device_usage" ("id" text not null, "tenant_id" text not null, "day" text not null, "period" text not null, "provider" text not null, "task" text not null, "locale" text not null, "outcome" text not null, "latency_bucket" text not null, "model_availability" text not null, "unavailable_reason" text not null default 'none', "count" integer not null default 0, "input_tokens_total" integer not null default 0, "output_tokens_total" integer not null default 0, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_ai_device_usage_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_ai_device_usage_tenant_id" ON "foulad_ai_device_usage" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_ai_device_usage_deleted_at" ON "foulad_ai_device_usage" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_ai_device_usage_key" ON "foulad_ai_device_usage" ("tenant_id", "day", "provider", "task", "locale", "outcome", "latency_bucket", "model_availability", "unavailable_reason") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_ai_device_usage_period_tenant_id" ON "foulad_ai_device_usage" ("period", "tenant_id") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_ai_device_usage" cascade;`);
  }

}
