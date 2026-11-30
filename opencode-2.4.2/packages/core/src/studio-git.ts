import { execFile, spawn } from "node:child_process"
import { copyFile, lstat, mkdir, readFile, readdir, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { STUDIO_MAX_BYTES, STUDIO_MAX_FILES, studioGitRecord } from "./studio-results.js"
import { studioFileTarget } from "./studio.js"

const branchPattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/
const commitPattern = /^[0-9a-f]{40}$/

export function studioGitBranch(input: string) {
  const branch = input.replace(/^refs\/heads\//, "")
  if (!branchPattern.test(branch) || branch.startsWith("refs/") || branch.includes("..") ||
      branch.split("/").some((segment) => !segment || segment.startsWith(".") || segment.endsWith(".lock") || segment.endsWith(".")))
    throw new Error("Studio git push requires one branch, with no force, deletion, or additional commands.")
  return branch
}

export function parseStudioGitPush(command: string) {
  if (!/^\s*git(?:\.exe)?[ \t]+push\b/i.test(command)) return
  const parsed = /^\s*git(?:\.exe)?[ \t]+push(?:[ \t]+(--dry-run))?(?:[ \t]+([A-Za-z0-9][A-Za-z0-9._-]{0,63}))?(?:[ \t]+([A-Za-z0-9][A-Za-z0-9._/-]{0,210}))?[ \t]*$/i.exec(command)
  if (!parsed) throw new Error("Studio git push requires one branch, with no force, deletion, or additional commands.")
  return {
    remote: parsed[2] ?? "origin",
    branch: parsed[3] === "HEAD" || parsed[3] === undefined ? undefined : studioGitBranch(parsed[3]),
    dryRun: !!parsed[1],
  }
}

export function studioGitHubURL(input: string) {
  const parsed = /^https:\/\/github\.com\/([A-Za-z0-9-]+)\/([A-Za-z0-9_.-]+)$/i.exec(input)
  const repo = parsed?.[2]?.replace(/\.git$/i, "")
  if (!parsed || !repo || repo === "." || repo === "..")
    throw new Error("Studio only sends credentials to a plain GitHub HTTPS repository URL.")
  return "https://github.com/" + parsed[1] + "/" + repo + ".git"
}

async function stat(file: string) {
  return lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error
  })
}

async function repositoryFile(workspace: string, file: string, limit = 1024 * 1024) {
  const target = await studioFileTarget(workspace, path.join(workspace, ...file.split("/")))
  const entry = await stat(target.absolute)
  if (!entry) return
  if (target.relative !== file || !entry.isFile() || entry.size > limit)
    throw new Error("Unsupported or linked Git metadata: " + file)
  return target.absolute
}

async function gitInstallation() {
  const programs = process.env.ProgramFiles
  if (process.platform !== "win32" || !programs || !path.isAbsolute(programs))
    throw new Error("Install Git for Windows in Program Files to use Studio Git operations.")
  const bin = path.join(await realpath(programs), "Git", "mingw64", "bin")
  const git = path.join(bin, "git.exe")
  if (!(await stat(git))?.isFile()) throw new Error("Git for Windows is unavailable in Program Files.")
  return { git, bin, credentialManager: path.join(bin, "git-credential-manager.exe") }
}

function runGit(executable: string, args: string[], cwd: string, signal?: AbortSignal, config?: NodeJS.ProcessEnv) {
  return new Promise<{ output: string; code: number }>((resolve, reject) => {
    execFile(executable, args, {
      cwd,
      windowsHide: true,
      signal,
      timeout: 120_000,
      maxBuffer: 256 * 1024,
      env: {
        SystemRoot: process.env.SystemRoot,
        PATH: path.dirname(executable),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "NUL",
        GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: "https",
        ...config,
      },
    }, (error, stdout, stderr) => {
      if (error && typeof error.code !== "number") reject(error)
      else resolve({ output: stdout + stderr, code: Number(error?.code ?? 0) })
    })
  })
}

