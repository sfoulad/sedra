import type { Localized, SetupStatus } from "./setup"

/**
 * One plain statement of where a business's accounting stands and what is next, shared by accounting.setup_status and
 * accounting.sync_status (additive `overall` key on both). Both capabilities compute it from the same two facts, the setup status
 * (erp/setup.ts) and the sync status (erp/outbox.ts erpSyncStatus), so the two can never tell the merchant different stories.
 * It changes no activation switch and sends nothing. Merchant words only: no ledger identifier, host or step name.
 */
export type OverallCode =
  | "platform_off"
  | "not_activated"
  | "not_eligible"
  | "waiting_for_details"
  | "setting_up"
  | "paused"
  | "connection_not_configured"
  | "failed"
  | "suspended"
  | "needs_attention"
  | "syncing"
  | "in_sync"
  /** The sync facts could not be read; the statement says so instead of guessing. */
  | "unknown"

export type OverallStatus = {
  code: OverallCode
  title: Localized
  message: Localized
  /** What happens or what to do next; null when nothing is needed from the merchant and nothing is pending. */
  next_step: Localized | null
  /** True when a person has something to do (details to add, a failure to retry, a mismatch to review). */
  needs_action: boolean
  /** Whether financial events are flowing to a ledger right now. */
  syncing_to_ledger: boolean
  /** Optional, additive: what needs a person, itemised (held rows, rows skipped because the accounting period is closed). Absent when there is none. */
  attention_items?: AttentionItem[]
}

export type AttentionItem = { reason: "held" | "closed_period"; count: number; message: Localized }

export type OverallFacts = {
  setup: Pick<SetupStatus, "state" | "reason" | "missing" | "title" | "message">
  sync: {
    enabled: boolean
    gateway_configured?: boolean
    provisioning: { state: string }
    outbox: Record<string, any>
    reconcile?: Record<string, number>
  }
}

const n = (x: unknown) => (typeof x === "number" && Number.isFinite(x) ? x : 0)
const L = (en: string, ar: string): Localized => ({ en, ar })

