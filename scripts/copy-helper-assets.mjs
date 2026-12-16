// 复制 helper 的非 JS 运行时资源到构建产物目录（tsc 不复制资源文件）。
// 目前唯一资源：src/helper/atspi/bridge.py → lib/helper/atspi/bridge.py。
// lib/helper/atspi/client.js 的 import.meta.url dirname 与源码目录结构一致，
// 缺省桥路径解析为同目录 bridge.py（src/helper/atspi/client.ts:204-206）。
// 退出码：0 成功；1 源缺失或复制失败。
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'src', 'helper', 'atspi', 'bridge.py')
const destDir = join(root, 'lib', 'helper', 'atspi')
const dest = join(destDir, 'bridge.py')

try {
  mkdirSync(destDir, { recursive: true })
  copyFileSync(src, dest)
} catch (err) {
  console.error(`copy-helper-assets: FAIL ${src} → ${dest}: ${err.message}`)
  process.exit(1)
}
console.error(`copy-helper-assets: OK ${src} → ${dest}`)
