import { expect, test } from "bun:test"
import { readStudioGoUsage } from "../src/studio-go"

const meter = (percent: number, status = "ok") => ({ percent, status, resetsAt: "2026-12-01T00:00:00.000Z" })

test("requests the documented Go endpoint without redirects and uses the actual three meters", async () => {
  const result = await readStudioGoUsage("local-test-secret", async (url, options) => {
    expect(url).toBe("https://opencode.ai/inference/go/v1/usage")
    expect(options.redirect).toBe("error")
    expect(new Headers(options.headers).get("Authorization")).toBe("Bearer local-test-secret")
    return Response.json({ usage: { rolling: meter(0), weekly: meter(100, "rate-limited"), monthly: meter(42) } })
  })
  expect(result).toEqual({
    rolling: { percent: 0, limited: false, resetsAt: 1796083200000 },
    weekly: { percent: 100, limited: true, resetsAt: 1796083200000 },
    monthly: { percent: 42, limited: false, resetsAt: 1796083200000 },
  })
})

test.each([401, 403, 429, 503])("distinguishes Go usage HTTP %s from a successful meter", async (status) => {
  await expect(readStudioGoUsage("test", async () => new Response("", { status }))).rejects.toThrow(String(status))
})

test("rejects a missing or invalid meter rather than treating it as unused", async () => {
  await expect(readStudioGoUsage("test", async () => Response.json({ usage: { rolling: meter(120) } }))).rejects.toThrow()
})
