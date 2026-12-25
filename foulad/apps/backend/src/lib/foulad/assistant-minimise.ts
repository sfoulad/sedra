import { CUSTOMER_LOOKUP, assertAssistantLookup, isPerson } from "./ai-disclosure"

/**
 * Field-level data minimisation for finance, approval and Helpdesk results, applied by the pipeline to every actor that is
 * not a person signed in to Sedra (AI assistants, integrations, Sedra AI). No scope, role or connection permission lifts
 * it, and it does not depend on what an assistant is told. People's views are unchanged, and so is what Sedra's own
 * workforce specialists read: they write tasks and notices for the business's people, which need the names.
 *
 * Default is to withhold: a `name` is kept only inside objects the business owns (accounts, items, team members, ...), so a
 * new field or report does not expose a person or party name by being added. Ids, amounts, dates and statuses stay.
 * Product rule and wording: ai-disclosure.ts.
 */

/** Sedra's scheduled specialists (workforce/engine.ts specialistActor): no connection or credential can produce this actor. */
const isWorkforce = (actor: any) => actor?.type === "system" && String(actor.id ?? "").startsWith("sedra_workforce:")

type Rule = {
  /** Free-text keys that are also withheld for this capability (text that can name a person or party). */
  text?: RegExp
  /** `name` keys are business-owned everywhere in this result (for example an asset register). */
  keepNames?: (data: any) => boolean
}

/** Registration numbers, contact values, addresses and bank numbers of a customer or supplier. */
const IDENTITY_KEY = /(^|_)(vat_number|tax_id|tax_registration_number|commercial_registration|cr_number|company_name|company_name_ar|will_create_business_customer|email|phone|mobile|address|iban|account_number)$|^contact_/
/** Keys that name a party when their value is text (an object under them is walked, so its ids stay). */
const PARTY_KEY = /^(customer|supplier|party|payer|recipient|against|bill_to)$|^(customer|supplier|party|payer|recipient|bill_to)_name(_ar|_en)?$/
/** `name` style keys: withheld unless the parent object is business-owned. */
const NAME_KEY = /^(name|name_en|name_ar|first_name|last_name|full_name|display_name|username)$/
const BUSINESS_OWNED = new Set([
  "account", "accounts", "expense_account", "funding_account", "expense_accounts", "funding_accounts", "category", "categories", "jurisdictions", "warehouses",
  "items", "item", "lines", "taxes", "business", "tenant", "created_by", "updated_by", "recorded_by", "actor", "assignee",
])

const present = (x: unknown) => x !== null && x !== undefined && !(typeof x === "string" && x.trim() === "")

function walk(v: any, rule: Rule, keepName: boolean): any {
  if (Array.isArray(v)) return v.map((x) => walk(x, rule, keepName))
  if (!v || typeof v !== "object" || v instanceof Date) return v
  const out: Record<string, any> = {}
  for (const [k, x] of Object.entries(v)) {
    const scalar = x === null || typeof x !== "object"
    // An edit history shows the old and new value as {from, to}: both are the field's value.
    const change = !scalar && !Array.isArray(x) && ("from" in (x as any) || "to" in (x as any))
    const hit = IDENTITY_KEY.test(k) || PARTY_KEY.test(k) || (NAME_KEY.test(k) && !keepName) || !!rule.text?.test(k)
    // bill_to is also a choice ("business" or "customer"), which names nobody.
    if ((k.startsWith("has_") && typeof x === "boolean") || (k === "bill_to" && /^(business|customer|retail)$/.test(String(x)))) out[k] = x
    else if (hit && (scalar || change || IDENTITY_KEY.test(k))) {
      out[k] = null
      if (present(x) && !(`has_${k}` in v)) out[`has_${k}`] = true
    }
    // A party written as an object inside a business-owned list (items[].history[].supplier) is not the business's own name.
    else out[k] = walk(x, rule, !PARTY_KEY.test(k) && (keepName || BUSINESS_OWNED.has(k)))
  }
  return out
}

/** Reports whose free text is the ledger's or the business's own reference, not text about a party. */
const REPORT_REFERENCE_IS_OURS = new Set(["vat", "vat_return", "closed_periods"])
const REPORT_TEXT = /^(description|remarks?|user_remark|memo|narration|reference|reference_number|payment_ref|content|title)$/

