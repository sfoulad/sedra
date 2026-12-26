import { defineRouteConfig } from "@medusajs/admin-sdk"
import { BuildingStorefront } from "@medusajs/icons"
import { Badge, Button, Checkbox, Container, Heading, Input, Label, Select, StatusBadge, Table, Tabs, Text, toast, usePrompt } from "@medusajs/ui"
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query"
import { useState } from "react"
import { fetchJson } from "../../lib/sdk"
import { formatMoney } from "../../lib/format-money"

// Intl applies each currency's own minor units (BHD 3, JPY 0); unknown or invalid codes are labelled, never thrown (admin/lib/format-money.ts).
const money = formatMoney
// One total per currency, each labelled with its own code; currencies are never combined.
// An incomplete report has null money fields: say so instead of showing a dash or a partial sum.
const incomplete = (sales: any) => sales?.completeness === "incomplete" || sales?.truncated === true
const revenue = (sales: any, fallback?: string) =>
  incomplete(sales) ? "Incomplete, not shown" : sales?.currencies?.length
    ? sales.currencies.map((c: any) => money(c.revenue, c.currency_code)).join(" · ")
    : money(sales?.revenue, sales?.currency_code ?? fallback)

const statusColor = (s: string) => (["success", "executed", "succeeded", "active"].includes(s) ? "green" : ["denied", "failed", "rejected", "revoked"].includes(s) ? "red" : s === "pending" || s === "pending_approval" ? "orange" : "grey") as any

function Overview({ data }: { data: any }) {
  return (
    <div className="flex flex-col gap-4">
      {data.tenants_truncated && <Text size="small">Showing the first {data.tenants_cap} businesses only; the list is incomplete.</Text>}
      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        {data.tenants.map((t: any) => (
          <Container key={t.id} className="flex flex-col gap-2 p-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <span className="inline-block h-3 w-3 rounded-full" style={{ background: t.primary_color ?? "#999" }} />
                <Heading level="h3">{t.name}</Heading>
              </div>
              <StatusBadge color={statusColor(t.status)}>{t.status}</StatusBadge>
            </div>
            <Text size="small" className="text-ui-fg-subtle">{t.handle} · {t.role}</Text>
            <div className="grid grid-cols-2 gap-2 pt-2">
              <Text size="small">Revenue 30d</Text><Text size="small" weight="plus">{revenue(t.sales_30d, t.currency)}</Text>
              <Text size="small">Orders 30d</Text><Text size="small" weight="plus">{incomplete(t.sales_30d) ? "partial" : (t.sales_30d?.orders ?? "–")}</Text>
              <Text size="small">Products</Text><Text size="small" weight="plus">{t.products}</Text>
              <Text size="small">Customers</Text><Text size="small" weight="plus">{t.customers}</Text>
              <Text size="small">Low / out of stock</Text><Text size="small" weight="plus">{t.inventory ? `${t.inventory.low_stock} / ${t.inventory.out_of_stock}` : "–"}</Text>
              <Text size="small">Pending approvals</Text><Text size="small" weight="plus">{t.pending_approvals}</Text>
              <Text size="small">Devices</Text><Text size="small" weight="plus">{t.devices.map((d: any) => `${d.code} (${d.status})`).join(", ") || "–"}</Text>
            </div>
          </Container>
        ))}
      </div>
      <Container className="p-4">
        <Heading level="h3">Platform health</Heading>
        <Text size="small" className="text-ui-fg-subtle">
          Memory {data.health.memory_mb} MB · uptime {Math.round(data.health.uptime_s / 60)} min · worker mode {data.health.worker_mode} · Redis {data.health.redis ? "connected" : "in-memory"}
        </Text>
        <div className="flex flex-wrap gap-2 pt-2">
          {data.jobs.map((j: any) => <Badge key={j.name} color={statusColor(j.status)}>{j.name}: {j.status} ({j.runs} runs)</Badge>)}
        </div>
      </Container>
    </div>
  )
}

