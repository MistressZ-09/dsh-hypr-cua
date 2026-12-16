// tarball 内容断言：spawnSync('npm', ['pack', '--dry-run', '--json'])，
// 解析 files[].path（带 "package/" 前缀，剥掉后断言）。包含/排除清单见下方注释。
// npm pack --dry-run 会触发 prepack（文件系统断言，无递归风险）。
// 退出码：0 全过；1 有失败项（stderr 打印）。
import { spawnSync } from 'node:child_process'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const MAX_UNPACKED = 64 * 1024 * 1024 // generator tarball 解包体积上限

const res = spawnSync('npm', ['pack', '--dry-run', '--json'], { cwd: root, encoding: 'utf8' })
if (res.status !== 0) {
  console.error(`verify-pack: FAIL npm pack --dry-run exited ${res.status}`)
  console.error((res.stderr || res.stdout || '').trim())
  process.exit(1)
}

// npm pack --json 形状因版本而异：旧版数组 [{...}]，npm 12.x 对象 { <name>: {...} }。
// lifecycle 输出/警告走 stderr，stdout 应为纯 JSON；仍保留逐字符回退解析以防混入。
function parsePackJson(stdout) {
  try { return JSON.parse(stdout.trim()) } catch { /* fall through */ }
  for (let i = 0; i < stdout.length; i++) {
    const c = stdout[i]
    if (c !== '{' && c !== '[') continue
    try { return JSON.parse(stdout.slice(i)) } catch { /* keep scanning */ }
  }
  throw new Error('no parseable JSON in stdout')
}
let packs
try {
  packs = parsePackJson(res.stdout)
} catch (err) {
  console.error(`verify-pack: FAIL cannot parse npm pack --json output: ${err.message}`)
  console.error(res.stdout.slice(0, 2000))
  process.exit(1)
}
let pack
if (Array.isArray(packs)) pack = packs[0]
else if (packs && Array.isArray(packs.files)) pack = packs // 单包对象
else if (packs && typeof packs === 'object') pack = Object.values(packs)[0] // { <name>: {...} }
const files = (pack?.files ?? []).map((f) => String(f.path).replace(/^package\//, ''))
const set = new Set(files)
const failures = []
const fail = (msg) => failures.push(msg)

// 必须包含（根文件 + lib js/d.ts + locale + icon + helper 入口/桥 + 抽查 helper 源码）。
const required = [
  'package.json', 'README.md', 'LICENSE', 'CHANGELOG.md',
  'cordis.patch.yml', 'icon.svg',
  'lib/index.js', 'lib/backend.js', 'lib/channel.js',
  'lib/index.d.ts', 'lib/backend.d.ts', 'lib/channel.d.ts',
  'locale/en.json',
  'src/helper/main.ts', 'src/helper/dispatch.ts', 'src/helper/responses.ts',
  'src/helper/atspi/bridge.py', 'src/helper/atspi/client.ts', 'src/helper/atspi/tree.ts', 'src/helper/atspi/match.ts',
  'src/helper/sources/desktop.ts', 'src/helper/sources/grim.ts',
  'src/helper/core/errors.ts', 'src/helper/input/input.ts',
]
for (const f of required) if (!set.has(f)) fail(`missing from tarball: ${f}`)

// 必须排除：docs/、test/、tests/、node_modules/、__pycache__、*.pyc、tsconfig*.json、*.tgz；
// src 中除 helper 外不得进包（index/backend/channel 已有 lib 编译产物）。
const forbidden = [
  [/^docs\//, 'docs/ dir'],
  [/^test\//, 'test/ dir'],
  [/^tests\//, 'tests/ dir'],
  [/node_modules/, 'node_modules'],
  [/__pycache__/, '__pycache__'],
  [/\.pyc$/, '.pyc file'],
  [/(^|\/)tsconfig[^/]*\.json$/, 'tsconfig*.json'],
  [/\.tgz$/, '.tgz file'],
]
for (const f of files) {
  for (const [re, label] of forbidden) if (re.test(f)) fail(`dirty path in tarball (${label}): ${f}`)
  if (f.startsWith('src/') && !f.startsWith('src/helper/')) fail(`non-helper src file in tarball: ${f}`)
}

if (pack?.unpackedSize != null && pack.unpackedSize >= MAX_UNPACKED) {
  fail(`unpackedSize ${pack.unpackedSize} >= ${MAX_UNPACKED} bytes (64 MiB)`)
}

if (failures.length) {
  for (const m of failures) console.error(`verify-pack: FAIL ${m}`)
  console.error(`verify-pack: FAILED (${files.length} files in tarball)`)
  process.exit(1)
}
console.error(`verify-pack: OK (${files.length} files, unpackedSize ${pack?.unpackedSize ?? 'n/a'} bytes)`)