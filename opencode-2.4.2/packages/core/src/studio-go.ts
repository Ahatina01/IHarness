import { Schema } from "effect"

const meter = Schema.Struct({
  status: Schema.Literals(["ok", "rate-limited"]),
  percent: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 })),
  resetsAt: Schema.DateFromString,
})
const readBody = Schema.decodeUnknownSync(Schema.Struct({
  usage: Schema.Struct({ rolling: meter, weekly: meter, monthly: meter }),
}))

export async function readStudioGoUsage(
  key: string,
  request: (url: string, options: RequestInit) => Promise<Response> = fetch,
  signal?: AbortSignal,
) {
  const deadline = AbortSignal.timeout(15000)
  const response = await request("https://opencode.ai/inference/go/v1/usage", {
    headers: { Accept: "application/json", Authorization: `Bearer ${key}` },
    method: "GET",
    redirect: "error",
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
  })
  if (!response.ok) throw new Error(`OpenCode Go usage API returned HTTP ${response.status}.`)
  const { usage } = readBody(await response.json())
  const convert = (value: typeof meter.Type) => {
    const resetsAt = value.resetsAt.getTime()
    if (!Number.isFinite(resetsAt)) throw new Error("The OpenCode Go reset time is unavailable.")
    return { percent: value.percent, limited: value.status === "rate-limited", resetsAt }
  }
  return { rolling: convert(usage.rolling), weekly: convert(usage.weekly), monthly: convert(usage.monthly) }
}
