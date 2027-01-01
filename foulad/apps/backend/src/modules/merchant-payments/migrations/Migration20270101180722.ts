import { Migration } from "@medusajs/framework/mikro-orm/migrations";

export class Migration20270101180722 extends Migration {

  override async up(): Promise<void> {
    this.addSql(`alter table if exists "foulad_payment_capture_resolution" drop constraint if exists "foulad_capture_resolution_live_unique";`);
    this.addSql(`create table if not exists "foulad_payment_capture_resolution" ("id" text not null, "tenant_id" text not null, "attempt_id" text not null, "payment_id" text not null, "outcome" text check ("outcome" in ('captured', 'not_captured')) not null, "state" text check ("state" in ('proposed', 'approved', 'rejected', 'superseded')) not null default 'proposed', "evidence_source" text check ("evidence_source" in ('provider_inquiry', 'provider_statement', 'provider_portal', 'bank_statement', 'provider_written_confirmation')) not null, "evidence_reference" text not null, "evidence_note" text not null, "proposed_by" text not null, "proposed_via" jsonb null, "proposed_at" timestamptz not null, "provider_check_at_proposal" jsonb null, "decided_by" text null, "decided_at" timestamptz null, "decision_note" text null, "verification_reference" text null, "provider_check_at_decision" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "foulad_payment_capture_resolution_pkey" primary key ("id"));`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_payment_capture_resolution_tenant_id" ON "foulad_payment_capture_resolution" ("tenant_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_payment_capture_resolution_attempt_id" ON "foulad_payment_capture_resolution" ("attempt_id") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE INDEX IF NOT EXISTS "IDX_foulad_payment_capture_resolution_deleted_at" ON "foulad_payment_capture_resolution" ("deleted_at") WHERE deleted_at IS NULL;`);
    this.addSql(`CREATE UNIQUE INDEX IF NOT EXISTS "IDX_foulad_capture_resolution_live_unique" ON "foulad_payment_capture_resolution" ("attempt_id") WHERE deleted_at IS NULL AND state IN ('proposed', 'approved');`);
  }

  override async down(): Promise<void> {
    this.addSql(`drop table if exists "foulad_payment_capture_resolution" cascade;`);
  }

}
