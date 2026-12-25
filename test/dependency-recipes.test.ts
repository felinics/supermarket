import { afterEach, describe, expect, test } from 'bun:test'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'

const roots: string[] = []
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))) })
const recipes = ['node', 'uv', 'python', 'codex', 'claude-code', 'grok', 'layerfs'] as const
const version = '3.14.2'
const commitSha = '1a8d46c24de70d217fa95e510c85beb2575ecfc6'
const scripts = path.resolve(import.meta.dirname, '../registries/memoh/dependencies')

async function executable(file: string, body: string) {
  await mkdir(path.dirname(file), { recursive: true })
  await writeFile(file, `#!/bin/sh\nset -eu\n${body}\n`)
  await chmod(file, 0o755)
}

async function fixture(id: typeof recipes[number]) {
  const root = await mkdtemp(path.join(tmpdir(), 'dependency-recipe-'))
  roots.push(root)
  const home = path.join(root, 'dependency')
  const bin = path.join(root, 'bin')
  const old = path.join(home, 'versions', version)
  await mkdir(old, { recursive: true })
  await writeFile(path.join(old, 'marker'), 'old working copy')
  await symlink(old, path.join(home, 'current'))
  const archiveRoot = path.join(root, 'payload')
  await mkdir(archiveRoot)
  if (id === 'layerfs') {
    await writeFile(path.join(archiveRoot, 'Cargo.toml'), '[workspace]\n')
    await writeFile(path.join(archiveRoot, 'Cargo.lock'), '# lock\n')
    await mkdir(path.join(archiveRoot, '.cargo'), { recursive: true })
    await writeFile(path.join(archiveRoot, '.cargo', 'config.toml'), '# cargo config\n')
  } else {
    for (const command of id === 'node' ? ['node', 'npm', 'npx'] : ['uv', 'uvx']) {
      await executable(path.join(archiveRoot, ...(id === 'node' ? ['bin'] : []), command),
        `printf '%s\\n' '${id === 'node' ? 'v' : 'uv '}${version}'`)
    }
    await writeFile(path.join(archiveRoot, 'marker'), 'new working copy')
  }
  const archive = path.join(root, 'archive.tar.gz')
  const packed = spawnSync('tar', ['-czf', archive, '-C', root, 'payload'])
  expect(packed.status).toBe(0)
  const digest = createHash('sha256').update(await readFile(archive)).digest('hex')
  await executable(path.join(bin, 'curl'), `
[ "\${FAIL_DOWNLOAD:-}" != 1 ] || exit 9
printf '%s\\n' "$*" >> "$FIXTURE_ROOT/downloads"
output=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) output="$2"; shift ;;
    -H|-w|--proto|--proto-redir|--retry) shift ;;
    *) url="$1" ;;
  esac
  shift
done
case "$url" in
  */Ephemeral-AI-Lab/layerfs/releases/latest) printf 'https://github.com/Ephemeral-AI-Lab/layerfs/releases/tag/v%s' "$FIXTURE_LATEST" ;;
  */Ephemeral-AI-Lab/layerfs/commits/v*) printf '%s\\n' "$FIXTURE_COMMIT" ;;
  */codeload.github.com/Ephemeral-AI-Lab/layerfs/tar.gz/*) cp "$FIXTURE_ROOT/archive.tar.gz" "$output" ;;
  */latest) printf '%s/releases/tag/%s' 'https://github.com/astral-sh/uv' "$FIXTURE_VERSION" ;;
  */index.json) printf '[{"version":"v%s","lts":"Example"}]\\n' "$FIXTURE_LATEST" > "$output" ;;
  */SHASUMS256.txt) printf '%s  node-v%s-darwin-arm64.tar.gz\\n' "$FIXTURE_DIGEST" "$FIXTURE_VERSION" > "$output" ;;
  *.sha256) printf '%s\\n' "$FIXTURE_DIGEST" > "$output" ;;
  *.tar.gz) cp "$FIXTURE_ROOT/archive.tar.gz" "$output" ;;
  */stable) printf '%s\\n' "$FIXTURE_LATEST" ;;
  */grok-*.gz) exit 22 ;;
  */grok-*)
    printf '#!/bin/sh\\nprintf "grok %s\\\\n"\\n' "$FIXTURE_VERSION" > "$output"
    printf 'new working copy' > "$(dirname "$output")/../marker"
    ;;
  *) exit 8 ;;
esac`)
  await executable(path.join(bin, 'cargo'), `
[ "\${FAIL_CARGO_BUILD:-}" != 1 ] || exit 11
[ -f .cargo/config.toml ] || { echo "missing .cargo/config.toml in cwd" >&2; exit 12; }
printf 'cwd=%s commit=%s dirty=%s args=%s\\n' "$PWD" "\${LAYERFS_BUILD_COMMIT:-}" "\${LAYERFS_BUILD_DIRTY:-}" "$*" >> "$FIXTURE_ROOT/cargo.log"
mkdir -p "$CARGO_HOME"
printf cached > "$CARGO_HOME/archive"
mkdir -p "$CARGO_TARGET_DIR/release"
bins=""
while [ "$#" -gt 0 ]; do
  case "$1" in
    --bin) bins="$bins $2"; shift ;;
  esac
  shift
done
for b in $bins; do
  printf '#!/bin/sh\\nprintf "%s %s\\\\n"\\n' "$b" "$FIXTURE_VERSION" > "$CARGO_TARGET_DIR/release/$b"
  chmod 755 "$CARGO_TARGET_DIR/release/$b"
done
printf 'new working copy' > "$(dirname "$CARGO_TARGET_DIR")/root/marker"`)
  await executable(path.join(bin, 'npm'), `
case "$1" in
  view) [ "\${FAIL_DOWNLOAD:-}" != 1 ] || exit 9; printf '%s\\n' "$FIXTURE_LATEST" ;;
  --version) printf '11.19.0\\n' ;;
  install)
    [ "\${FAIL_DOWNLOAD:-}" != 1 ] || exit 9
    ignored=false
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --prefix) prefix="$2"; shift ;;
        --ignore-scripts) ignored=true ;;
      esac
      shift
    done
    if [ "$ignored" != true ]; then touch "$FIXTURE_ROOT/postinstall-ran"; exit 18; fi
    mkdir -p "$npm_config_cache"
    printf cached > "$npm_config_cache/archive"
    mkdir -p "$prefix/bin"
    printf 'new working copy' > "$prefix/marker"
    if [ "$MEMOH_DEP_ID" = claude-code ]; then
      native="$prefix/lib/node_modules/@anthropic-ai/claude-code/node_modules/@anthropic-ai/claude-code-darwin-arm64/claude"
      mkdir -p "$(dirname "$native")"
      printf '#!/bin/sh\\nprintf "Claude %s\\\\n"\\n' "$FIXTURE_VERSION" > "$native"
      printf '#!/bin/sh\\nexit 19\\n' > "$prefix/bin/claude"
      chmod 755 "$prefix/bin/claude"
    else
      printf '#!/bin/sh\\nprintf "codex %s\\\\n"\\n' "$FIXTURE_VERSION" > "$prefix/bin/codex"
      chmod 755 "$prefix/bin/codex"
    fi
    ;;
  *) exit 8 ;;
esac`)
  await executable(path.join(bin, 'uv'), `
[ "\${FAIL_DOWNLOAD:-}" != 1 ] || exit 9
case "$2" in
  list)
    printf 'cpython-3.15.0a1-darwin-aarch64-none\\n'
    [ "\${4:-}" = 3.15 ] || printf 'cpython-%s-darwin-aarch64-none\\n' "$FIXTURE_LATEST"
    ;;
  install)
    shift 2
    while [ "$#" -gt 0 ]; do
      case "$1" in --install-dir) destination="$2"; shift ;; esac
      shift
    done
    mkdir -p "$UV_CACHE_DIR"
    printf cached > "$UV_CACHE_DIR/archive"
    destination="$destination/cpython-$FIXTURE_VERSION-darwin-aarch64-none"
    mkdir -p "$destination/bin"
    printf '#!/bin/sh\\nprintf "Python %s\\\\n"\\n' "$FIXTURE_VERSION" > "$destination/bin/python3"
    printf '#!/bin/sh\\nprintf "pip 25.0\\\\n"\\n' "$destination/bin/pip3"
    chmod 755 "$destination/bin/"*
    printf 'new working copy' > "$destination/../../marker"
    ;;
  *) exit 8 ;;
esac`)
  await executable(path.join(bin, 'mv'), `
case "$1" in
  */.staging-*/root) [ "\${FAIL_RENAME:-}" != 1 ] || exit 7 ;;
esac
exec /bin/mv "$@"`)
  const result = path.join(root, 'result.json')
  const env = { PATH: `${bin}:/usr/bin:/bin`, TMPDIR: root, MEMOH_DEP_HOME: home,
    MEMOH_DEP_ID: id, MEMOH_DEP_VERSION: version, MEMOH_DEP_CURRENT_VERSION: version,
    MEMOH_DEP_RESULT: result, MEMOH_DEP_OS: 'darwin', MEMOH_DEP_ARCH: 'arm64', MEMOH_DEP_LIBC: '',
    FIXTURE_ROOT: root, FIXTURE_DIGEST: digest, FIXTURE_VERSION: version, FIXTURE_LATEST: version,
    FIXTURE_COMMIT: commitSha,
    NODEJS_MIRROR: 'https://mirror.invalid/node', UV_RELEASES_URL: 'https://mirror.invalid/uv',
    NPM_MIRROR: 'https://mirror.invalid/npm', npm_config_strict_allow_scripts: 'true' }
  async function run(action: string, overrides: Record<string, string> = {}) {
    const body = await readFile(path.join(scripts, id, `${action}.sh`), 'utf8')
    const source = `set -eu
      dep_log() { printf '%s\\n' "$*" >&2; }
      dep_result() { [ "\${FAIL_RESULT:-}" != 1 ] || return 5; printf '%s' "$1" > "$MEMOH_DEP_RESULT"; }
      dep_switch() {
        [ "\${FAIL_SWITCH:-}" != 1 ] || return 6
        ln -s "$1" "$MEMOH_DEP_HOME/current.next"
        mv -f "$MEMOH_DEP_HOME/current.next" "$MEMOH_DEP_HOME/current"
      }
      memoh_dep_main() {
      ${body}
      }
      memoh_dep_main < /dev/null
    `
    const child = Bun.spawn(['/bin/sh', '-s'], { env: { ...env, ...overrides }, stdin: new TextEncoder().encode(source), stdout: 'pipe', stderr: 'pipe' })
    const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { status, stdout, stderr }
  }
  return { root, home, old, result, run }
}

