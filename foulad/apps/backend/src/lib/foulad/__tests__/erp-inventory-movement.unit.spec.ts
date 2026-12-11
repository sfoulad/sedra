import {
  INVENTORY_EMITTER_ENV, MovementConflict, PROVISIONAL_WIRE_TYPES, inventoryEmitterEnabled, movementActor, movementId, recordAdjustment, recordFulfilment,
  recordFulfilmentCanceled, recordMovement, recordReturnReceived, reverseMovement, reversalMovementId, wireTypeOf,
} from "../erp/inventory-movement"

/** A container that fails the test if anything is resolved from it: proves the flag-off path touches nothing. */
const exploding = { resolve: () => { throw new Error("container touched") } }
const ON = { [INVENTORY_EMITTER_ENV]: "1" } as NodeJS.ProcessEnv

describe("inventory movement ledger (pure parts)", () => {
  it("is off unless the flag is explicitly on", () => {
    expect(inventoryEmitterEnabled({})).toBe(false)
    expect(inventoryEmitterEnabled({ [INVENTORY_EMITTER_ENV]: "0" })).toBe(false)
    expect(inventoryEmitterEnabled({ [INVENTORY_EMITTER_ENV]: "" })).toBe(false)
    for (const v of ["1", "true", "ON", "yes"]) expect(inventoryEmitterEnabled({ [INVENTORY_EMITTER_ENV]: v })).toBe(true)
  })

  it("flag off: every entry point returns before touching the container", async () => {
    const off = {} as NodeJS.ProcessEnv
    expect(await recordMovement(exploding, { tenantId: "t", movementId: "mv_x_00000001", type: "adjustment", reason: "other", sourceRef: "s", inventoryItemId: "i", locationId: "l", quantity: 1 }, off)).toEqual({ status: "disabled" })
    expect(await recordAdjustment(exploding, { tenantId: "t", inventoryItemId: "i", locationId: "l", before: 1, after: 2, key: "k" }, off)).toEqual({ status: "disabled" })
    expect(await recordFulfilment(exploding, "o", "f", off)).toMatchObject({ created: 0, skipped: "disabled" })
    expect(await recordFulfilmentCanceled(exploding, "o", "f", off)).toMatchObject({ reversed: 0, skipped: "disabled" })
    expect(await recordReturnReceived(exploding, "o", "r", off)).toMatchObject({ created: 0, skipped: "disabled" })
    expect(await reverseMovement(exploding, { reverses: null }, undefined, off)).toEqual({ status: "disabled" })
  })

  it("rejects a zero or fractional quantity and a bad id before any database work", async () => {
    const base = { tenantId: "t", movementId: "mv_x_00000001", type: "adjustment" as const, reason: "other" as const, sourceRef: "s", inventoryItemId: "i", locationId: "l", quantity: 1 }
    await expect(recordMovement(exploding, { ...base, quantity: 0 }, { ...ON, SEDRA_DISABLE_ERP_SYNC: "" })).rejects.toThrow(MovementConflict)
    await expect(recordMovement(exploding, { ...base, quantity: 1.5 }, { ...ON, SEDRA_DISABLE_ERP_SYNC: "" })).rejects.toThrow(MovementConflict)
    await expect(recordMovement(exploding, { ...base, movementId: "bad id" }, { ...ON, SEDRA_DISABLE_ERP_SYNC: "" })).rejects.toThrow(MovementConflict)
  })

  it("an unchanged level records nothing", async () => {
    expect(await recordAdjustment(exploding, { tenantId: "t", inventoryItemId: "i", locationId: "l", before: 4, after: 4, key: "k" }, ON)).toEqual({ status: "skipped", reason: "unchanged" })
  })

  it("movement ids are deterministic, bounded to 96 characters and distinct per input", () => {
    expect(movementId("mv_ful", "ful_1", "iitem_1", "sloc_1")).toBe("mv_ful_ful_1_iitem_1_sloc_1")
    const long = movementId("mv_ful", "f".repeat(60), "i".repeat(40), "l".repeat(40))
    expect(long.length).toBeLessThanOrEqual(96)
    expect(long).toBe(movementId("mv_ful", "f".repeat(60), "i".repeat(40), "l".repeat(40)))
    expect(long).not.toBe(movementId("mv_ful", "f".repeat(60), "i".repeat(40), "m".repeat(40)))
    expect(reversalMovementId("mv_a_00000001")).toBe("rev_mv_a_00000001")
    expect(reversalMovementId("x".repeat(95)).length).toBeLessThanOrEqual(96)
  })

  it("wire names are the provisional constants in one place", () => {
    expect(PROVISIONAL_WIRE_TYPES).toEqual({ sale: "order.fulfilled", other: "inventory.movement" })
    expect(wireTypeOf("sale")).toBe("order.fulfilled")
    expect(["adjustment", "return", "opening"].map((t) => wireTypeOf(t as any))).toEqual(["inventory.movement", "inventory.movement", "inventory.movement"])
  })

  it("maps capability actors to movement actors", () => {
    expect(movementActor({ type: "user", id: "u1" })).toEqual({ type: "user", id: "u1" })
    expect(movementActor({ type: "api_client", id: "k1" })).toEqual({ type: "ai", id: "k1" })
    expect(movementActor(undefined)).toEqual({ type: "system", id: null })
  })
})