/** Pure: the single status from the setup and sync facts. */
export function buildOverallStatus(f: OverallFacts): OverallStatus {
  const { setup, sync } = f
  const o = sync.outbox ?? {}
  const make = (code: OverallCode, title: Localized, message: Localized, next_step: Localized | null, needs_action: boolean, syncing_to_ledger = false): OverallStatus => ({ code, title, message, next_step, needs_action, syncing_to_ledger })

  if (!sync.enabled) {
    return make("platform_off", L("Accounting sync is switched off", "مزامنة المحاسبة متوقفة"), L("Accounting sync is switched off for the whole platform. Your sales and payments are recorded in Sedra as usual; nothing is sent to a ledger.", "مزامنة المحاسبة متوقفة على مستوى المنصة. تُسجَّل مبيعاتك ومدفوعاتك في سيدرا كالمعتاد ولا يُرسل شيء إلى دفتر الأستاذ."), L("Nothing to do. Sedra will tell you when accounting is available.", "لا يلزمك أي إجراء. ستخبرك سيدرا عند توفر المحاسبة."), false)
  }
  if (setup.state === "not_eligible") {
    if (setup.reason === "paused") {
      return make("not_activated", L("Accounting is not switched on for your business yet", "المحاسبة غير مفعّلة لمنشأتك بعد"), L("Accounting has not been switched on for real businesses yet, so no ledger exists for you and nothing is being sent. Your sales and payments are recorded in Sedra as usual. This is not a fault.", "لم يتم تفعيل المحاسبة للمنشآت الفعلية بعد، لذلك لا يوجد دفتر أستاذ لمنشأتك ولا يُرسل شيء. تُسجَّل مبيعاتك ومدفوعاتك في سيدرا كالمعتاد. هذا ليس عطلًا."), L("Nothing to do. Setup starts automatically when accounting is switched on.", "لا يلزمك أي إجراء. يبدأ الإعداد تلقائيًا عند تفعيل المحاسبة."), false)
    }
    const why = setup.reason === "not_in_plan" ? L("Accounting is not part of your current plan.", "المحاسبة غير مشمولة في باقتك الحالية.") : setup.reason === "not_bahrain" ? L("Accounting is available for businesses registered in Bahrain that trade in Bahraini dinars.", "المحاسبة متاحة للمنشآت المسجّلة في البحرين التي تتعامل بالدينار البحريني.") : L("Accounting is not available for this business.", "المحاسبة غير متاحة لهذه المنشأة.")
    return make("not_eligible", L("Accounting is not available for this business", "المحاسبة غير متاحة لهذه المنشأة"), L(`${why.en} Nothing is being sent to a ledger.`, `${why.ar} لا يُرسل شيء إلى دفتر الأستاذ.`), setup.reason === "not_in_plan" ? L("Upgrade your plan and Sedra sets accounting up automatically.", "قم بترقية باقتك وستُعدّ سيدرا المحاسبة تلقائيًا.") : null, setup.reason === "not_in_plan")
  }
  if (setup.state === "waiting_for_details") {
    return make("waiting_for_details", setup.title, setup.message, L("Add the missing details listed in accounting.setup_status; setup continues automatically within minutes.", "أضف البيانات الناقصة المذكورة في حالة الإعداد وسيستمر الإعداد تلقائيًا خلال دقائق."), true)
  }
  // The ledger is (or will be) created or fed through the platform's connection to the accounting system. Without it nothing leaves Sedra,
  // whatever the counts say: never "setting up" or "up to date" in that case.
  if (sync.gateway_configured === false && (setup.state === "setting_up" || setup.state === "ready") && (sync.provisioning.state !== "none" || n(o.pending) + n(o.sent) > 0)) {
    const waiting = n(o.pending) + n(o.sent)
    return make("connection_not_configured", L("Accounting is not connected yet", "المحاسبة غير متصلة بعد"), L(`The platform's connection to the accounting system is not set up, so nothing is leaving Sedra${waiting ? ` (${waiting} event(s) are waiting)` : ""}. Your sales and payments are safe in Sedra.`, `اتصال المنصة بنظام المحاسبة غير مُعدّ، لذلك لا يخرج شيء من سيدرا${waiting ? ` (${waiting} حدث بانتظار الإرسال)` : ""}. مبيعاتك ومدفوعاتك محفوظة في سيدرا.`), L("Nothing to do on your side; Sedra support completes the connection.", "لا يلزمك أي إجراء؛ يُكمل دعم سيدرا الاتصال."), false)
  }
  if (setup.state === "setting_up") {
    const paused = setup.reason === "paused"
    // Title and message are main's setup text (it already says a ledger starts with the first sale when none exists).
    return make(paused ? "paused" : "setting_up", setup.title, setup.message, L(paused ? "Nothing to do; it starts automatically when new setups resume." : "Nothing to do; this finishes automatically.", paused ? "لا يلزمك أي إجراء؛ يبدأ تلقائيًا عند استئناف الإعدادات الجديدة." : "لا يلزمك أي إجراء؛ سينتهي هذا تلقائيًا."), false)
  }
  if (setup.state === "failed") {
    return make("failed", L("Setting up accounting did not finish", "لم يكتمل إعداد المحاسبة"), L("Your ledger could not be created. Your sales are safe in Sedra; nothing reaches the ledger until it is.", "تعذّر إنشاء دفتر الأستاذ. مبيعاتك محفوظة في سيدرا ولا يصل شيء إلى الدفتر قبل ذلك."), L("Retry with accounting.retry_failed; a manager approves it.", "أعد المحاولة عبر إعادة محاولة المحاسبة؛ يوافق عليها المدير."), true)
  }
  if (setup.state === "suspended") {
    return make("suspended", L("Your accounting is paused", "محاسبتك متوقفة مؤقتًا"), L("Your ledger is paused by the platform. Nothing new is being posted.", "دفتر الأستاذ متوقف من المنصة. لا يُرحَّل أي جديد."), L("Contact Sedra support.", "تواصل مع دعم سيدرا."), true)
  }

  // setup.state === "ready": the ledger exists. Judge the flow itself.
  const rec = f.sync.reconcile ?? {}
  const dead = n(o.dead_letter ?? o.failed_permanent)
  const problems = dead + n(o.blocked_by_dead_letter) + n(rec.mismatch) + n(rec.erp_missing)
  // Rows held for registration are pending or sent rows that carry a hold marker, so pending + sent already counts them once.
  const waiting = n(o.pending) + n(o.sent)
  // Every row in status held, whatever the reason, is not in the ledger and does not leave by itself: never in sync. `held` is the total;
  // the per-reason counts are subsets of it (the larger of the two reads wins, so a caller with only the breakdown is still covered).
  const held = Math.max(n(o.held), n(o.held_credit_note_open) + n(o.held_refund_credit_fault))
  // Rows skipped because the accounting period is closed are not sent and a person has to act on them; they are not "waiting".
  const closed = n(o.held_closed_period)
  // Refund or chargeback money that moved but is not posted to the ledger (kept for reconciliation, or held), so the ledger is not complete.
  const unposted = n(o.reconciliation_required) + n(o.held_refund_credit_fault)
  if (problems > 0 || unposted > 0 || held > 0 || closed > 0) {
    const en = [
      problems > 0 ? `Your ledger is running, but ${dead} event(s) failed, ${n(rec.mismatch) + n(rec.erp_missing)} differ from the ledger and ${n(o.blocked_by_dead_letter)} wait behind a failure.` : "Your ledger is running.",
      unposted > 0 ? `${unposted} refund or chargeback record(s) are not posted yet, so the ledger does not yet show all refunds.` : "",
      held > 0 ? `${held} event(s) are held and have not reached the ledger.` : "",
      closed > 0 ? `${closed} event(s) were not sent because their accounting period is closed.` : "",
    ].filter(Boolean).join(" ")
    const ar = [
      problems > 0 ? `دفتر الأستاذ يعمل، لكن ${dead} حدث فشل و${n(rec.mismatch) + n(rec.erp_missing)} يختلف عن الدفتر و${n(o.blocked_by_dead_letter)} ينتظر خلف حدث فاشل.` : "دفتر الأستاذ يعمل.",
      unposted > 0 ? `هناك ${unposted} سجل استرداد أو ردّ مبلغ لم يُرحَّل بعد، لذلك لا يعرض الدفتر كل المبالغ المستردة بعد.` : "",
      held > 0 ? `هناك ${held} حدث معلّق ولم يصل إلى دفتر الأستاذ.` : "",
      closed > 0 ? `لم يُرسل ${closed} حدث لأن فترته المحاسبية مغلقة.` : "",
    ].filter(Boolean).join(" ")
    const attention: AttentionItem[] = [
      ...(held > 0 ? [{ reason: "held" as const, count: held, message: L(`${held} event(s) are held and have not reached the ledger.`, `هناك ${held} حدث معلّق ولم يصل إلى دفتر الأستاذ.`) }] : []),
      ...(closed > 0 ? [{ reason: "closed_period" as const, count: closed, message: L(`${closed} event(s) were not sent because their accounting period is closed.`, `لم يُرسل ${closed} حدث لأن فترته المحاسبية مغلقة.`) }] : []),
    ]
    const next = L("Review them in accounting.sync_status; a manager can retry failed events with accounting.retry_failed. Refunds that are not posted, held events and events in a closed accounting period need a person: Sedra support and your accountant follow them up.", "راجعها في حالة المزامنة؛ يمكن للمدير إعادة محاولة الأحداث الفاشلة. المبالغ المستردة غير المرحّلة والأحداث المعلّقة وأحداث الفترة المحاسبية المغلقة تحتاج إلى متابعة بشرية: يتابعها دعم سيدرا ومحاسبك.")
    return { ...make("needs_attention", L("Some accounting entries need attention", "بعض القيود المحاسبية تحتاج إلى مراجعة"), L(en, ar), next, true, true), ...(attention.length ? { attention_items: attention } : {}) }
  }
  if (waiting > 0) {
    return make("syncing", L("Accounting is catching up", "المحاسبة قيد المزامنة"), L(`Your ledger is running and ${waiting} event(s) are waiting to reach it.`, `دفتر الأستاذ يعمل وهناك ${waiting} حدث بانتظار الوصول إليه.`), L("Nothing to do; they are sent automatically.", "لا يلزمك أي إجراء؛ تُرسل تلقائيًا."), false, true)
  }
  return make("in_sync", L("Accounting is up to date", "المحاسبة محدّثة"), L("Your ledger is running and every sale, payment and refund so far has reached it.", "دفتر الأستاذ يعمل وقد وصل إليه كل بيع ودفعة ومبلغ مسترد حتى الآن."), null, false, true)
}

/**
 * The statement from the setup facts and a pending read of the sync facts. When the sync facts cannot be read the statement is `unknown`
 * (one plain "could not be checked" line) rather than a failure, so the caller keeps everything else it returns.
 */
export async function overallStatusFrom(setup: OverallFacts["setup"], sync: Promise<OverallFacts["sync"]>): Promise<OverallStatus> {
  try {
    return buildOverallStatus({ setup, sync: await sync })
  } catch {
    return unknownOverallStatus()
  }
}

/** The statement when the facts it needs could not be read. */
export function unknownOverallStatus(): OverallStatus {
  return { code: "unknown", title: L("Accounting status could not be checked", "تعذّر التحقق من حالة المحاسبة"), message: L("The accounting sync status could not be checked right now. Your sales and payments are safe in Sedra.", "تعذّر التحقق من حالة مزامنة المحاسبة حاليًا. مبيعاتك ومدفوعاتك محفوظة في سيدرا."), next_step: L("Nothing to do; try again in a few minutes.", "لا يلزمك أي إجراء؛ أعد المحاولة بعد دقائق."), needs_action: false, syncing_to_ledger: false }
}
