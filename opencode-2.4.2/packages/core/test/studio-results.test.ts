import { expect, test } from "bun:test"
import { mkdir, readFile, symlink, writeFile } from "node:fs/promises"
import path from "node:path"
import { applyStudioResults, studioResults, studioSnapshot } from "../src/studio-results"
import { tmpdir } from "./fixture/tmpdir"

test("Studio reviews and applies files produced in a command snapshot", async () => {
  await using fixture = await tmpdir("studio-results-")
  const original = path.join(fixture.path, "original")
  const staged = path.join(fixture.path, "staged")
  await Promise.all([mkdir(original), mkdir(staged)])
  for (const directory of [original, staged]) await writeFile(path.join(directory, "tracked.txt"), "initial\n")
  const before = await studioSnapshot(staged)
  await writeFile(path.join(staged, "tracked.txt"), "updated\n")
  await mkdir(path.join(staged, "node_modules", "demo"), { recursive: true })
  await writeFile(path.join(staged, "node_modules", "demo", "index.js"), "export default 1\n")
  await writeFile(path.join(staged, ".env"), "private\n")
  const result = await studioResults(staged, before)
  expect(result.preview).toContain("+updated")
  expect(result.changes.map((change) => change.file).sort()).toEqual(["node_modules/demo/index.js", "tracked.txt"])
  expect(await readFile(path.join(original, "tracked.txt"), "utf8")).toBe("initial\n")
  await applyStudioResults(original, staged, result.changes)
  expect(await readFile(path.join(original, "tracked.txt"), "utf8")).toBe("updated\n")
  expect(await readFile(path.join(original, "node_modules", "demo", "index.js"), "utf8")).toBe("export default 1\n")
  expect(await Bun.file(path.join(original, ".env")).exists()).toBe(false)
})

test("Studio refuses an entire import if a project file changed after the command snapshot", async () => {
  await using fixture = await tmpdir("studio-concurrent-")
  const original = path.join(fixture.path, "original")
  const staged = path.join(fixture.path, "staged")
  await Promise.all([mkdir(original), mkdir(staged)])
  for (const directory of [original, staged]) await writeFile(path.join(directory, "z.txt"), "initial")
  const before = await studioSnapshot(staged)
  await writeFile(path.join(staged, "a.txt"), "new")
  await writeFile(path.join(staged, "z.txt"), "proposed")
  const result = await studioResults(staged, before)
  await writeFile(path.join(original, "z.txt"), "human edit")
  await expect(applyStudioResults(original, staged, result.changes)).rejects.toThrow("changed")
  expect(await readFile(path.join(original, "z.txt"), "utf8")).toBe("human edit")
  expect(await Bun.file(path.join(original, "a.txt")).exists()).toBe(false)
})

test("Studio rejects links created by a command before it offers to import results", async () => {
  await using fixture = await tmpdir("studio-linked-result-")
  const staged = path.join(fixture.path, "staged")
  const outside = path.join(fixture.path, "outside")
  await Promise.all([mkdir(staged), mkdir(outside)])
  const before = await studioSnapshot(staged)
  await writeFile(path.join(outside, "private.txt"), "outside")
  await symlink(outside, path.join(staged, "redirect"), process.platform === "win32" ? "junction" : "dir")
  await expect(studioResults(staged, before)).rejects.toThrow("linked file")
})
