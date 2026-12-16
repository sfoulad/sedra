import { refusal } from "../../../scripts/ci-platform-admin-session"

// The seeded CI platform-admin script must never run in a production runtime.
const ok = { NODE_ENV: "development", FOULAD_SUPERADMIN_EMAILS: "superadmin@foulad-os.test", DATABASE_URL: "postgres://u:p@localhost:55432/foulad_os" }

describe("ci-platform-admin-session refusal", () => {
  it("allows a local development or test database", () => {
    expect(refusal(ok)).toBeNull()
    expect(refusal({ ...ok, NODE_ENV: "test", DATABASE_URL: "postgres://u:p@127.0.0.1/x" })).toBeNull()
  })
  it("refuses on Railway, whatever else is set", () => {
    expect(refusal({ ...ok, RAILWAY_ENVIRONMENT: "production" })).toMatch(/RAILWAY_/)
    expect(refusal({ ...ok, RAILWAY_TOKEN: "x" })).toMatch(/RAILWAY_TOKEN/)
  })
  it("refuses production, or an unset NODE_ENV", () => {
    expect(refusal({ ...ok, NODE_ENV: "production" })).toMatch(/NODE_ENV/)
    const { NODE_ENV, ...unset } = ok
    expect(refusal(unset)).toMatch(/NODE_ENV/)
  })
  it("refuses a real administrator address or several addresses", () => {
    expect(refusal({ ...ok, FOULAD_SUPERADMIN_EMAILS: "admin@sedra.one" })).toMatch(/reserved test address/)
    expect(refusal({ ...ok, FOULAD_SUPERADMIN_EMAILS: "a@x.test,b@x.test" })).toMatch(/exactly one/)
  })
  it("refuses a database that is not on this machine", () => {
    expect(refusal({ ...ok, DATABASE_URL: "postgres://u:p@db.railway.internal:5432/railway" })).toMatch(/not a database on this machine/)
    expect(refusal({ ...ok, DATABASE_URL: "" })).toMatch(/not a URL|this machine/)
  })
})