function Approvals() {
  const qc = useQueryClient()
  const { data } = useQuery({ queryKey: ["foulad-approvals"], queryFn: () => fetchJson("/admin/foulad/approvals?status=pending") })
  const decide = useMutation({
    mutationFn: ({ id, decision }: { id: string; decision: string }) => fetchJson(`/admin/foulad/approvals/${id}/decide`, { method: "POST", body: { decision } }),
    onSuccess: (r: any) => {
      toast.success(`Approval ${r.status}`)
      qc.invalidateQueries({ queryKey: ["foulad-approvals"] })
      qc.invalidateQueries({ queryKey: ["foulad-overview"] })
    },
    onError: (e: any) => toast.error(e.message),
  })
  const rows = data?.approvals ?? []
  return (
    <Container className="p-0">
      <div className="p-4"><Heading level="h3">Pending approvals</Heading><Text size="small" className="text-ui-fg-subtle">Sensitive operations proposed by AI assistants and integrations. Nothing runs until a human approves.</Text></div>
      <Table>
        <Table.Header><Table.Row><Table.HeaderCell>Requested</Table.HeaderCell><Table.HeaderCell>Capability</Table.HeaderCell><Table.HeaderCell>By</Table.HeaderCell><Table.HeaderCell>Preview</Table.HeaderCell><Table.HeaderCell /></Table.Row></Table.Header>
        <Table.Body>
          {rows.map((a: any) => (
            <Table.Row key={a.id}>
              <Table.Cell>{new Date(a.created_at).toLocaleString("en-BH", { timeZone: "Asia/Bahrain" })}</Table.Cell>
              <Table.Cell>{a.capability}</Table.Cell>
              <Table.Cell>{a.requested_by_id}</Table.Cell>
              <Table.Cell><pre className="max-w-md overflow-auto text-xs">{JSON.stringify(a.preview, null, 1)}</pre>{a.reason ? <Text size="xsmall">Reason: {a.reason}</Text> : null}</Table.Cell>
              <Table.Cell>
                <div className="flex gap-2">
                  <Button size="small" onClick={() => decide.mutate({ id: a.id, decision: "approve" })} isLoading={decide.isPending}>Approve</Button>
                  <Button size="small" variant="danger" onClick={() => decide.mutate({ id: a.id, decision: "reject" })}>Reject</Button>
                </div>
              </Table.Cell>
            </Table.Row>
          ))}
          {!rows.length ? <Table.Row><Table.Cell>No pending approvals.</Table.Cell></Table.Row> : null}
        </Table.Body>
      </Table>
    </Container>
  )
}

