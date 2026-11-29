import { expect, test } from "bun:test"
import { openStudioDpapi } from "../src/studio-dpapi"

test.skipIf(process.platform !== "win32" || process.arch !== "x64")("Studio credentials round-trip through Windows DPAPI", async () => {
  const vault = await openStudioDpapi()
  const input = JSON.stringify({ type: "key", key: "local-test-provider-key-ключ" })
  const protectedValue = vault.protect(input)

  expect(protectedValue).not.toContain(input)
  expect(Buffer.from(protectedValue, "base64").includes(Buffer.from("local-test-provider-key"))).toBe(false)
  expect(vault.unprotect(protectedValue)).toBe(input)
  expect(() => vault.unprotect("invalid")).toThrow()
})
