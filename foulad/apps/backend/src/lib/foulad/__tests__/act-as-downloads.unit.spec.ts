import fs from "fs"
import path from "path"
import { applyActAs } from "../act-as"
import { ACT_AS_ALLOWED_REPORTS, ACT_AS_DENIED_PERMISSIONS, ACT_AS_DENIED_READ_CAPABILITIES, actAsBlocksDownload } from "../act-as-audit"
import { assertDownloadAllowed } from "../act-as-downloads"
import { listCapabilities } from "../capabilities"
import { FINANCE_REPORTS } from "../erp/finance-reports"
import { hasPermission } from "../permissions"
import type { Actor } from "../authz"

void applyActAs

/**
 * Owner decision 2026-12-22: while acting as a business, every financial download and export is refused server-side.
 * This registry guard FAILS when a route that serves a document, export, attachment or report lacks the check, or when a
 * capability that does so is neither denied while acting nor listed here with a reason. Stale exemptions fail too.
 */
const API = path.join(__dirname, "../../../api/foulad/app")
const walk = (d: string): string[] => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name === "route.ts" ? [path.join(d, e.name)] : []))
const rel = (f: string) => path.relative(API, f).split(path.sep).join("/")

const NAME_WORDS = /pdf|csv|export|receipt|attachment|report|statement|ledger|download|document|invoice|quotation|print/i
const CONTENT_WORDS = /Content-Disposition|application\/pdf|text\/csv/
const PRODUCERS = /invoiceDocument\(|quotationPdf\(|expenseAttachment\(|attachmentOf\(|finance\.erp_report/

/** Routes that match the scan but serve no financial document body, each with the reason. */
const ROUTE_EXEMPT: Record<string, string> = {
  "admin/accounting/recovery-report/route.ts": "Platform-context admin route (superAdmin): JSON counts and amounts per cause from SELECTs, no document body and no party data; the acting-as header is ignored on platform routes. The per-business capability accounting.recovery_report is denied while acting.",
  "businesses/[tenant]/inventory/export/route.ts": "Stock levels CSV (quantities, no prices or party data): operational, not financial; the grant is session-bound like every merchant route.",
  "businesses/[tenant]/finance/reports/[report]/route.ts": "Runs finance.erp_report through the capability pipeline: party-level and document-level reports are refused there (ACT_AS_ALLOWED_REPORTS), aggregates stay.",
  "businesses/[tenant]/finance/invoices/route.ts": "JSON list of invoice records through finance.invoices.list (record read, no document body; the PDF has its own route).",
  "businesses/[tenant]/finance/invoices/[id]/route.ts": "JSON record read of one invoice (finance.invoices.get); the document body is the /document route.",
  "businesses/[tenant]/finance/quotations/route.ts": "JSON list and draft save over capabilities; writes are refused while acting (finance.* regex), no document body.",
  "businesses/[tenant]/finance/quotations/[id]/route.ts": "JSON record read of one quotation; the PDF is the /pdf route.",
  "businesses/[tenant]/finance/quotations/[id]/convert/route.ts": "Write capability finance.quotations.convert, refused while acting; serves no document.",
  "businesses/[tenant]/finance/quotations/[id]/lost/route.ts": "Write capability finance.quotations.lost, refused while acting; serves no document.",
  "businesses/[tenant]/finance/quotations/[id]/send/route.ts": "Write capability finance.quotations.send (issues and sends the document), refused while acting by the finance.* write rule; serves no body.",
  "businesses/[tenant]/finance/bank-statement-lines/route.ts": "GET over finance.bank.statement_lines, which is in ACT_AS_DENIED_READ_CAPABILITIES: the pipeline refuses it while acting (act_as_financial_download); serves JSON lines, no document body.",
  "businesses/[tenant]/finance/bank-statements/route.ts": "POST import of statement lines (finance.bank_statements.import), a financial write refused while acting; serves nothing.",
  "businesses/[tenant]/billing/invoices/route.ts": "Sedra's own subscription invoices of this business as JSON records (no PDF, no body).",
  "businesses/[tenant]/billing/invoices/[id]/route.ts": "One Sedra subscription invoice record as JSON (no PDF, no body).",
  "businesses/[tenant]/reports/sales/route.ts": "Aggregate sales report JSON (aggregate reads stay available while acting).",
  "businesses/[tenant]/reports/transactions/route.ts": "Order and reservation list behind the aggregate sales report; JSON, not a financial document or party statement.",
  "businesses/[tenant]/reports/marketplace/route.ts": "Aggregate marketplace channel report JSON.",
  "businesses/[tenant]/office/assignments/[id]/report/route.ts": "An AI specialist's assignment report: not a financial document.",
  "businesses/[tenant]/verification/documents/route.ts": "Business verification documents (licence uploads): not financial; verification access is governed by the verification flow.",
  "businesses/[tenant]/verification/documents/[id]/link/route.ts": "Business verification document link: not financial.",
  "admin/verifications/[tenant]/documents/[id]/link/route.ts": "Platform verification review (superAdmin route, never reached with an act-as grant): not financial.",
  "qa/verifications/[tenant]/documents/[id]/link/route.ts": "QA verification link: not financial.",
  "verification-documents/[token]/route.ts": "Token link to a verification document: not financial.",
  "admin/billing/invoices/route.ts": "Platform administration of Sedra's billing (superAdmin routes ignore the act-as grant).",
  "admin/billing/invoices/[id]/refund/route.ts": "Platform billing administration (superAdmin, no act-as).",
  "admin/billing/invoices/[id]/mark-paid/route.ts": "Platform billing administration (superAdmin, no act-as).",
  "admin/billing/invoices/[id]/void/route.ts": "Platform billing administration (superAdmin, no act-as).",
  "admin/billing/invoices/[id]/issue/route.ts": "Platform billing administration (superAdmin, no act-as).",
  "admin/helpdesk/attachments/route.ts": "Helpdesk attachments (platform support), not merchant financial documents.",
  "admin/helpdesk/attachments/[id]/route.ts": "Helpdesk attachments (platform support), not merchant financial documents.",
  "helpdesk/attachments/route.ts": "Helpdesk attachments, not financial documents.",
  "helpdesk/attachments/[id]/route.ts": "Helpdesk attachments, not financial documents.",
  "me/data-export/route.ts": "The signed-in person's own personal-data export (account level, never a business's records).",
}

const routes = walk(API).filter((f) => !/^\/\/ Sedra path alias/.test(fs.readFileSync(f, "utf8")))
const flagged = routes.filter((f) => {
  const src = fs.readFileSync(f, "utf8")
  return NAME_WORDS.test(rel(f)) || CONTENT_WORDS.test(src) || PRODUCERS.test(src)
})

describe("registry guard: no financial download or export without the act-as check", () => {
  it("finds the download routes (the scan itself is alive)", () => {
    const hits = flagged.map(rel)
    for (const must of ["businesses/[tenant]/finance/quotations/[id]/pdf/route.ts", "businesses/[tenant]/finance/invoices/[id]/document/route.ts", "businesses/[tenant]/finance/expenses/[id]/attachment/route.ts", "businesses/[tenant]/payments/records/[id]/attachment/route.ts"]) expect(hits).toContain(must)
  })

  it("every flagged route calls assertDownloadAllowed BEFORE producing the body, or is exempt with a reason", () => {
    const bad: string[] = []
    for (const f of flagged) {
      const r = rel(f)
      const src = fs.readFileSync(f, "utf8")
      if (ROUTE_EXEMPT[r]) { if (ROUTE_EXEMPT[r].length < 15) bad.push(`${r}: exemption needs a reason`); continue }
      const gate = src.indexOf("assertDownloadAllowed(")
      const producer = src.search(PRODUCERS)
      if (gate < 0) bad.push(`${r}: no assertDownloadAllowed (add the check, or exempt it with a reason)`)
      else if (producer >= 0 && gate > producer) bad.push(`${r}: the check runs after the document is produced (first-time issuance would already have happened)`)
    }
    expect(bad).toEqual([])
  })

  it("no stale exemptions: each exempt route exists, is flagged by the scan and does not also call the check", () => {
    const flaggedRel = new Set(flagged.map(rel))
    const stale = Object.keys(ROUTE_EXEMPT).filter((r) => !flaggedRel.has(r) || fs.readFileSync(path.join(API, r), "utf8").includes("assertDownloadAllowed("))
    expect(stale).toEqual([])
  })

  // Capability channel (app invoke, MCP): downloads and exports that are capabilities.
  const CAP_WORDS = /pdf|csv|export|receipt|attachment|statement|ledger|download|document|link|report/i
  const CAP_EXEMPT: Record<string, string> = {
    "inventory.levels.export": "Stock levels CSV: operational, not financial.",
    "finance.erp_report": "Handled per report: only ACT_AS_ALLOWED_REPORTS (aggregates) pass; see the report test below.",
    "finance.sales_report": "Aggregate sales report.",
    "reports.business_overview": "Aggregate report.", "reports.product_performance": "Aggregate report.", "reports.daily_briefing": "Aggregate briefing.",
    "reports.sales_by_channel": "Aggregate report.", "reports.sales_summary": "Aggregate report.", "reports.inventory": "Stock report, not financial.",
    "reports.compare_businesses": "Aggregate comparison.", "bookings.report": "Booking operations report, no financial document.",
    "office.assignment.report": "AI assignment report, not financial.", "website.preview_link": "Website draft preview link.", "website.preview_report": "Read of the website configuration only: previewable pages, device sizes and layout or accessibility findings, plus the sedra.one preview address; no financial data, no party data and no document body.", "campaigns.preview_link": "Campaign preview link.",
    "finance.bank_statements.import": "Write: refused while acting by the finance.* rule.",
    "support.settings.get": "Not a download.",
  }
  const sample: Actor = { type: "user", id: "u", scopes: "*", platformAdmin: false, platformRole: true, context: "merchant", memberships: { ten_a: "manager" }, actingAs: { grantId: "aag_1", tenantId: "ten_a" } } as any

  it("every capability that looks like a download or export is denied while acting, or exempt with a reason", () => {
    const open = (listCapabilities() as any[])
      .filter((c) => c.tenantScoped && CAP_WORDS.test(`${c.name}`))
      .filter((c) => c.action === "read")
      .filter((c) => !actAsBlocksDownload(sample, "ten_a", c, { report: "general_ledger" }) && !CAP_EXEMPT[c.name])
      .map((c) => c.name)
    expect(open).toEqual([])
    const names = new Set((listCapabilities() as any[]).map((c) => c.name))
    for (const n of [...ACT_AS_DENIED_READ_CAPABILITIES, ...Object.keys(CAP_EXEMPT)]) if (n !== "support.settings.get") expect(names.has(n)).toBe(true)
  })

  it("finance.erp_report: only the aggregate allowlist is readable while acting; every other report (party, ledger, statement, document level) is refused", () => {
    const erp = { name: "finance.erp_report" }
    for (const r of FINANCE_REPORTS) expect([r, actAsBlocksDownload(sample, "ten_a", erp, { report: r })]).toEqual([r, !(ACT_AS_ALLOWED_REPORTS as readonly string[]).includes(r)])
    for (const r of ["general_ledger", "customer_statement", "supplier_statement", "receivables", "receivables_ageing", "payables", "customer_profitability", "bank_reconciliation", "payment_plans", "commitments", "customer_payment_behaviour"]) expect(actAsBlocksDownload(sample, "ten_a", erp, { report: r })).toBe(true)
    expect(actAsBlocksDownload(sample, "ten_a", erp, { report: "an_unknown_future_report" })).toBe(true)
    expect(actAsBlocksDownload(sample, "ten_a", erp, undefined)).toBe(true)
    // Not acting: nothing changes.
    expect(actAsBlocksDownload({ ...sample, actingAs: undefined }, "ten_a", erp, { report: "general_ledger" })).toBe(false)
    // Acting in another business does not block this one.
    expect(actAsBlocksDownload(sample, "ten_b", erp, { report: "general_ledger" })).toBe(false)
  })

  it("the download permission is denied while acting, and unchanged (manager default) for everyone else", () => {
    expect(ACT_AS_DENIED_PERMISSIONS).toContain("finance.documents.download")
    const t = { id: "ten_a", settings: {} }
    expect(hasPermission(sample, t, "finance.documents.download")).toBe(false)
    const manager = { ...sample, actingAs: undefined } as Actor
    expect(hasPermission(manager, t, "finance.documents.download")).toBe(true)
    expect(hasPermission({ ...manager, memberships: { ten_a: "viewer" } } as Actor, t, "finance.documents.download")).toBe(false)
  })

  it("assertDownloadAllowed audits the denied attempt (route kind and id only) and refuses with act_as_financial_download", async () => {
    const rows: any[] = []
    const c = { resolve: () => ({ createAuditLogs: async (r: any) => rows.push(r) }) }
    const err: any = await assertDownloadAllowed(c, sample, { id: "ten_a", settings: {} }, "invoice_pdf", "inv_1").then(() => null, (e) => e)
    expect(err.details.reason).toBe("act_as_financial_download")
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ capability: "act_as.download_denied", tenant_id: "ten_a", channel: "act_as" })
    expect(rows[0].input_redacted).toEqual({ kind: "invoice_pdf", resource_id: "inv_1" })
    expect(rows[0].result_summary.act_as_grant).toBe("aag_1")
  })
})