function Credentials({ tenants, mcp }: { tenants: any[]; mcp: any }) {
  const qc = useQueryClient()
  const { data } = useQuery({ queryKey: ["foulad-clients"], queryFn: () => fetchJson("/admin/foulad/api-clients") })
  const [name, setName] = useState("Claude")
  const [preset, setPreset] = useState("read_only")
  const [tenant, setTenant] = useState(tenants[0]?.handle ?? "")
  const [role, setRole] = useState("viewer")
  const [issued, setIssued] = useState<string | null>(null)
  const create = useMutation({
    mutationFn: () => fetchJson("/admin/foulad/api-clients", { method: "POST", body: { name, preset, tenants: [{ tenant, role }] } }),
    onSuccess: (r: any) => { setIssued(r.token); qc.invalidateQueries({ queryKey: ["foulad-clients"] }) },
    onError: (e: any) => toast.error(e.message),
  })
  const revoke = useMutation({
    mutationFn: (id: string) => fetchJson(`/admin/foulad/api-clients/${id}/revoke`, { method: "POST" }),
    onSuccess: () => { toast.success("Revoked"); qc.invalidateQueries({ queryKey: ["foulad-clients"] }) },
  })
  return (
    <div className="flex flex-col gap-4">
      <Container className="flex flex-col gap-3 p-4">
        <Heading level="h3">Connect an AI assistant (MCP)</Heading>
        <Text size="small" className="text-ui-fg-subtle">MCP endpoint: <code>{mcp.endpoint ?? "not configured"}</code>. Issue a credential, then paste it when your AI client opens the Sedra authorization page (or send it as a Bearer token).</Text>
        <div className="grid grid-cols-1 gap-3 md:grid-cols-4">
          <div><Label>Name</Label><Input value={name} onChange={(e) => setName(e.target.value)} /></div>
          <div><Label>Permissions</Label>
            <Select value={preset} onValueChange={setPreset}><Select.Trigger><Select.Value /></Select.Trigger><Select.Content>
              <Select.Item value="read_only">Read only</Select.Item><Select.Item value="operator">Operator (no payments)</Select.Item>
            </Select.Content></Select>
          </div>
          <div><Label>Business</Label>
            <Select value={tenant} onValueChange={setTenant}><Select.Trigger><Select.Value /></Select.Trigger><Select.Content>
              {tenants.map((t) => <Select.Item key={t.handle} value={t.handle}>{t.name}</Select.Item>)}
            </Select.Content></Select>
          </div>
          <div><Label>Role</Label>
            <Select value={role} onValueChange={setRole}><Select.Trigger><Select.Value /></Select.Trigger><Select.Content>
              {["viewer", "operator", "manager"].map((r) => <Select.Item key={r} value={r}>{r}</Select.Item>)}
            </Select.Content></Select>
          </div>
        </div>
        <div><Button onClick={() => create.mutate()} isLoading={create.isPending}>Issue credential</Button></div>
        {issued ? <div className="rounded-md border p-3"><Text size="small" weight="plus">Copy now; it will not be shown again:</Text><code className="break-all text-xs">{issued}</code></div> : null}
      </Container>
      <Container className="p-0">
        <Table>
          <Table.Header><Table.Row><Table.HeaderCell>Name</Table.HeaderCell><Table.HeaderCell>Businesses</Table.HeaderCell><Table.HeaderCell>Scopes</Table.HeaderCell><Table.HeaderCell>Last used</Table.HeaderCell><Table.HeaderCell>Status</Table.HeaderCell><Table.HeaderCell /></Table.Row></Table.Header>
          <Table.Body>
            {(data?.api_clients ?? []).map((c: any) => (
              <Table.Row key={c.id}>
                <Table.Cell>{c.name}</Table.Cell>
                <Table.Cell>{c.tenants.map((t: any) => `${t.tenant_id.slice(-6)}:${t.role}`).join(", ")}</Table.Cell>
                <Table.Cell><Text size="xsmall">{c.scopes.length} scopes</Text></Table.Cell>
                <Table.Cell>{c.last_used_at ? new Date(c.last_used_at).toLocaleString("en-BH", { timeZone: "Asia/Bahrain" }) : "never"}</Table.Cell>
                <Table.Cell><StatusBadge color={statusColor(c.status)}>{c.status}</StatusBadge></Table.Cell>
                <Table.Cell>{c.status === "active" ? <Button size="small" variant="danger" onClick={() => revoke.mutate(c.id)}>Revoke</Button> : null}</Table.Cell>
              </Table.Row>
            ))}
          </Table.Body>
        </Table>
      </Container>
    </div>
  )
}

function Audit() {
  const { data } = useQuery({ queryKey: ["foulad-audit"], queryFn: () => fetchJson("/admin/foulad/audit?limit=100") })
  return (
    <Container className="p-0">
      <Table>
        <Table.Header><Table.Row><Table.HeaderCell>Time (Bahrain)</Table.HeaderCell><Table.HeaderCell>Actor</Table.HeaderCell><Table.HeaderCell>Channel</Table.HeaderCell><Table.HeaderCell>Capability</Table.HeaderCell><Table.HeaderCell>Status</Table.HeaderCell><Table.HeaderCell>Detail</Table.HeaderCell></Table.Row></Table.Header>
        <Table.Body>
          {(data?.audit_logs ?? []).map((a: any) => (
            <Table.Row key={a.id}>
              <Table.Cell>{new Date(a.created_at).toLocaleString("en-BH", { timeZone: "Asia/Bahrain" })}</Table.Cell>
              <Table.Cell>{a.actor_type}:{a.actor_id.slice(-8)}</Table.Cell>
              <Table.Cell>{a.channel}</Table.Cell>
              <Table.Cell>{a.capability}</Table.Cell>
              <Table.Cell><StatusBadge color={statusColor(a.status)}>{a.status}</StatusBadge></Table.Cell>
              <Table.Cell><Text size="xsmall">{a.error ?? `${a.duration_ms} ms`}</Text></Table.Cell>
            </Table.Row>
          ))}
        </Table.Body>
      </Table>
    </Container>
  )
}

const outcomeColor = (o: string) => (o === "created" ? "green" : o === "would_create" ? "blue" : o === "skipped" ? "orange" : "grey") as any