const PARTY: Rule = {}
/** Customer records: the merchant's note about the customer is withheld too. */
const CUSTOMER: Rule = { text: /^notes$/ }
const RULES: Record<string, Rule | ((data: any) => Rule)> = {
  "finance.erp_report": (data) => ({
    ...(REPORT_REFERENCE_IS_OURS.has(data?.report) ? {} : { text: REPORT_TEXT }),
    keepNames: (d) => d?.report === "fixed_assets",
  }),
  "finance.installments.outstanding": PARTY,
  "customers.get": CUSTOMER,
  "customers.list": CUSTOMER,
  "customers.search": CUSTOMER,
  "customers.kind.set": CUSTOMER,
  "customers.business.create": CUSTOMER,
  "customers.notes.update": CUSTOMER,
  "customers.relationship.set": CUSTOMER,
  "customers.contact.update": CUSTOMER,
  "orders.create": { keepNames: () => true },
  "finance.invoices.list": { text: /^title$/ },
  "finance.invoices.get": { text: /^title$/ },
  "finance.quotations.save": { text: /^(notes|title)$/ },
  "finance.quotations.send": { text: /^(notes|title)$/ },
  "finance.quotations.lost": { text: /^(notes|title)$/ },
  "finance.quotations.convert": { text: /^(notes|title)$/ },
  "finance.quotations.list": { text: /^(notes|title)$/ },
  "finance.quotations.get": { text: /^(notes|title)$/ },
  "finance.expenses.create": PARTY,
  "finance.expenses.update": PARTY,
  "finance.expenses.list": PARTY,
  "finance.expenses.get": PARTY,
  "finance.purchases.suppliers": PARTY,
  "finance.purchases.suppliers.upsert": PARTY,
  "finance.purchases.status": PARTY,
  "finance.bank.clearable": PARTY,
  "finance.bank.statement_lines": { text: /^(description|reference)$/ },
  "finance.bank.allocations": { text: /^note$/ },
  "finance.bank.reconciliation_movements": { text: /^(description|reference|note)$/ },
  "finance.reconciliation": { text: /^note$/ },
  "payments.records.list": { text: /^(note|reason)$/ },
  "accounting.opening_balances.list": PARTY,
}

/** Helpdesk: the customer's identity only (message text is what a reply is drafted from; team names are the business's). */
function helpdesk(v: any): any {
  if (Array.isArray(v)) return v.map(helpdesk)
  if (!v || typeof v !== "object" || v instanceof Date) return v
  const out: Record<string, any> = {}
  for (const [k, x] of Object.entries(v)) out[k] = helpdesk(x)
  if (v.type === "customer" || (v as any).party === "customer") {
    for (const k of ["display_name", "username"]) if (k in out) out[k] = null
  }
  return out
}

/**
 * Prepared actions (workforce.actions.get): the preview is a sentence written for people and the stored output is what a
 * person's run returned, so neither can be trimmed key by key. Both are withheld whatever the underlying capability; an
 * assistant keeps the state and reads the current records through their own (minimised) capabilities.
 */
function preparedAction(a: any) {
  if (!a || typeof a !== "object") return a
  const { output, ...result } = a.result ?? {}
  return {
    ...a, preview: null, has_preview: present(a.preview),
    result: a.result ? { ...result, ...(present(output) ? { has_output: true } : {}) } : a.result ?? null,
  }
}

/** The result an assistant may see. Unchanged for people and for capabilities without a rule. */
/**
 * Structured subjects in specialist and memory reads ({type, id, label}, subject keys, task refs): a label or an id that
 * is a party's name is withheld. Opaque customer ids, record numbers and product or category labels stay.
 */
const GENERIC_CUSTOMER_LABELS = new Set(["Repeated no-shows", "Repeat contact"])
const OPAQUE_CUSTOMER = /^cus_[A-Za-z0-9]+$/
/** Alert labels of these subjects copy a title or summary someone else wrote; assistants get the id. */
const COPIED_LABEL = new Set(["assignment", "approval", "objective", "campaign"])
/** Activity about these records words its summary with the record's title. */
const TITLED_ENTITY = new Set(["assignment", "recommendation", "decision", "objective", "policy", "plan", "memory"])
const byWorkforce = (source: any) => String(source?.id ?? "").startsWith("sedra_workforce:")
const NAMED_KEY = [/^((?:finance\.)?recurring):s:/, /^((?:finance\.)?credit_(?:risk|exposure)):(?!cus_[A-Za-z0-9]+$)/]
function subjectKey(key: unknown): unknown {
  if (typeof key !== "string") return key
  const m = NAMED_KEY.map((re) => re.exec(key)).find(Boolean)
  return m ? m[1] : key
}
function subjects(v: any, actorId: string): any {
  if (Array.isArray(v)) return v.map((x) => subjects(x, actorId))
  if (!v || typeof v !== "object" || Object.getPrototypeOf(v) !== Object.prototype) return v
  const out: any = {}
  for (const [k, x] of Object.entries(v)) {
    if (k === "subject_key") out[k] = subjectKey(x)
    else if ((k === "subject_keys" || k === "would_open") && Array.isArray(x)) out[k] = x.map(subjectKey)
    else out[k] = subjects(x, actorId)
  }
  if (out.type === "customer") {
    if (typeof out.id === "string" && !OPAQUE_CUSTOMER.test(out.id)) out.id = null
    if (typeof out.label === "string" && !GENERIC_CUSTOMER_LABELS.has(out.label)) out.label = null
  } else if (out.type === "recurring_expense" && typeof out.id === "string" && out.id.startsWith("s:")) {
    out.id = null
    if ("label" in out) out.label = null
  } else if (COPIED_LABEL.has(out.type) && typeof out.label === "string") {
    out.label = `${out.type} ${out.id}`
  }
  return alertSummary(records(out, actorId))
}
/**
 * Task, recommendation, decision and activity text that the engine wrote, or that copies another record's title, is
 * rebuilt from ids. A task's words are read by their author, and by the assistant a person assigned them to (an
 * assistant cannot change the executor or assignee of a task it did not write, see memory.assignments.save).
 */
