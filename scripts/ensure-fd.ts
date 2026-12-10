// The estate walk lists directories with fd (#42533), and the tests that run it exec the real fd. Ruled by @cto
// 1cdd8d78: `check` runs this first. On a CI runner with no fd it installs fd-find and links it as fd, saying so; the
// App token that pushes this repository cannot write .github/workflows, so the install lives here, not in a workflow
// step. Anywhere else a missing fd fails at once: a dev host or hab1 gets fd from flake.nix, never from this script.
import { $ } from "bun"

if (Bun.which("fd") !== null) process.exit(0)

// Only on a GitHub Actions runner: CI=true alone is set by other runners and by a hand-run `CI=true bun run check`,
// and nothing may ever sudo apt on hab1 or a dev host (@cto e02454db).
if (process.env.CI !== "true" || process.env.GITHUB_ACTIONS !== "true") {
  process.stderr.write(
    "ensure-fd: fd not found on PATH. The estate walk and its tests need it; flake.nix declares it (pkgs.fd), " +
      "so enter the dev shell. GitHub Actions runners install fd-find on their own.\n",
  )
  process.exit(1)
}

// A failed install fails the check with apt's own error: nothing goes on without fd.
await $`sudo apt-get update -qq`
await $`sudo apt-get install -y -qq fd-find`
const fdfind = Bun.which("fdfind")
if (fdfind === null) {
  process.stderr.write("ensure-fd: apt installed fd-find, but no fdfind is on PATH\n")
  process.exit(1)
}
await $`sudo ln -sf ${fdfind} /usr/local/bin/fd`
const version = (await $`fd --version`.text()).trim()
console.log(`ensure-fd: CI runner had no fd; installed fd-find (${version})`)
