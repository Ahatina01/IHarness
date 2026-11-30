import { expect, test } from "bun:test"
import { parseStudioGitHubAction, studioActionDownloadURL } from "../src/studio-actions"

test("GitHub Actions commands describe exact repo-scoped operations", () => {
  expect(parseStudioGitHubAction("gh workflow list")).toEqual({ type: "workflows" })
  expect(parseStudioGitHubAction("gh workflow run build.yml --ref feature/test")).toEqual({
    type: "dispatch", workflow: "build.yml", ref: "feature/test",
  })
  expect(parseStudioGitHubAction("gh run list")).toEqual({ type: "runs" })
  expect(parseStudioGitHubAction("gh run view 123")).toEqual({ type: "view", run: "123" })
  expect(parseStudioGitHubAction("gh run view 123 --job 456 --log")).toEqual({ type: "log", run: "123", job: "456" })
  expect(parseStudioGitHubAction("gh run download 123 --name apk-debug")).toEqual({
    type: "artifact", run: "123", name: "apk-debug",
  })
  expect(parseStudioGitHubAction("git status")).toBeUndefined()
})

test("an Actions command cannot select another repository, submit inputs or chain a shell", () => {
  for (const command of [
    "gh api /user", "gh run list -R owner/other", "gh workflow run build.yml --ref ../other",
    "gh workflow run build.yml --ref main --field input=data", "gh run view 2 & echo hijack",
    "gh run list\ngit push", "gh run download 123 --name ../artifact",
    "gh run download 123 --name apk --dir ..", "gh run view 123 --job 0 --log",
  ]) expect(() => parseStudioGitHubAction(command)).toThrow("supported GitHub Actions operation")
})

test("only HTTPS signed storage redirects can be followed", () => {
  expect(studioActionDownloadURL("https://results-receiver.actions.githubusercontent.com/log?sig=private").hostname)
    .toBe("results-receiver.actions.githubusercontent.com")
  expect(studioActionDownloadURL("https://productionresultssa01.blob.core.windows.net/archive?sig=private").hostname)
    .toBe("productionresultssa01.blob.core.windows.net")
  for (const url of [
    "https://api.github.com/user", "https://localhost/log", "http://customer.blob.core.windows.net/log",
    "https://x@y.actions.githubusercontent.com/log", "https://x.blob.core.windows.net:8888/log",
    "https://x.actions.githubusercontent.com.attacker.invalid/log",
  ]) expect(() => studioActionDownloadURL(url)).toThrow("unsupported download location")
})
