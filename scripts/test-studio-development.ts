import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import path from "node:path"
import { prepareStudioSandbox } from "../opencode-2.4.2/packages/core/src/studio-sandbox"
import type { StudioToolchain } from "../opencode-2.4.2/packages/core/src/studio-dependency-cache"

const executable = process.argv[2]
if (!executable || !process.env.TEMP) throw new Error("Supply the native Studio runner.")
const root = await mkdtemp(path.join(process.env.TEMP, "studio-development-"))
process.env.XDG_CACHE_HOME = path.join(root, "cache")
const project = path.join(root, "project")
const other = path.join(root, "other")
await Promise.all([mkdir(project), mkdir(other)])
const signal = AbortSignal.timeout(480_000)

async function command(workspace: string, toolchain: StudioToolchain[], text: string, options: {
  network?: boolean
  retain?: boolean
  expect?: string
  reject?: boolean
} = {}) {
  const sandbox = await prepareStudioSandbox({ executable, workspace, directory: workspace, toolchain, signal })
  try {
    const result = await sandbox.execute(text, 150_000, options.network === true, signal)
    if (options.reject ? result.exit === 0 : result.exit !== 0)
      throw new Error(`${text} returned ${result.exit}\n${result.output}`)
    if (options.expect && !result.output.includes(options.expect)) throw new Error(`Missing ${options.expect}: ${result.output}`)
    if (options.retain) await sandbox.retainCache(signal)
    console.log(`PASS ${text}`)
  } finally {
    await sandbox.close()
  }
}

for (const directory of [project, other]) {
  await writeFile(path.join(directory, "package.json"), '{"name":"studio-toolchain-test","version":"1.0.0","private":true}')
}
const install = "npm install is-number@7.0.0 --ignore-scripts --no-audit --no-fund --fetch-retries=0"
await command(project, ["node"], install, { network: true, retain: true })
await command(project, ["node"], install + " --offline && node -p require('is-number')(7)", { expect: "true" })
await command(other, ["node"], install + " --offline", { reject: true })
if (await Bun.file(path.join(project, "node_modules", "is-number", "index.js")).exists())
  throw new Error("The working project was changed by an isolated dependency install.")

await writeFile(path.join(project, "test_probe.py"), `import unittest
class Probe(unittest.TestCase):
    def test_python(self):
        self.assertEqual(sum([1, 2]), 3)
`)
await command(project, ["python"], "python -m unittest discover", { expect: "OK" })
await command(project, ["python"], 'python -m pip wheel --disable-pip-version-check --no-deps --wheel-dir "%STUDIO_PIP_WHEELHOUSE%" idna==3.10', { network: true, retain: true })
await command(project, ["python"], 'python -m pip install --disable-pip-version-check --no-index --no-deps --find-links "%STUDIO_PIP_WHEELHOUSE%" --target deps idna==3.10',
  { expect: "Successfully installed idna-3.10" })

await mkdir(path.join(project, "src/main/java"), { recursive: true })
await writeFile(path.join(project, "settings.gradle"), "rootProject.name = 'studio-toolchain-fixture'\n")
await writeFile(path.join(project, "build.gradle"), `plugins { id 'java' }
repositories { mavenCentral() }
dependencies { implementation 'org.apache.commons:commons-lang3:3.17.0' }
`)
await writeFile(path.join(project, "src/main/java/Probe.java"),
  "import org.apache.commons.lang3.StringUtils; public class Probe { String value = StringUtils.trim(\" java \"); }\n")
const gradle = "gradle --no-daemon --no-watch-fs --max-workers=2 -Dorg.gradle.native=false -Dorg.gradle.jvmargs="
await command(project, ["java", "gradle"], gradle + " classes",
  { network: true, retain: true, expect: "BUILD SUCCESSFUL" })
await command(project, ["java", "gradle"], gradle + " --offline classes", { expect: "BUILD SUCCESSFUL" })

if (process.env.OPENCODE_STUDIO_ANDROID_HOME) {
  await command(project, ["java", "android"], "sdkmanager --version")
}
