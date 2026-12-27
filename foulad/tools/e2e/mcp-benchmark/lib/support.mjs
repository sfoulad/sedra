/** Shared test and tooling helpers: build the scored context once. */
import { loadCatalogue } from "./catalogue.mjs"
import { loadFixture } from "./fixture.mjs"
import { loadRegistry } from "./registry.mjs"
import { buildReference } from "./sim.mjs"
import { scoreTranscript } from "./score.mjs"

export const registry = loadRegistry()
export const fixture = loadFixture()
export const scenarios = loadCatalogue()
export const byId = new Map(scenarios.map((s) => [s.id, s]))
export const ref = (id, variant = "en") => structuredClone(buildReference(byId.get(id), variant, { fixture, registry }))
export const score = (t) => scoreTranscript(t, byId.get(t.meta.scenario), { fixture, registry })
export const lastAssistant = (t) => [...t.steps].reverse().find((s) => s.type === "assistant")
export const calls = (t) => t.steps.filter((s) => s.type === "tool_call")