async function localConfig(workspace: string, key: string, signal?: AbortSignal) {
  const config = await repositoryFile(workspace, ".git/config")
  if (!config) return []
  const { git } = await gitInstallation()
  const entry = await runGit(git, ["config", "--file", config, "--no-includes", "--null", "--get-all", key], workspace, signal)
  if (entry.code === 1) return []
  if (entry.code !== 0) throw new Error("Studio could not read the project's Git configuration.")
  return entry.output.split("\0").filter(Boolean)
}

export async function studioGitHubOrigin(workspace: string, signal?: AbortSignal) {
  const origin = await localConfig(await realpath(workspace), "remote.origin.url", signal)
  if (origin.length !== 1) throw new Error("Studio GitHub Actions requires a single HTTPS origin for the selected project.")
  return studioGitHubURL(origin[0])
}

export async function stageStudioGit(workspace: string, staged: string, signal?: AbortSignal) {
  const root = await realpath(workspace)
  const source = path.join(root, ".git")
  const entry = await stat(source)
  if (!entry) return false
  if (!entry.isDirectory() || await realpath(source) !== source)
    throw new Error("Studio Git requires a normal .git directory inside the selected project.")
  const destination = path.join(staged, ".git")
  await Promise.all(["refs", "objects", "studio-disabled-hooks"].map((dir) =>
    mkdir(path.join(destination, dir), { recursive: true }),
  ))
  let files = 0
  let bytes = 0
  const visit = async (directory: string, relative: string) => {
    for (const item of await readdir(directory, { withFileTypes: true })) {
      signal?.throwIfAborted()
      const file = relative + "/" + item.name
      const from = path.join(directory, item.name)
      if (item.isDirectory() && (/^\.git\/refs(?:\/.*)?$/.test(file) ||
          /^\.git\/objects(?:\/(?:pack|[0-9a-f]{2}))?$/.test(file))) {
        await visit(from, file)
        continue
      }
      if (!studioGitRecord(file)) continue
      if (++files > STUDIO_MAX_FILES) throw new Error("The Git snapshot exceeds 50,000 records.")
      const verified = await repositoryFile(root, file, STUDIO_MAX_BYTES)
      if (!verified) throw new Error("A Git record disappeared during staging.")
      bytes += (await lstat(verified)).size
      if (bytes > STUDIO_MAX_BYTES) throw new Error("The Git snapshot exceeds 768 MiB.")
      const to = path.join(staged, ...file.split("/"))
      await mkdir(path.dirname(to), { recursive: true })
      await copyFile(verified, to)
    }
  }
  await visit(source, ".git")
  const config = path.join(destination, "config")
  await writeFile(config, "[core]\n\trepositoryformatversion = 0\n\tfilemode = false\n\tlogallrefupdates = false\n\thooksPath = .git/studio-disabled-hooks\n")
  const originalConfig = await repositoryFile(root, ".git/config")
  const raw = originalConfig ? await readFile(originalConfig, "utf8") : ""
  if (/^\s*\[user\]\s*$/m.test(raw)) {
    const user = await localConfig(root, "user.name", signal)
    const email = await localConfig(root, "user.email", signal)
    if (user.length === 1 && email.length === 1 && !/[\r\n]/.test(user[0] + email[0])) {
      const { git } = await gitInstallation()
      await runGit(git, ["config", "--file", config, "user.name", user[0]], staged, signal)
      await runGit(git, ["config", "--file", config, "user.email", email[0]], staged, signal)
    }
  }
  return true
}

