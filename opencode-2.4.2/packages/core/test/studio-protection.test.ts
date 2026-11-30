import { expect, test } from "bun:test"
import { link as hardlink, mkdir, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { studioFilePath, studioPermission, studioRequiresApproval } from "../src/studio"
import { studioBuildRule, studioEditRule, studioRuleEligible, studioRuleScope, studioShellRule } from "../src/permission/studio-rules"
import { studioBuildFingerprint } from "../src/studio-results"
import { tmpdir } from "./fixture/tmpdir"

test("reusable build approvals bind an offline invocation to its execution inputs", async () => {
  await using directory = await tmpdir("studio-build-rule-")
  const workspace = path.join(directory.path, "work")
  const toolchain = path.join(directory.path, "tools")
  await Promise.all([mkdir(workspace), mkdir(toolchain)])
  const manifest = path.join(workspace, "package.json")
  const runtime = path.join(toolchain, "node.exe")
  await Promise.all([writeFile(manifest, "{}"), writeFile(runtime, "original")])
  const digest = () => studioBuildFingerprint({ roots: [workspace, toolchain], runner: runtime })
  const first = await digest()
  expect(first).toMatch(/^[0-9a-f]{64}$/)
  const options = { command: "npm test", workdir: ".", network: false, writeback: false, timeout: 5000 }
  const rule = studioBuildRule(options, first)
  expect(rule).toBeDefined()
  expect(studioBuildRule({ ...options, network: true }, first)).toBeUndefined()
  expect(studioBuildRule({ ...options, writeback: true }, first)).toBeUndefined()
  expect(studioBuildRule({ ...options, command: "npm test & del src" }, first)).toBeUndefined()
  expect(studioBuildRule({ ...options, timeout: 10_000 }, first)).not.toBe(rule)
  await writeFile(manifest, '{"scripts":{"test":"different"}}')
  expect(studioBuildRule(options, await digest())).not.toBe(rule)
  await writeFile(manifest, "{}")
  expect(studioBuildRule(options, await digest())).toBe(rule)
  await writeFile(runtime, "replacement")
  expect(studioBuildRule(options, await digest())).not.toBe(rule)
})

test("only existing source and documentation file updates can use an exact edit rule", () => {
  expect(studioEditRule("edit", "src/main.py")).toBeDefined()
  expect(studioEditRule("edit", "src/main.py")).not.toBe(studioEditRule("patch", "src/main.py"))
  for (const file of ["../main.py", "src/secret.py", ".github/README.md", "scripts/build.py", "build.gradle.kts",
    "src/settings.json", "src/node_modules/pack/readme.md", "src/COM1.ts", "src/.git/config"])
    expect(studioEditRule("edit", file)).toBeUndefined()
})

test("web actions and direct reads of recognizable credential files stay manual", () => {
  expect(studioRequiresApproval("websearch", ["example"])).toBe(true)
  expect(studioRequiresApproval("read", ["config/.env.local"])).toBe(true)
  expect(studioRequiresApproval("read", ["config\\private.pem"])).toBe(true)
  expect(studioRequiresApproval("read", ["src/index.ts"])).toBe(false)
})

test("Studio saves only exact offline, disposable commands in the approved directory", () => {
  const rule = (command: string, workdir = "src", network = false, writeback = false) =>
    studioShellRule({ command, workdir, network, writeback })
  expect(rule("dir /b")).toBeDefined()
  expect(rule("dir")).not.toEqual(rule("dir /b"))
  expect(rule("dir /b", "test")).not.toEqual(rule("dir /b"))
  expect(rule("dir /b", "../other")).toBeUndefined()
  expect(rule("dir /b", "src", true)).toBeUndefined()
  expect(rule("dir /b", "src", false, true)).toBeUndefined()
  for (const command of ["dir & whoami", "dir > out", "dir %TEMP%", "git status", "git push", "npm run build", "ver\nwhoami", "del file", "type .env"])
    expect(rule(command)).toBeUndefined()
})

test("strict ignores rules and recursive listings are reusable only in trusted projects", () => {
  const rule = studioShellRule({ command: "dir /s", workdir: ".", network: false, writeback: false })!
  expect(studioRuleEligible(rule, "strict")).toBe(false)
  expect(studioRuleEligible(rule, "balanced")).toBe(false)
  expect(studioRuleEligible(rule, "trusted")).toBe(true)
  expect(studioRuleScope("C:/one")).not.toEqual(studioRuleScope("C:/two"))
})

test("Studio requires a new decision even when a saved or project rule allows an edit", () => {
  expect(studioPermission("edit", "allow", false)).toBe("ask")
  expect(studioPermission("edit", "allow", true)).toBe("deny")
  expect(studioPermission("edit", "deny", false)).toBe("deny")
  expect(studioPermission("read", "ask", false)).toBe("ask")
})

test("Studio denies external and uncontained shell actions even when a project opts in", () => {
  expect(studioPermission("external_directory", "allow", false)).toBe("deny")
  expect(studioPermission("shell", "allow", false)).toBe("deny")
  expect(studioPermission("shell", "allow", false, true)).toBe("ask")
  expect(studioPermission("shell", "allow", true, true)).toBe("deny")
  expect(studioPermission("shell", "deny", false, true)).toBe("deny")
})

test("a nested workspace cannot access its parent project", async () => {
  await using directory = await tmpdir("studio-nested-")
  const workspace = path.join(directory.path, "workspace")
  const outside = path.join(directory.path, "outside.txt")
  await mkdir(workspace)
  await writeFile(outside, "outside")
  await expect(studioFilePath(workspace, outside)).rejects.toThrow()
  await expect(studioFilePath(workspace, path.join(workspace, "new", "internal.txt"))).resolves.toBe(
    path.join(workspace, "new", "internal.txt"),
  )
})

test("a directory junction cannot lead outside the selected workspace", async () => {
  await using directory = await tmpdir("studio-junction-")
  const workspace = path.join(directory.path, "workspace")
  const outside = path.join(directory.path, "outside")
  await Promise.all([mkdir(workspace), mkdir(outside)])
  await writeFile(path.join(outside, "protected.txt"), "outside")
  const link = path.join(workspace, "link")
  await symlink(outside, link, process.platform === "win32" ? "junction" : "dir")
  await expect(studioFilePath(workspace, path.join(link, "protected.txt"))).rejects.toThrow()
  await expect(studioFilePath(workspace, path.join(link, "new.txt"))).rejects.toThrow()
})

test("an in-workspace hard link cannot expose a file outside it", async () => {
  await using directory = await tmpdir("studio-hardlink-")
  const workspace = path.join(directory.path, "workspace")
  const outside = path.join(directory.path, "protected.txt")
  const linked = path.join(workspace, "linked.txt")
  await mkdir(workspace)
  await writeFile(outside, "outside")
  await hardlink(outside, linked)
  await expect(studioFilePath(workspace, linked)).rejects.toThrow("hard link")
})
