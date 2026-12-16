// 编译产物回归：createBackend().helperPath 必须指向存在的 helper 入口。
// 从 lib/backend.js 运行（npm 安装态形态）：lib/helper/main.js 存在时必须优先选它
// （0.1.0 bug：npm 安装态下 Node 拒绝 node_modules 内 .ts type-stripping，helper 起不来）。
// lib 未 build 时优雅 skip（`npm test` 不先 build；干净 clone 经 prepare 已 build）。
// 不触碰真实 Hyprland：只 import lib/backend.js 并调用 createBackend()（纯路径解析）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')
const libBackend = join(repo, 'lib', 'backend.js')
const libHelperMain = join(repo, 'lib', 'helper', 'main.js')
const srcHelperMain = join(repo, 'src', 'helper', 'main.ts')

test('createBackend().helperPath points to an existing helper entry', async (t) => {
  if (!existsSync(libBackend)) {
    t.skip('lib/backend.js not built — run `npm run build` first')
    return
  }
  const mod = await import(pathToFileURL(libBackend).href)
  const backend = mod.createBackend()
  assert.ok(existsSync(backend.helperPath), `helperPath does not exist: ${backend.helperPath}`)
  if (existsSync(libHelperMain)) {
    // 编译产物存在时必须优先（npm 安装态唯一可用入口）。
    assert.equal(backend.helperPath, libHelperMain)
  } else {
    // 只有旧 lib（无 helper 产物）时回退源码入口。
    assert.equal(backend.helperPath, srcHelperMain)
  }
})
