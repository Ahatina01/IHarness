// Use the verified Windows x64 baseline runtime already selected by studio-env.ps1.
// Import this only in the compiler process. The upstream build graph is unchanged.
const build = Bun.build.bind(Bun)

Bun.build = async (options) => {
  const compile = options.compile
  if (typeof compile === "object" && compile.target === "bun-windows-x64-baseline" && !compile.executablePath) {
    return build({ ...options, compile: { ...compile, executablePath: process.execPath } })
  }
  return build(options)
}