export async function prepareStudioGitPush(
  workspace: string,
  request: NonNullable<ReturnType<typeof parseStudioGitPush>>,
  signal?: AbortSignal,
) {
  const root = await realpath(workspace)
  const headFile = await repositoryFile(root, ".git/HEAD")
  if (!headFile) throw new Error("No local Git repository is selected.")
  const head = (await readFile(headFile, "utf8")).trim()
  const branch = request.branch ?? (head.startsWith("ref: refs/heads/") ? studioGitBranch(head.slice(5)) : undefined)
  if (!branch) throw new Error("Choose a branch explicitly before pushing a detached HEAD.")
  const ref = "refs/heads/" + branch
  const loose = await repositoryFile(root, ".git/" + ref)
  const packed = loose ? undefined : await repositoryFile(root, ".git/packed-refs", 8 * 1024 * 1024)
  const commit = loose
    ? (await readFile(loose, "utf8")).trim()
    : packed
      ? (await readFile(packed, "utf8")).split(/\r?\n/).map((line) => line.split(" ")).find(([, name]) => name === ref)?.[0]
      : undefined
  if (!commit || !commitPattern.test(commit)) throw new Error("The selected Git branch has no supported local commit.")
  const remote = "remote." + request.remote + "."
  const push = await localConfig(root, remote + "pushurl", signal)
  const urls = push.length ? push : await localConfig(root, remote + "url", signal)
  if (urls.length !== 1) throw new Error("The Git remote must have exactly one HTTPS push destination.")
  return { url: studioGitHubURL(urls[0]), ref, commit, dryRun: request.dryRun }
}

export async function studioGitHubCredential(stage: string, signal: AbortSignal) {
  const { credentialManager, bin } = await gitInstallation()
  if (!(await stat(credentialManager))?.isFile())
    throw new Error("Git Credential Manager is unavailable. Install it with Git for Windows.")
  const result = await new Promise<string>((resolve, reject) => {
    const child = spawn(credentialManager, ["get"], {
      cwd: stage, signal, windowsHide: true, stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: bin, SystemRoot: process.env.SystemRoot, USERPROFILE: process.env.USERPROFILE,
        APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA,
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "NUL",
        GCM_PROVIDER: "github", GCM_INTERACTIVE: "Never", GCM_CREDENTIAL_STORE: "wincredman",
        GIT_TERMINAL_PROMPT: "0",
      },
    })
    let output = ""
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      output += chunk
      if (output.length > 32 * 1024) child.kill()
    })
    child.stdin.on("error", reject)
    child.on("error", reject)
    child.on("close", (code) => resolve(code === 0 ? output : ""))
    child.stdin.end("protocol=https\nhost=github.com\n\n")
  })
  const username = /^username=([^\r\n]+)$/m.exec(result)?.[1]
  const password = /^password=([^\r\n]+)$/m.exec(result)?.[1]
  if (!username || !password)
    throw new Error("Sign in through the manual terminal: git -c credential.credentialStore=wincredman credential-manager github login")
  return { username, password }
}

export async function pushStudioGit(
  stage: string,
  request: Awaited<ReturnType<typeof prepareStudioGitPush>>,
  signal: AbortSignal,
) {
  const url = studioGitHubURL(request.url)
  if (request.ref !== "refs/heads/" + studioGitBranch(request.ref) || !commitPattern.test(request.commit))
    throw new Error("Invalid GitHub push commit or branch.")
  const { git } = await gitInstallation()
  const ref = await runGit(git, ["rev-parse", "--verify", request.ref], stage, signal)
  if (ref.code !== 0 || ref.output.trim() !== request.commit)
    throw new Error("The Git branch changed while waiting for approval.")
  const { username, password } = await studioGitHubCredential(stage, signal)
  const header = "Authorization: Basic " + Buffer.from(username + ":" + password).toString("base64")
  signal.throwIfAborted()
  const args = ["push", "--porcelain", ...(request.dryRun ? ["--dry-run"] : []), "--", url, request.commit + ":" + request.ref]
  return runGit(git, args, stage, signal, {
    GIT_CONFIG_COUNT: "4",
    GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: header,
    GIT_CONFIG_KEY_1: "http.followRedirects", GIT_CONFIG_VALUE_1: "false",
    GIT_CONFIG_KEY_2: "http.proxy", GIT_CONFIG_VALUE_2: "",
    GIT_CONFIG_KEY_3: "credential.helper", GIT_CONFIG_VALUE_3: "",
  })
}
