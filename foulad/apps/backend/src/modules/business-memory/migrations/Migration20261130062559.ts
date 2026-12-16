import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261130062559 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_business_activity" drop constraint if exists "foulad_business_activity_entity_type_check";`);

    this.addSql(`alter table if exists "foulad_business_activity" add constraint "foulad_business_activity_entity_type_check" check("entity_type" in ('memory', 'objective', 'decision', 'handoff', 'policy', 'plan', 'assignment', 'recommendation', 'review', 'settings', 'alert', 'commerce'));`);

    this.addSql(`alter table if exists "foulad_business_assignment" add column if not exists "specialist" text null, add column if not exists "kind" text null, add column if not exists "lifecycle" text check ("lifecycle" in ('queued', 'started', 'in_progress', 'waiting_approval', 'blocked', 'failed', 'completed', 'cancelled')) null, add column if not exists "execution_mode" text null, add column if not exists "collaborators" jsonb null, add column if not exists "schedule" jsonb null, add column if not exists "next_run_at" timestamptz null, add column if not exists "recurrence_of" text null, add column if not exists "last_report_at" timestamptz null, add column if not exists "started_at" timestamptz null, add column if not exists "expected_duration_s" integer null, add column if not exists "lease_owner" text null, add column if not exists "lease_expires_at" timestamptz null, add column if not exists "condition" text null, add column if not exists "condition_at" timestamptz null, add column if not exists "retry_count" integer not null default 0;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_business_assignment_next_run_at" ON "foulad_business_assignment" ("next_run_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_business_assignment_lifecycle_last_report_at" ON "foulad_business_assignment" ("lifecycle", "last_report_at") WHERE deleted_at IS NULL;`);

    this.addSql(`alter table if exists "foulad_business_workspace_settings" add column if not exists "office" jsonb null;`);
  }

  override async down(): Promise<void> {
    this.addSql(`alter table if exists "foulad_business_activity" drop constraint if exists "foulad_business_activity_entity_type_check";`);

    this.addSql(`alter table if exists "foulad_business_activity" add constraint "foulad_business_activity_entity_type_check" check("entity_type" in ('memory', 'objective', 'decision', 'handoff', 'policy', 'plan', 'assignment', 'recommendation', 'review', 'settings'));`);

    this.addSql(`drop index if exists "IDX_foulad_business_assignment_next_run_at";`);
    this.addSql(`drop index if exists "IDX_foulad_business_assignment_lifecycle_last_report_at";`);
    this.addSql(`alter table if exists "foulad_business_assignment" drop column if exists "specialist", drop column if exists "kind", drop column if exists "lifecycle", drop column if exists "execution_mode", drop column if exists "collaborators", drop column if exists "schedule", drop column if exists "next_run_at", drop column if exists "recurrence_of", drop column if exists "last_report_at", drop column if exists "started_at", drop column if exists "expected_duration_s", drop column if exists "lease_owner", drop column if exists "lease_expires_at", drop column if exists "condition", drop column if exists "condition_at", drop column if exists "retry_count";`);

    this.addSql(`alter table if exists "foulad_business_workspace_settings" drop column if exists "office";`);
  }

}
