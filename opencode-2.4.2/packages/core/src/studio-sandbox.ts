import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, realpath, rm } from "node:fs/promises"
import path from "node:path"

export function studioSandboxExecutable() {
  const file = process.env.OPENCODE_STUDIO_RUNNER
  return process.platform === "win32" && file && path.isAbsolute(file) ? file : undefined
}

export async function runStudioSandbox(input: {
  readonly executable: string
  readonly workspace: string
  readonly directory: string
  readonly command: string
  readonly timeout: number
  readonly signal: AbortSignal
}) {
  const root = await realpath(input.workspace)
  const relative = path.relative(root, input.directory)
  if (path.isAbsolute(relative) || relative === ".." || relative.startsWith(`..${path.sep}`))
    throw new Error("Studio shell working directory is outside the selected project.")
  const temp = process.env.TEMP
  const localAppData = process.env.LOCALAPPDATA
  if (!temp || !path.isAbsolute(temp) || !localAppData || !path.isAbsolute(localAppData))
    throw new Error("Studio shell requires its own temporary directory and Windows LocalAppData.")
  const parent = path.join(temp, "shell")
  await mkdir(parent, { recursive: true })
  const scratch = path.join(await realpath(parent), `run-${randomUUID().replaceAll("-", "")}`)
  await mkdir(scratch)
  const env = { LOCALAPPDATA: localAppData, SystemRoot: process.env.SystemRoot }
  const flags = { cwd: scratch, env, windowsHide: true, shell: false as const }
  const start = Date.now()
  try {
    input.signal.throwIfAborted()
    const result = await new Promise<{ output: string; exit: number | null }>((resolve, reject) => {
      const child = spawn(
        input.executable,
        [scratch, root, relative || ".", String(input.timeout), input.command],
        { ...flags, stdio: ["ignore", "pipe", "pipe"] },
      )
      const chunks: Buffer[] = []
      const capture = (chunk: Buffer) => chunks.push(chunk)
      const stop = () => child.kill("SIGKILL")
      input.signal.addEventListener("abort", stop, { once: true })
      if (input.signal.aborted) stop()
      child.stdout.on("data", capture)
      child.stderr.on("data", capture)
      child.on("error", reject)
      child.on("close", (exit) => {
        input.signal.removeEventListener("abort", stop)
        const bytes = Buffer.concat(chunks)
        const utf8 = bytes.toString("utf8")
        const output = utf8.includes("\uFFFD") ? new TextDecoder("ibm866").decode(bytes) : utf8
        resolve({ output, exit })
      })
    })
    input.signal.throwIfAborted()
    return { ...result, wallTimeSeconds: (Date.now() - start) / 1000 }
  } finally {
    // Killing the helper closes its Windows job handle. Clean up the per-command profile if it was interrupted.
    if (input.signal.aborted)
      await new Promise<void>((resolve) => {
        const cleanup = spawn(input.executable, ["--cleanup", scratch], { ...flags, stdio: "ignore" })
        cleanup.on("error", () => resolve())
        cleanup.on("close", () => resolve())
      })
    await rm(scratch, { recursive: true, force: true, maxRetries: 4 })
  }
}