/** Guest checkout audit (transition tool): production businesses whose stored guest_checkout setting is still true. Read-only; platform administrators only (server-checked). */
function GuestCheckout() {
  const { data, error, isLoading } = useQuery({ queryKey: ["foulad-guest-checkout-audit"], queryFn: () => fetchJson("/admin/foulad/checkout/guest-audit"), retry: false })
  if (isLoading) return <Text size="small">Loading…</Text>
  if (error) return <Text size="small" className="text-ui-fg-error">{(error as any).message}</Text>
  const d: any = data ?? {}
  return (
    <div className="flex flex-col gap-4">
      <Container className="flex flex-col gap-2 p-4">
        <Heading level="h2">Guest checkout audit</Heading>
        <Text size="small" className="text-ui-fg-subtle">Guest checkout is prohibited on all of Sedra (owner decision 2026-12-04). These production businesses still have an old stored setting that allows guests: customer authentication v2 ignores it (they require sign-in like every other business), and only while the flag is off do they still allow guests. QA and test businesses are excluded. Read-only.</Text>
        <Text size="small">{d.count ?? 0} of {d.checked ?? 0} production businesses still store an allow-guests setting · {d.sign_in_required_explicitly ?? 0} require sign-in explicitly · {d.platform_default ?? 0} follow the platform default · v2: {d.customer_auth_v2 ?? "–"} · generated {d.generated_at ? new Date(d.generated_at).toLocaleString() : "–"}</Text>
        {d.truncated ? <Text size="small" className="text-ui-fg-error">More businesses exist than one read covers; this list is incomplete.</Text> : null}
      </Container>
      <Container className="p-0">
        <Table>
          <Table.Header><Table.Row><Table.HeaderCell>Business</Table.HeaderCell><Table.HeaderCell>Handle</Table.HeaderCell><Table.HeaderCell>Status</Table.HeaderCell></Table.Row></Table.Header>
          <Table.Body>
            {(d.businesses ?? []).length ? (d.businesses ?? []).map((b: any) => (
              <Table.Row key={b.id}><Table.Cell>{b.name ?? b.handle}</Table.Cell><Table.Cell>{b.handle}</Table.Cell><Table.Cell>{b.status}</Table.Cell></Table.Row>
            )) : <Table.Row><Table.Cell>No production business still stores an allow-guests setting.</Table.Cell><Table.Cell /><Table.Cell /></Table.Row>}
          </Table.Body>
        </Table>
      </Container>
    </div>
  )
}