function records(out: any, actorId: string): any {
  if (typeof out.title === "string" && "executor" in out) {
    const copied = byWorkforce(out.source) || (out.refs ?? []).some((r: any) => r?.type === "workforce_episode" || r?.type === "recommendation")
    const wrote = out.source?.id === actorId
    // The office view carries the author as created_by (type only).
    const assigned = out.executor === "assistant" && out.assignee?.type === "assistant" && out.assignee.id === actorId && (out.source?.type ?? out.created_by?.type) === "person"
    if (copied || !(wrote || assigned)) {
      out.title = `Task ${out.id}`
      for (const k of ["detail", "instruction"]) if (k in out) out[k] = null
    }
  } else if (typeof out.title === "string" && "next_run_at" in out) {
    out.title = `Task ${out.id}`
  } else if ("proposed_action" in out && "title" in out && byWorkforce(out.source)) {
    Object.assign(out, { title: `Recommendation ${out.id}`, body: null, evidence: [], proposed_action: out.proposed_action && { capability: out.proposed_action.capability } })
  } else if (out.subject?.type === "recommendation" && "statement" in out) {
    Object.assign(out, { title: `Decision ${out.id}`, statement: null })
  }
  const entity = out.entity_type ?? out.entity?.type
  if (typeof out.summary === "string" && (TITLED_ENTITY.has(entity) || out.action === "occurrence_skipped" || out.type === "alert_occurrence_skipped")) {
    const id = out.entity_id ?? out.entity?.id
    out.summary = `${out.action ?? out.type}${id ? `: ${entity} ${id}` : ""}`
  }
  return out
}
/** The engine writes an opened alert's summary with the subject's label: for a party it is rebuilt from the task ref. */
function alertSummary(out: any): any {
  if (out.action !== "workforce_alert_opened" && out.type !== "alert_workforce_alert_opened") return out
  const ref = (out.refs ?? out.details?.refs)?.[0]
  if (ref && ref.type !== "customer" && !COPIED_LABEL.has(ref.type) && !(ref.type === "recurring_expense" && ref.id === null)) return out
  const subject = ref ? `: ${ref.type}${ref.id ? ` ${ref.id}` : ""}` : ""
  return { ...out, summary: `${out.details?.title?.en ?? "Alert opened"}${subject}` }
}

export function minimiseForAssistant(capability: string, actor: any, data: unknown): any {
  if (isPerson(actor) || isWorkforce(actor)) return data
  if (/^(workforce|memory|office|business|operations)\./.test(capability)) data = subjects(data, String(actor?.id ?? ""))
  if (capability === "approvals.list") {
    return Array.isArray(data) ? data.map((a: any) => ({ ...a, preview: minimiseForAssistant(a.capability, actor, a.preview) })) : data
  }
  if (capability === "workforce.actions.get") {
    const d = data as any
    return Array.isArray(d?.actions) ? { ...d, actions: d.actions.map(preparedAction) } : d
  }
  if (capability.startsWith("support.conversations.") || capability.startsWith("support.messages.")) return helpdesk(data)
  // Every purchasing capability (their approval previews carry the supplier as accounting will receive it).
  const r = RULES[capability] ?? (/^finance\.(purchases|purchase_orders)\./.test(capability) ? PARTY : undefined)
  if (!r || data === null || data === undefined) return data
  const rule = typeof r === "function" ? r(data) : r
  return walk(data, rule, !!rule.keepNames?.(data))
}

/** A text search over names or registration numbers would confirm them one guess at a time: assistants use ids. */
export function assertAssistantSearchInput(capability: string, actor: any, input: any): void {
  if (capability === "finance.erp_report" || capability === "finance.purchases.suppliers") assertAssistantLookup(actor, input?.q, CUSTOMER_LOOKUP)
}
