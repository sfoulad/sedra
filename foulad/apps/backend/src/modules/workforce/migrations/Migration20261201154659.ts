import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261201154659 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "foulad_workforce_episode" ("id" text not null, "tenant_id" text not null, "skill_key" text not null, "specialist" text not null, "subject_key" text not null, "subject_type" text not null, "subject_id" text not null, "state" text check ("state" in ('open', 'resolved')) not null default 'open', "severity" text check ("severity" in ('info', 'warning', 'critical')) not null default 'info', "opened_at" timestamptz not null, "notified_at" timestamptz null, "escalation_level" integer not null default 0, "escalated_at" timestamptz null, "resolved_at" timestamptz null, "resolution" text null, "task_id" text null, "data" jsonb null, "links" jsonb null, "run_id" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_workforce_episode_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_episode_deleted_at" ON "foulad_workforce_episode" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_workforce_episode_open" ON "foulad_workforce_episode" ("tenant_id", "subject_key") WHERE deleted_at IS NULL AND state = 'open';`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_episode_tenant_id_skill_key_state" ON "foulad_workforce_episode" ("tenant_id", "skill_key", "state") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_episode_tenant_id_specialist_opened_at" ON "foulad_workforce_episode" ("tenant_id", "specialist", "opened_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_workforce_run" ("id" text not null, "tenant_id" text not null, "skill_key" text not null, "skill_version" text not null, "specialist" text not null, "trigger_type" text check ("trigger_type" in ('schedule', 'deadline', 'event', 'manual', 'retry')) not null, "trigger_ref" text null, "dedupe_key" text not null, "dry_run" boolean not null default false, "status" text check ("status" in ('queued', 'running', 'succeeded', 'failed', 'skipped')) not null default 'queued', "attempts" integer not null default 0, "max_attempts" integer not null default 3, "next_attempt_at" timestamptz null, "lease_owner" text null, "lease_until" timestamptz null, "started_at" timestamptz null, "finished_at" timestamptz null, "duration_ms" integer null, "decision" jsonb null, "actions" jsonb null, "outcome" jsonb null, "usage" jsonb null, "error" text null, "requested_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_workforce_run_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_run_deleted_at" ON "foulad_workforce_run" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_workforce_run_dedupe" ON "foulad_workforce_run" ("tenant_id", "skill_key", "dedupe_key") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_run_status_next_attempt_at" ON "foulad_workforce_run" ("status", "next_attempt_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_run_status_lease_until" ON "foulad_workforce_run" ("status", "lease_until") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_run_tenant_id_specialist_created_at" ON "foulad_workforce_run" ("tenant_id", "specialist", "created_at") WHERE deleted_at IS NULL;`);

    this.addSql(`create table if not exists "foulad_workforce_skill" ("id" text not null, "tenant_id" text not null, "skill_key" text not null, "enabled" boolean not null default false, "params" jsonb null, "version" integer not null default 1, "next_run_at" timestamptz null, "last_run_at" timestamptz null, "updated_by" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_workforce_skill_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_skill_deleted_at" ON "foulad_workforce_skill" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_workforce_skill_key" ON "foulad_workforce_skill" ("tenant_id", "skill_key") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_skill_enabled_next_run_at" ON "foulad_workforce_skill" ("enabled", "next_run_at") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_workforce_episode" cascade;`);

    this.addSql(`drop table if exists "foulad_workforce_run" cascade;`);

    this.addSql(`drop table if exists "foulad_workforce_skill" cascade;`);
  }

}
