import { createHash } from "node:crypto"
import { createWriteStream } from "node:fs"
import { mkdir } from "node:fs/promises"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import { studioGitBranch, studioGitHubCredential, studioGitHubURL } from "./studio-git.js"

const use = "Use a supported GitHub Actions operation: gh workflow list, gh workflow run <workflow> --ref <branch>, gh run list, gh run view <run-id>, gh run view <run-id> --job <job-id> --log, or gh run download <run-id> --name <artifact>."
const idPattern = /^[1-9][0-9]{0,15}$/
const namePattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/
const maxArtifact = 256 * 1024 * 1024
const maxLog = 176 * 1024

type StudioAction =
  | { type: "workflows" | "runs" }
  | { type: "dispatch"; workflow: string; ref: string }
  | { type: "view"; run: string }
  | { type: "log"; run: string; job: string }
  | { type: "artifact"; run: string; name: string }

export function parseStudioGitHubAction(command: string): StudioAction | undefined {
  if (!/^[ \t]*gh(?:\.exe)?(?:\s|$)/i.test(command)) return
  if (/[\r\n]/.test(command)) throw new Error(use)
  const [, group, verb, item, option, value, flag, ...extra] = command.trim().split(/[ \t]+/)
  if (extra.length) throw new Error(use)
  if (!item && verb === "list") {
    if (group === "workflow") return { type: "workflows" }
    if (group === "run") return { type: "runs" }
  }
  if (group === "workflow" && verb === "run" && item && /^(?:[1-9][0-9]{0,15}|[A-Za-z0-9][A-Za-z0-9._-]{0,95}\.ya?ml)$/.test(item) &&
      option === "--ref" && value && !flag) {
    try { return { type: "dispatch", workflow: item, ref: studioGitBranch(value) } } catch { throw new Error(use) }
  }
  if (group === "run" && item && idPattern.test(item)) {
    if (verb === "view" && !option) return { type: "view", run: item }
    if (verb === "view" && option === "--job" && value && idPattern.test(value) && flag === "--log")
      return { type: "log", run: item, job: value }
    if (verb === "download" && option === "--name" && value && namePattern.test(value) && !flag)
      return { type: "artifact", run: item, name: value }
  }
  throw new Error(use)
}

export function studioActionDownloadURL(raw: string) {
  const url = URL.parse(raw)
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port || url.hash ||
      !/^[a-z0-9-]+\.(?:blob\.core\.windows\.net|actions\.githubusercontent\.com)$/.test(url.hostname))
    throw new Error("GitHub Actions returned an unsupported download location.")
  return url
}

async function request(url: URL, options: RequestInit) {
  try {
    return await fetch(url, { ...options, redirect: "manual" })
  } catch {
    // A download URL may contain a short-lived authorization signature.
    throw new Error("The GitHub Actions connection failed or was cancelled.")
  }
}

async function* body(response: Response, limit: number) {
  const length = response.headers.get("content-length")
  if (!response.body || (length && Number(length) > limit)) throw new Error("GitHub Actions response exceeds the Studio size limit.")
  const reader = response.body.getReader()
  let count = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return
      count += value.byteLength
      if (count > limit) throw new Error("GitHub Actions response exceeds the Studio size limit.")
      yield value
    }
  } finally {
    await reader.cancel().catch(() => undefined)
    reader.releaseLock()
  }
}

async function text(response: Response, limit: number) {
  const chunks: Uint8Array[] = []
  for await (const value of body(response, limit)) chunks.push(value)
  return Buffer.concat(chunks).toString("utf8")
}

type RecordJSON = Record<string, unknown>
const record = (value: unknown): RecordJSON =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as RecordJSON : {}
const rows = (value: unknown) => Array.isArray(value) ? value.map(record) : []
const select = (row: RecordJSON, ...fields: string[]) => Object.fromEntries(fields.map((field) => [field, row[field]]))

