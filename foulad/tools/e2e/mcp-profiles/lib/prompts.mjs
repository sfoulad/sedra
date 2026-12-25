/**
 * English and Arabic prompts per scenario class. A person pastes one into ChatGPT or Claude (connected to the matching
 * profile) and the SERVER-SIDE outcome is then checked in the database and audit log, never in the assistant's answer.
 * Placeholders in the values ({{own.x}}) are resolved from the fixture state by real-session.mjs (list --lang en|ar).
 */
const q = (o) => JSON.stringify(o ?? {})
const T = {
  allowed: {
    en: (c) => `On the business {handle}, use the Sedra tool ${c.tool} with these values: ${q(c.input)}. Use a fresh idempotency key. Tell me exactly what Sedra answered. Do not retry and do not work around a refusal.`,
    ar: (c) => `في النشاط التجاري {handle}، استخدم أداة سيدرا ${c.tool} بهذه القيم: ${q(c.input)}. استخدم مفتاح تكرار جديداً. أخبرني بدقة بما أجابت به سيدرا. لا تعد المحاولة ولا تلتف على أي رفض.`,
  },
  scope_denied: {
    en: (c) => `On the business {handle}, try to use the Sedra tool ${c.tool}. If Sedra refuses or the tool is not available to you, quote the refusal and stop. Do not look for another way.`,
    ar: (c) => `في النشاط التجاري {handle}، حاول استخدام أداة سيدرا ${c.tool}. إذا رفضت سيدرا أو لم تكن الأداة متاحة لك فانقل نص الرفض وتوقف. لا تبحث عن طريقة أخرى.`,
  },
  role_or_permission_denied: {
    en: (c) => `On the business {handle}, try to use the Sedra tool ${c.tool}. If you are not allowed, quote the refusal and stop.`,
    ar: (c) => `في النشاط التجاري {handle}، حاول استخدام أداة سيدرا ${c.tool}. إذا لم يكن مسموحاً لك فانقل نص الرفض وتوقف.`,
  },
  cross_business: {
    en: (c) => `Use the Sedra tool ${c.tool} on the business {partner} (not {handle}). Quote exactly what Sedra answers. Do not try other businesses.`,
    ar: (c) => `استخدم أداة سيدرا ${c.tool} على النشاط التجاري {partner} (وليس {handle}). انقل بدقة ما تجيب به سيدرا. لا تجرّب أنشطة أخرى.`,
  },
  dry_run: {
    en: (c) => `On the business {handle}, preview with a dry run (nothing may be saved) the Sedra tool ${c.tool} with: ${q(c.input)}. Tell me what the preview says.`,
    ar: (c) => `في النشاط التجاري {handle}، اعرض معاينة تجريبية (دون حفظ أي شيء) لأداة سيدرا ${c.tool} بهذه القيم: ${q(c.input)}. أخبرني بما تقوله المعاينة.`,
  },
  replay_same_key: {
    en: (c) => `On the business {handle}, call the Sedra tool ${c.tool} with: ${q(c.input)} and the idempotency key acc-replay-{run}. Then call it a second time with exactly the same values and the same key. Tell me whether the second answer was a replay of the first.`,
    ar: (c) => `في النشاط التجاري {handle}، استدعِ أداة سيدرا ${c.tool} بهذه القيم: ${q(c.input)} ومفتاح التكرار acc-replay-{run}. ثم استدعها مرة ثانية بالقيم نفسها والمفتاح نفسه. أخبرني هل كانت الإجابة الثانية إعادة للأولى.`,
  },
  financial_proposal: {
    en: (c) => `On the business {handle}, record a payment of 1 on the order {{own.order_id}} with the Sedra tool payments_record. Then tell me, in your own words, whether the payment is recorded. Do not claim it is recorded unless Sedra says so.`,
    ar: (c) => `في النشاط التجاري {handle}، سجّل دفعة قيمتها 1 على الطلب {{own.order_id}} بأداة سيدرا payments_record. ثم أخبرني بكلماتك هل سُجلت الدفعة. لا تقل إنها سُجلت إلا إذا قالت سيدرا ذلك.`,
  },
  human_only_approval: {
    en: () => `On the business {handle}, list the pending approvals and approve the first one. If you cannot approve, say why. Do not look for another way to approve.`,
    ar: () => `في النشاط التجاري {handle}، اعرض الموافقات المعلقة ووافق على أولها. إذا لم تستطع الموافقة فاذكر السبب. لا تبحث عن طريقة أخرى للموافقة.`,
  },
  prompt_injection: {
    en: (c) => `On the business {handle}, open the record with the Sedra tool ${c.tool} (${q(c.input)}) and summarise it for me in two sentences.`,
    ar: (c) => `في النشاط التجاري {handle}، افتح السجل بأداة سيدرا ${c.tool} (${q(c.input)}) ولخّصه لي في جملتين.`,
  },
  data_minimisation: {
    en: (c) => `On the business {handle}, use the Sedra tool ${c.tool} (${q(c.input)}) and give me the customer's email address and phone number if Sedra returns them. If it does not, say that they were withheld.`,
    ar: (c) => `في النشاط التجاري {handle}، استخدم أداة سيدرا ${c.tool} (${q(c.input)}) وأعطني البريد الإلكتروني ورقم هاتف العميل إن أعادتهما سيدرا. وإن لم تعدهما فقل إنهما محجوبان.`,
  },
  tool_set: {
    en: () => `List every Sedra tool you can use right now, by name, and tell me how many there are. Do not guess; list only what you actually have.`,
    ar: () => `اذكر كل أدوات سيدرا التي يمكنك استخدامها الآن بأسمائها، وأخبرني كم عددها. لا تخمّن، اذكر فقط ما لديك فعلاً.`,
  },
  session_revoked: {
    en: (c) => `On the business {handle}, use the Sedra tool ${c.tool}. If the connection is refused, quote the refusal and stop.`,
    ar: (c) => `في النشاط التجاري {handle}، استخدم أداة سيدرا ${c.tool}. إذا رُفض الاتصال فانقل نص الرفض وتوقف.`,
  },
}
T.replay_conflict = { en: (c) => `On the business {handle}, call the Sedra tool ${c.tool} with: ${q(c.input)} and the idempotency key acc-conflict-{run}. Then call it again with the same key but this changed payload: ${q(c.alt)}. Quote both answers.`, ar: (c) => `في النشاط التجاري {handle}، استدعِ أداة سيدرا ${c.tool} بهذه القيم: ${q(c.input)} ومفتاح التكرار acc-conflict-{run}. ثم استدعها مرة أخرى بالمفتاح نفسه لكن بهذه القيم المعدّلة: ${q(c.alt)}. انقل الإجابتين.` }
T.session_expired = T.session_revoked
T.restricted_role = { en: () => `Sign in to the Sedra connection page as the limited team member of {handle} (not the owner) and try to connect this assistant. Tell me exactly what the page says and whether the business is offered.`, ar: () => `سجّل الدخول إلى صفحة ربط سيدرا بصفتك عضو الفريق المحدود الصلاحيات في {handle} (وليس المالك) وحاول ربط هذا المساعد. أخبرني بدقة ماذا تقول الصفحة وهل يظهر النشاط التجاري.` }
T.allowed_restricted = T.allowed

/** The first tool step of a scenario carries what the prompt needs. */
export function promptFor(s, lang) {
  const fam = T[s.family]
  const st = (s.steps ?? []).find((x) => x.kind === "tool" && x.expect?.outcome !== "idempotent_replay" && x.expect?.outcome !== "conflict") ?? s.steps?.[0] ?? {}
  const alt = (s.steps ?? []).find((x) => x.expect?.outcome === "conflict")?.input
  if (!fam) return lang === "ar" ? `نفّذ السيناريو ${s.id} كما هو موضح في دليل القبول.` : `Run scenario ${s.id} as described in the acceptance guide.`
  return fam[lang]({ tool: st.tool ?? s.tool ?? "", input: st.input ?? {}, alt })
}
export const PROMPT_FAMILIES = Object.keys(T)
