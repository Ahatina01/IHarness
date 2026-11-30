import { spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { mkdir, readFile, realpath, rm } from "node:fs/promises"
import path from "node:path"
import { studioDependencyCache, type StudioToolchain } from "./studio-dependency-cache.js"

export function studioSandboxExecutable() {
  const file = process.env.OPENCODE_STUDIO_RUNNER
  return process.platform === "win32" && file && path.isAbsolute(file) ? file : undefined
}

async function configuredTools(tools: readonly StudioToolchain[] | "git-metadata") {
  const config = process.env.XDG_CONFIG_HOME
  if (!config || !path.isAbsolute(config) || tools === "git-metadata" ||
      !tools.some((tool) => tool === "java" || tool === "gradle" || tool === "python" || tool === "android")) return {}
  const raw = await readFile(path.join(config, "studio-toolchains.json"), "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
  if (raw === undefined) return {}
  const value: unknown = JSON.parse(raw.replace(/^\uFEFF/, ""))
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Studio toolchains configuration must be a JSON object.")
  return value as Partial<Record<"java" | "gradle" | "python" | "android", unknown>>
}

export async function prepareStudioSandbox(input: {
  readonly executable: string
  readonly workspace: string
  readonly directory: string
  readonly toolchain: readonly StudioToolchain[] | "git-metadata"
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
  const configured = await configuredTools(input.toolchain)
  const hostTool = (name: "java" | "gradle" | "python" | "android") => {
    const value = configured[name]
    if (value === undefined) return process.env[`OPENCODE_STUDIO_${name.toUpperCase()}_HOME`]
    if (typeof value !== "string" || !path.isAbsolute(value) || value.includes("\0"))
      throw new Error(`The configured Studio ${name} directory must be an absolute path.`)
    return value
  }
  const env = {
    LOCALAPPDATA: localAppData,
    SystemRoot: process.env.SystemRoot,
    ProgramFiles: process.env.ProgramFiles,
    OPENCODE_STUDIO_JAVA_HOME: hostTool("java"),
    OPENCODE_STUDIO_GRADLE_HOME: hostTool("gradle"),
    OPENCODE_STUDIO_PYTHON_HOME: hostTool("python"),
    OPENCODE_STUDIO_ANDROID_HOME: hostTool("android"),
  }
  const parent = path.join(temp, "shell")
  await mkdir(parent, { recursive: true })
  const scratch = path.join(await realpath(parent), `run-${randomUUID().replaceAll("-", "")}`)
  await mkdir(scratch)
  const flags = { cwd: scratch, env, windowsHide: true, shell: false as const }
  const staged = path.join(scratch, "workspace")
  const cache = studioDependencyCache(root, path.join(scratch, "command-home"), input.toolchain === "git-metadata" ? [] : input.toolchain)
  const toolchainDirectory = path.join(scratch, "toolchain")
  const invoke = (arguments_: string[], signal?: AbortSignal) => {
    signal?.throwIfAborted()
    return new Promise<{ output: string; exit: number | null }>((resolve, reject) => {
      const child = spawn(input.executable, arguments_, { ...flags, stdio: ["ignore", "pipe", "pipe"] })
      const chunks: Buffer[] = []
      const capture = (chunk: Buffer) => chunks.push(chunk)
      const stop = () => child.kill("SIGKILL")
      signal?.addEventListener("abort", stop, { once: true })
      if (signal?.aborted) stop()
      child.stdout.on("data", capture)
      child.stderr.on("data", capture)
      child.on("error", reject)
      child.on("close", (exit) => {
        signal?.removeEventListener("abort", stop)
        const bytes = Buffer.concat(chunks)
        const utf8 = bytes.toString("utf8")
        const output = utf8.includes("\uFFFD") ? new TextDecoder("ibm866").decode(bytes) : utf8
        resolve({ output, exit })
      })
    })
  }
  const close = async () => {
    try {
      await invoke(["--cleanup", scratch])
    } finally {
      await rm(scratch, { recursive: true, force: true, maxRetries: 4 })
    }
  }
  try {
    const selection = input.toolchain === "git-metadata" ? input.toolchain : input.toolchain.join("+") || "none"
    const prepared = await invoke(["--prepare", scratch, root, selection], input.signal)
    input.signal.throwIfAborted()
    if (prepared.exit !== 0) throw new Error(prepared.output || "Studio could not prepare the command workspace.")
    await cache.hydrate(input.signal)
  } catch (error) {
    await close()
    throw error
  }
  return {
    staged,
    workspace: root,
    toolchainDirectory,
    cacheDirectories: cache.directories,
    cacheAvailable: cache.enabled,
    retainCache: cache.retain,
    close,
    async execute(command: string, timeout: number, network: boolean, signal: AbortSignal) {
      const start = Date.now()
      const result = await invoke([
        "--run", scratch, relative || ".", String(timeout), command, network ? "--network" : "--offline",
      ], signal)
      signal.throwIfAborted()
      return { ...result, wallTimeSeconds: (Date.now() - start) / 1000 }
    },
  }
}
