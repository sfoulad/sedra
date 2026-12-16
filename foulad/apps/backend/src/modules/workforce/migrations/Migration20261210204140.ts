import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20261210204140 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`create table if not exists "foulad_workforce_action" ("id" text not null, "tenant_id" text not null, "skill_key" text not null, "specialist" text not null, "kind" text not null, "dedupe_key" text not null, "episode_id" text null, "capability" text not null, "input" jsonb not null, "label" jsonb not null, "preview" jsonb not null, "requires_approval" boolean not null default false, "status" text check ("status" in ('prepared', 'executing', 'awaiting_approval', 'executed', 'failed', 'declined', 'expired')) not null default 'prepared', "expires_at" timestamptz not null, "claimed_at" timestamptz null, "attempts" integer not null default 0, "approval_id" text null, "executed_at" timestamptz null, "executed_by" text null, "result" jsonb null, "error_reason" text null, "closed_reason" text null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_workforce_action_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_action_deleted_at" ON "foulad_workforce_action" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_workforce_action_dedupe" ON "foulad_workforce_action" ("tenant_id", "dedupe_key") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_action_tenant_id_status" ON "foulad_workforce_action" ("tenant_id", "status") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_workforce_action_episode_id" ON "foulad_workforce_action" ("episode_id") WHERE deleted_at IS NULL;`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_workforce_action" cascade;`);
  }

}