export async function runStudioGitHubAction(stage: string, origin: string, action: StudioAction, signal: AbortSignal) {
  const repo = new URL(studioGitHubURL(origin)).pathname.slice(1, -4)
  const { password } = await studioGitHubCredential(stage, signal)
  const headers = {
    Authorization: "Bearer " + password,
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2026-03-10",
    "User-Agent": "OpenCode-Studio",
  }
  const github = (endpoint: string, data?: { ref: string }) =>
    request(new URL("/repos/" + repo + "/actions/" + endpoint, "https://api.github.com"), {
      headers: data ? { ...headers, "Content-Type": "application/json" } : headers,
      signal, method: data ? "POST" : "GET", ...(data ? { body: JSON.stringify(data) } : {}),
    })
  const success = (response: Response) => {
    if (response.ok) return response
    void response.body?.cancel().catch(() => undefined)
    throw new Error("GitHub Actions returned HTTP " + response.status + ". Check the repository, action status and GitHub permissions.")
  }
  const json = async (endpoint: string) => record(JSON.parse(await text(success(await github(endpoint)), 2 * 1024 * 1024)))
  const download = async (endpoint: string) => {
    const response = await github(endpoint)
    const location = response.headers.get("location")
    await response.body?.cancel()
    if (response.status !== 302 || !location)
      throw new Error("GitHub Actions did not provide a download (HTTP " + response.status + ").")
    // The credential is used solely for api.github.com. Neither the token nor the
    // signed download URL is passed to the agent, written to disk, or inherited by a command.
    return success(await request(studioActionDownloadURL(location), { signal }))
  }
  const output = (value: unknown) => ({ output: JSON.stringify(value, null, 2).replaceAll(password, "[redacted]") })
  if (action.type === "workflows") {
    const workflows = await json("workflows?per_page=50")
    return output(rows(workflows.workflows).map((row) => select(row, "id", "name", "path", "state")))
  }
  if (action.type === "dispatch") {
    const response = success(await github("workflows/" + encodeURIComponent(action.workflow) + "/dispatches", { ref: action.ref }))
    await response.body?.cancel()
    return output({ status: "dispatch accepted", workflow: action.workflow, ref: action.ref })
  }
  const runFields = ["id", "name", "event", "status", "conclusion", "head_branch", "head_sha", "created_at"]
  if (action.type === "runs") {
    const runs = await json("runs?per_page=20")
    return output(rows(runs.workflow_runs).map((row) => select(row, ...runFields)))
  }
  if (action.type === "log") {
    const job = await json("jobs/" + action.job)
    if (String(job.id) !== action.job || String(job.run_id) !== action.run)
      throw new Error("The selected job does not belong to the approved workflow run.")
    const logs = await text(await download("jobs/" + action.job + "/logs"), maxLog)
    return { output: logs.replaceAll(password, "[redacted]").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "") }
  }
  // The "workflows" and "runs" branch returns above. The remaining variants all have a run ID.
  if (!("run" in action)) throw new Error(use)
  const run = "runs/" + action.run
  const artifacts = async () => rows((await json(run + "/artifacts?per_page=100")).artifacts)
  if (action.type === "view") {
    const [info, jobs, files] = await Promise.all([json(run), json(run + "/jobs?per_page=100"), artifacts()])
    return output({
      run: select(info, ...runFields),
      jobs: rows(jobs.jobs).map((row) => select(row, "id", "name", "status", "conclusion")),
      artifacts: files.map((row) => select(row, "id", "name", "size_in_bytes", "expired")),
    })
  }
  const matches = (await artifacts()).filter((row) => row.name === action.name && row.expired === false)
  const artifact = matches[0]
  const id = String(artifact?.id)
  if (matches.length !== 1 || !idPattern.test(id))
    throw new Error("No single unexpired artifact with that name is available in the approved run.")
  const response = await download("artifacts/" + id + "/zip")
  const file = "studio-actions/" + action.run + "/artifact-" + id + ".zip"
  const target = path.join(stage, ...file.split("/"))
  await mkdir(path.dirname(target), { recursive: true })
  const hash = createHash("sha256")
  const source = async function* () {
    for await (const value of body(response, maxArtifact)) {
      hash.update(value)
      yield value
    }
  }
  await pipeline(source(), createWriteStream(target, { flags: "wx" }), { signal })
  const digest = hash.digest("hex")
  if (typeof artifact.digest === "string" && artifact.digest !== "sha256:" + digest)
    throw new Error("The downloaded artifact does not match the digest supplied by GitHub.")
  return { output: "Downloaded GitHub Actions artifact " + action.name + " for review.", file }
}