/** Workforce default skills: preview, then apply, for the chosen businesses. Platform administrators only (server-checked). */
function Workforce({ tenants }: { tenants: any[] }) {
  const prompt = usePrompt()
  const [picked, setPicked] = useState<string[]>([])
  const [previewed, setPreviewed] = useState<string | null>(null)
  const [result, setResult] = useState<any>(null)
  const { data: defaults } = useQuery({ queryKey: ["foulad-workforce-defaults"], queryFn: () => fetchJson("/admin/foulad/workforce/defaults") })
  const key = [...picked].sort().join(",")
  const run = useMutation({
    mutationFn: (mode: "preview" | "apply") => fetchJson("/admin/foulad/workforce/defaults", { method: "POST", body: { mode, handles: [...picked].sort() } }),
    onSuccess: (r: any, mode) => { setResult(r); if (mode === "preview") setPreviewed(key); else { setPreviewed(null); toast.success(`Applied: ${r.totals?.created ?? 0} skills turned on, ${r.totals?.kept ?? 0} kept as they were`) } },
    onError: (e: any) => toast.error(e.message),
  })
  const toggle = (h: string) => { setPicked((p) => (p.includes(h) ? p.filter((x) => x !== h) : [...p, h])); setResult(null) }
  const apply = async () => {
    if (await prompt({ title: "Apply workforce defaults?", description: `Turns on the ${defaults?.skills?.filter((s: any) => s.default !== "off").length ?? ""} safe default skills for ${picked.length} business(es). Settings a manager already chose are kept. This is recorded in the audit log.`, confirmText: "Apply", cancelText: "Cancel" })) run.mutate("apply")
  }
  return (
    <div className="flex flex-col gap-4">
      <Container className="flex flex-col gap-3 p-4">
        <Heading level="h2">Workforce default skills</Heading>
        <Text size="small" className="text-ui-fg-subtle">Version {defaults?.version ?? "–"}. Preview first: it changes nothing. Apply only adds missing settings; a skill a manager already turned on or off stays as it is, and sensitive actions keep their approvals.</Text>
        <div className="grid grid-cols-1 gap-2 md:grid-cols-2">
          {tenants.map((t) => (
            <label key={t.handle} className="flex items-center gap-2"><Checkbox checked={picked.includes(t.handle)} onCheckedChange={() => toggle(t.handle)} /><Text size="small">{t.name} <span className="text-ui-fg-subtle">({t.handle})</span></Text></label>
          ))}
        </div>
        <div className="flex gap-2">
          <Button variant="secondary" disabled={!picked.length} isLoading={run.isPending && run.variables === "preview"} onClick={() => run.mutate("preview")}>Preview</Button>
          <Button disabled={!picked.length || previewed !== key} isLoading={run.isPending && run.variables === "apply"} onClick={apply}>Apply</Button>
        </div>
        {picked.length && previewed !== key ? <Text size="xsmall" className="text-ui-fg-subtle">Preview this selection to enable Apply.</Text> : null}
      </Container>
      {result ? (
        <Container className="p-0">
          {result.skipped ? <Text className="p-4">Nothing done: {result.skipped}.</Text> : null}
          {result.not_found?.length ? <Text className="p-4">Not found: {result.not_found.join(", ")}</Text> : null}
          <Table>
            <Table.Header><Table.Row><Table.HeaderCell>Business</Table.HeaderCell><Table.HeaderCell>Skill</Table.HeaderCell><Table.HeaderCell>Result ({result.mode})</Table.HeaderCell></Table.Row></Table.Header>
            <Table.Body>
              {(result.businesses ?? []).flatMap((b: any) => b.skills.map((s: any) => (
                <Table.Row key={`${b.handle}:${s.skill_key}`}>
                  <Table.Cell>{b.handle}</Table.Cell><Table.Cell>{s.skill_key}</Table.Cell>
                  <Table.Cell><StatusBadge color={outcomeColor(s.outcome)}>{s.outcome === "would_create" ? "will turn on" : s.outcome === "created" ? "turned on" : s.outcome === "kept" ? "kept (already set)" : `skipped${s.reason ? `: ${s.reason}` : ""}`}</StatusBadge></Table.Cell>
                </Table.Row>
              )))}
            </Table.Body>
          </Table>
        </Container>
      ) : null}
    </div>
  )
}

const SedraPage = () => {
  const { data, isLoading, error } = useQuery({ queryKey: ["foulad-overview"], queryFn: () => fetchJson("/admin/foulad/overview"), refetchInterval: 60_000 })
  return (
    <div className="flex flex-col gap-4">
      <Container className="p-4">
        <Heading level="h1">Sedra</Heading>
        <Text className="text-ui-fg-subtle">Businesses, AI operators, approvals and audit across Sedra.</Text>
      </Container>
      {isLoading ? <Text>Loading…</Text> : error ? <Text>{(error as any).message}</Text> : (
        <Tabs defaultValue="overview">
          <Tabs.List><Tabs.Trigger value="overview">Businesses</Tabs.Trigger><Tabs.Trigger value="approvals">Approvals</Tabs.Trigger><Tabs.Trigger value="ai">AI assistants</Tabs.Trigger><Tabs.Trigger value="workforce">Workforce</Tabs.Trigger><Tabs.Trigger value="guest-checkout">Guest checkout</Tabs.Trigger><Tabs.Trigger value="audit">Audit log</Tabs.Trigger></Tabs.List>
          <div className="pt-4">
            <Tabs.Content value="overview"><Overview data={data} /></Tabs.Content>
            <Tabs.Content value="approvals"><Approvals /></Tabs.Content>
            <Tabs.Content value="ai"><Credentials tenants={data.tenants} mcp={data.mcp} /></Tabs.Content>
            <Tabs.Content value="workforce"><Workforce tenants={data.tenants} /></Tabs.Content>
            <Tabs.Content value="guest-checkout"><GuestCheckout /></Tabs.Content>
            <Tabs.Content value="audit"><Audit /></Tabs.Content>
          </div>
        </Tabs>
      )}
    </div>
  )
}

export const config = defineRouteConfig({ label: "Sedra", icon: BuildingStorefront })

export default SedraPage
