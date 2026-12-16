// prepack 断言（fail-closed）：文件系统检查，不 spawn 嵌套 npm（避免 pack 递归）。
// 退出码：0 全过；1 有失败项（失败项打印到 stderr；成功提示也走 stderr，
// 保持 stdout 干净，便于 verify-pack 解析 `npm pack --dry-run --json` 的输出）。
import { existsSync, statSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const failures = []
const fail = (msg) => failures.push(msg)

// ① 构建产物存在（lib 在 .gitignore 中，clone 后必须先 build）。
// 含编译后的 helper 入口与 bridge.py（helper 以 lib/helper 编译产物随包）。
for (const f of ['lib/index.js', 'lib/backend.js', 'lib/channel.js', 'lib/helper/main.js', 'lib/helper/atspi/bridge.py']) {
  if (!existsSync(join(root, f))) fail(`missing ${f} — run \`pnpm build\` first`)
}

// ② src/ 与 tests/ 下不得有 __pycache__（构建残留会随包发布）。
function findPycache(dir, out) {
  let entries
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch { return }
  for (const e of entries) {
    if (!e.isDirectory()) continue
    const p = join(dir, e.name)
    if (e.name === '__pycache__') { out.push(p); continue }
    findPycache(p, out)
  }
}
const pycaches = []
for (const d of ['src', 'tests']) findPycache(join(root, d), pycaches)
for (const p of pycaches) fail(`__pycache__ found: ${p} — delete it before packing`)

// ③ locale/en.json 存在且含 meta.title + meta.description。
try {
  const loc = JSON.parse(readFileSync(join(root, 'locale/en.json'), 'utf8'))
  if (typeof loc?.meta?.title !== 'string' || !loc.meta.title) fail('locale/en.json missing meta.title')
  if (typeof loc?.meta?.description !== 'string' || !loc.meta.description) fail('locale/en.json missing meta.description')
} catch (err) {
  fail(`locale/en.json unreadable/invalid: ${err.message}`)
}

// ④ icon.svg 存在且 ≤ 262144 bytes（256 KiB，市场生成器包内图标上限）。
try {
  const st = statSync(join(root, 'icon.svg'))
  if (!st.isFile()) fail('icon.svg is not a regular file')
  else if (st.size > 262144) fail(`icon.svg too large: ${st.size} > 262144 bytes`)
} catch {
  fail('icon.svg missing')
}

// ⑤ cordis.patch.yml 存在（dsh.bundle.patch 指向它）。
if (!existsSync(join(root, 'cordis.patch.yml'))) fail('cordis.patch.yml missing')

if (failures.length) {
  for (const f of failures) console.error(`prepack: FAIL ${f}`)
  process.exit(1)
}
console.error('prepack: OK (all assertions passed)')