describe('dependency recipe failure recovery', () => {
  for (const id of recipes) for (const action of ['install', 'update']) {
    test(`${id} ${action} replaces the version and produces working entrypoints`, async () => {
      const f = await fixture(id)
      const result = await f.run(action)
      expect(result, result.stderr).toMatchObject({ status: 0 })
      const output = JSON.parse(await readFile(f.result, 'utf8'))
      expect(output.version).toBe(version)
      for (const command of Object.values(output.entrypoints) as string[]) {
        expect(spawnSync(command, ['--version']).status).toBe(0)
      }
      expect(await readFile(path.join(f.home, id === 'uv' ? 'current/bin/marker' : 'current/marker'), 'utf8')).toBe('new working copy')
      expect(await Bun.file(path.join(f.root, 'postinstall-ran')).exists()).toBe(false)
    })
    for (const failure of ['FAIL_RESULT', 'FAIL_RENAME', 'FAIL_SWITCH']) {
      test(`${id} ${action} retains the current installation after ${failure}`, async () => {
        const f = await fixture(id)
        const result = await f.run(action, { [failure]: '1' })
        expect(result.status, result.stderr).not.toBe(0)
        expect(await readFile(path.join(f.home, 'current/marker'), 'utf8')).toBe('old working copy')
        await f.run(action, { FAIL_DOWNLOAD: '1' })
        expect(await readFile(path.join(f.home, 'current/marker'), 'utf8')).toBe('old working copy')
      })
    }
    test(`${id} ${action} recovers a previous tree before an offline retry`, async () => {
      const f = await fixture(id)
      await rename(f.old, `${f.old}.previous-12345`)
      await f.run(action, { FAIL_DOWNLOAD: '1' })
      expect(await readFile(path.join(f.home, 'current/marker'), 'utf8')).toBe('old working copy')
    })
  }
  for (const id of ['node', 'uv'] as const) {
    test(`${id} rejects a tampered mirror archive using the official checksum`, async () => {
      const f = await fixture(id)
      const result = await f.run('install', { FIXTURE_DIGEST: '0'.repeat(64) })
      expect(result.status).not.toBe(0)
      expect(result.stderr).toContain('SHA256 mismatch')
      expect(await readFile(path.join(f.home, 'current/marker'), 'utf8')).toBe('old working copy')
      const downloads = await readFile(path.join(f.root, 'downloads'), 'utf8')
      expect(downloads).toContain('https://mirror.invalid/')
      expect(downloads).toContain(id === 'node' ? 'https://nodejs.org/dist/' : 'https://github.com/astral-sh/uv/releases/download/')
    })
  }
  test('a minor Python request does not silently select an alpha', async () => {
    const f = await fixture('python')
    const result = await f.run('install', { MEMOH_DEP_VERSION: '3.15' })
    expect(result.status).not.toBe(0)
    expect(result.stderr).toContain('no downloadable CPython')
    expect(await readFile(path.join(f.home, 'current/marker'), 'utf8')).toBe('old working copy')
  })
  for (const id of recipes) {
    test(`${id} never offers a downgrade from a newer installed release`, async () => {
      const f = await fixture(id)
      const result = await f.run('check-update', { MEMOH_DEP_CURRENT_VERSION: '4.0.0' })
      expect(result, result.stderr).toMatchObject({ status: 0 })
      expect(JSON.parse(await readFile(f.result, 'utf8')).update_available).toBe(false)
    })
  }
  for (const id of recipes) for (const installed of ['3.9.9', '3.14.2-alpha.1', '3.14.2']) {
    test(`${id} compares ${installed} against the stable release`, async () => {
      const f = await fixture(id)
      const result = await f.run('check-update', { MEMOH_DEP_CURRENT_VERSION: installed })
      expect(result, result.stderr).toMatchObject({ status: 0 })
      expect(JSON.parse(await readFile(f.result, 'utf8')).update_available).toBe(installed !== version)
    })
  }
  for (const id of ['python', 'codex', 'claude-code', 'layerfs'] as const) {
    test(`${id} remove cleans the recipe-owned package manager cache`, async () => {
      const f = await fixture(id)
      expect((await f.run('install')).status).toBe(0)
      const cacheName = id === 'python' ? 'uv' : id === 'layerfs' ? 'cargo' : 'npm'
      const cache = path.join(f.home, 'cache', cacheName, 'archive')
      expect(await Bun.file(cache).exists()).toBe(true)
      expect((await f.run('remove')).status).toBe(0)
      expect(await Bun.file(cache).exists()).toBe(false)
    })
  }
  test('layerfs builds macOS and Linux binary sets with build commit metadata and --locked', async () => {
    const darwin = await fixture('layerfs')
    const darwinResult = await darwin.run('install', { MEMOH_DEP_OS: 'darwin', MEMOH_DEP_ARCH: 'arm64' })
    expect(darwinResult, darwinResult.stderr).toMatchObject({ status: 0 })
    expect(await Bun.file(path.join(darwin.home, 'current/bin/layerfs')).exists()).toBe(true)
    expect(await Bun.file(path.join(darwin.home, 'current/bin/layerfs-daemon')).exists()).toBe(true)
    expect(await Bun.file(path.join(darwin.home, 'current/bin/layerfs-sandbox-helper')).exists()).toBe(false)
    const darwinLog = await readFile(path.join(darwin.root, 'cargo.log'), 'utf8')
    expect(darwinLog).toContain(`commit=${commitSha}`)
    expect(darwinLog).toContain('dirty=false')
    expect(darwinLog).toContain('--release --locked')
    expect(darwinLog).toContain('--features layerfs-cli/tls')

    const linux = await fixture('layerfs')
    const linuxResult = await linux.run('install', { MEMOH_DEP_OS: 'linux', MEMOH_DEP_ARCH: 'amd64', MEMOH_DEP_LIBC: 'glibc' })
    expect(linuxResult, linuxResult.stderr).toMatchObject({ status: 0 })
    expect(await Bun.file(path.join(linux.home, 'current/bin/layerfs')).exists()).toBe(true)
    expect(await Bun.file(path.join(linux.home, 'current/bin/layerfs-daemon')).exists()).toBe(true)
    expect(await Bun.file(path.join(linux.home, 'current/bin/layerfs-sandbox-helper')).exists()).toBe(true)
    const linuxLog = await readFile(path.join(linux.root, 'cargo.log'), 'utf8')
    expect(linuxLog).toContain('--bin layerfs-sandbox-helper')
  })
  test('layerfs resolves latest release tag and accepts leading v prefix', async () => {
    const f = await fixture('layerfs')
    const latest = await f.run('install', { MEMOH_DEP_VERSION: 'latest' })
    expect(latest, latest.stderr).toMatchObject({ status: 0 })
    expect(JSON.parse(await readFile(f.result, 'utf8'))).toEqual({
      version,
      entrypoints: { layerfs: path.join(f.home, 'current/bin/layerfs') },
    })
    const prefixed = await f.run('update', { MEMOH_DEP_VERSION: `v${version}` })
    expect(prefixed, prefixed.stderr).toMatchObject({ status: 0 })
    expect(JSON.parse(await readFile(f.result, 'utf8')).version).toBe(version)
  })
  test('layerfs rejects unsupported Linux libc, pre-2.0 versions, missing cargo, and build failures without breaking current', async () => {
    const f = await fixture('layerfs')
    for (const action of ['install', 'update', 'check-update']) {
      const musl = await f.run(action, { MEMOH_DEP_OS: 'linux', MEMOH_DEP_ARCH: 'amd64', MEMOH_DEP_LIBC: 'musl' })
      expect(musl.status).not.toBe(0)
      expect(musl.stderr).toContain('glibc')
    }
    const oldMajor = await f.run('install', { MEMOH_DEP_VERSION: '1.1.0' })
    expect(oldMajor.status).not.toBe(0)
    expect(oldMajor.stderr).toContain('2.0.0 or newer')
    const buildFail = await f.run('install', { FAIL_CARGO_BUILD: '1' })
    expect(buildFail.status).not.toBe(0)
    expect(buildFail.stderr).toContain('cargo build')
    const noCargo = await f.run('install', { PATH: '/usr/bin:/bin' })
    expect(noCargo.status).not.toBe(0)
    expect(noCargo.stderr).toContain('cargo is not available')
    expect(await readFile(path.join(f.home, 'current/marker'), 'utf8')).toBe('old working copy')
  })
  test('layerfs remove preserves user LayerFS home outside MEMOH_DEP_HOME', async () => {
    const f = await fixture('layerfs')
    const userHome = path.join(f.root, 'user-layerfs')
    await mkdir(userHome, { recursive: true })
    await writeFile(path.join(userHome, 'layerfs.json'), '{"home":true}\n')
    expect((await f.run('install')).status).toBe(0)
    expect((await f.run('remove', { LAYERFS_ROOT: userHome })).status).toBe(0)
    expect(await Bun.file(path.join(userHome, 'layerfs.json')).exists()).toBe(true)
  })
})
