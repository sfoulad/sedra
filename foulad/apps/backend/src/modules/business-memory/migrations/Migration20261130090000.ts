import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/**
 * One authoritative clock for business-memory timestamps (lib/foulad/stable-cursor.ts).
 *
 * The ORM stamps created_at / updated_at from the application server's clock, while compare-and-set updates use the
 * database's now(); cursors compared the two. This trigger makes the database the only source: on insert it sets
 * created_at = updated_at = clock_timestamp(), on update it keeps created_at and sets updated_at = clock_timestamp().
 * Millisecond precision, so the values survive a round trip through JavaScript Dates unchanged and (timestamp, id)
 * cursor comparisons are exact.
 *
 * Hand-written: triggers cannot be expressed in data models, so the model snapshot is unchanged.
 */
const TABLES = [
  "foulad_business_activity", "foulad_business_assignment", "foulad_business_decision", "foulad_memory_entry", "foulad_business_objective",
  "foulad_business_plan", "foulad_business_policy", "foulad_business_recommendation", "foulad_business_review", "foulad_business_workspace_settings",
]

export class Migration20261130090000 extends Migration {
  override async up(): Promise<void> {
    this.addSql(`create or replace function "foulad_stamp_db_time"() returns trigger language plpgsql as $$
begin
  if tg_op = 'INSERT' then
    new.created_at := date_trunc('milliseconds', clock_timestamp());
  else
    new.created_at := old.created_at;
  end if;
  new.updated_at := date_trunc('milliseconds', clock_timestamp());
  return new;
end $$;`)
    for (const t of TABLES) {
      this.addSql(`drop trigger if exists "${t}_stamp_db_time" on "${t}";`)
      this.addSql(`create trigger "${t}_stamp_db_time" before insert or update on "${t}" for each row execute function "foulad_stamp_db_time"();`)
    }
  }

  override async down(): Promise<void> {
    for (const t of TABLES) this.addSql(`drop trigger if exists "${t}_stamp_db_time" on "${t}";`)
    this.addSql(`drop function if exists "foulad_stamp_db_time"();`)
  }
}
