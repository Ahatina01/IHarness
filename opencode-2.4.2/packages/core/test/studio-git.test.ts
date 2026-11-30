import { expect, test } from "bun:test"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { parseStudioGitPush, stageStudioGit, studioGitHubURL } from "../src/studio-git"
import { tmpdir } from "./fixture/tmpdir"

test("GitHub push approval identifies one remote and one branch", () => {
  expect(parseStudioGitPush("git push origin refs/heads/feature/test")).toEqual({
    remote: "origin", branch: "feature/test", dryRun: false,
  })
  expect(parseStudioGitPush("git push")).toEqual({ remote: "origin", branch: undefined, dryRun: false })
  expect(parseStudioGitPush("git push --dry-run origin main")?.dryRun).toBe(true)
  for (const command of [
    "git push --force origin main", "git push origin :main", "git push origin main & echo extra",
    "git push origin a..b", "git push origin main:other", "git push origin refs/tags/tag",
  ]) expect(() => parseStudioGitPush(command)).toThrow("one branch")
  expect(parseStudioGitPush("git status")).toBeUndefined()
})

test("GitHub push destinations cannot carry credentials or point at another host", () => {
  expect(studioGitHubURL("https://github.com/owner/repo")).toBe("https://github.com/owner/repo.git")
  for (const url of [
    "https://secret@github.com/owner/repo", "https://github.com.attacker.test/owner/repo",
    "https://github.com:443/owner/repo", "https://github.com/owner/repo?auth=secret",
    "git@github.com:owner/repo.git",
  ]) expect(() => studioGitHubURL(url)).toThrow("GitHub HTTPS")
})

test("a Git snapshot does not import hooks, config includes or object alternates", async () => {
  await using fixture = await tmpdir("studio-git-")
  const workspace = path.join(fixture.path, "project")
  const staged = path.join(fixture.path, "staged")
  const git = path.join(workspace, ".git")
  await Promise.all([
    mkdir(path.join(git, "objects", "info"), { recursive: true }),
    mkdir(path.join(git, "refs", "heads"), { recursive: true }),
    mkdir(path.join(git, "hooks"), { recursive: true }),
    mkdir(staged),
  ])
  await writeFile(path.join(git, "HEAD"), "ref: refs/heads/main\n")
  await writeFile(path.join(git, "refs", "heads", "main"), "0123456789012345678901234567890123456789\n")
  await writeFile(path.join(git, "config"), "[include]\npath = dummy\n[credential]\nhelper = bad\n")
  await writeFile(path.join(git, "objects", "info", "alternates"), "outside\n")
  await writeFile(path.join(git, "hooks", "pre-push"), "unsafe\n")
  expect(await stageStudioGit(workspace, staged)).toBe(true)
  expect(await readFile(path.join(staged, ".git", "HEAD"), "utf8")).toBe("ref: refs/heads/main\n")
  expect(await readFile(path.join(staged, ".git", "config"), "utf8")).not.toContain("bad")
  expect(await Bun.file(path.join(staged, ".git", "hooks", "pre-push")).exists()).toBe(false)
  expect(await Bun.file(path.join(staged, ".git", "objects", "info", "alternates")).exists()).toBe(false)
})
