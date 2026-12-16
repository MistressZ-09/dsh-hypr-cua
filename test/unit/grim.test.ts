// M5 单测：grim 截图捕获（m5-spec §3）——parsePngSize / 主路径 / 回退 / 错误码。
// 假 spawner 注入（runner），不真跑 grim。
import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { writeFileSync } from 'node:fs'

import { CuaProviderError } from '../../src/helper/core/errors.ts'
import {
  DEFAULT_GRIM_TIMEOUT_MS,
  captureScreenshot,
  grimTimeoutFromEnv,
  parsePngSize,
  type GrimSpawnResult,
  type GrimSpawner,
} from '../../src/helper/sources/grim.ts'

/** 1x1 透明 PNG（与 fixture-runner 同字节）。 */
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

function ok(stdout: Buffer): GrimSpawnResult {
  return { stdout, stderr: '', exitCode: 0, timedOut: false }
}
function nonzero(code: number, stderr = ''): GrimSpawnResult {
  return { stdout: Buffer.alloc(0), stderr, exitCode: code, timedOut: false }
}
function timedOut(): GrimSpawnResult {
  return { stdout: Buffer.alloc(0), stderr: '', exitCode: null, timedOut: true }
}

describe('parsePngSize（§3.3 IHDR 手动解析）', () => {
  it('合法 PNG → 尺寸；1x1 fixture → {1,1}', () => {
    assert.deepEqual(parsePngSize(PNG_1X1), { width: 1, height: 1 })
  })

  it('短缓冲 / 错签名 / 非 IHDR / 零尺寸 → null', () => {
    assert.equal(parsePngSize(Buffer.alloc(10)), null)
    assert.equal(parsePngSize(Buffer.alloc(40)), null, '全零非签名')
    // 签名正确但 12-16 不是 IHDR
    const bad = Buffer.concat([PNG_1X1.subarray(0, 12), Buffer.from('XXXX'), PNG_1X1.subarray(16)])
    assert.equal(parsePngSize(bad), null)
    // width=0
    const zero = Buffer.alloc(33)
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(zero, 0)
    Buffer.from([0, 0, 0, 13]).copy(zero, 8)
    Buffer.from('IHDR').copy(zero, 12)
    assert.equal(parsePngSize(zero), null)
  })

  it('非 PNG 字节 → null', () => {
    assert.equal(parsePngSize(Buffer.from('not a png at all, really not')), null)
  })
})

describe('grimTimeoutFromEnv', () => {
  it('缺省/非法 → DEFAULT；合法正数 → 覆盖', () => {
    assert.equal(DEFAULT_GRIM_TIMEOUT_MS, 5000)
    assert.equal(grimTimeoutFromEnv({}), DEFAULT_GRIM_TIMEOUT_MS)
    assert.equal(grimTimeoutFromEnv({ DSH_HYPR_CUA_GRIM_TIMEOUT_MS: '1234' }), 1234)
    assert.equal(grimTimeoutFromEnv({ DSH_HYPR_CUA_GRIM_TIMEOUT_MS: '0' }), DEFAULT_GRIM_TIMEOUT_MS)
    assert.equal(grimTimeoutFromEnv({ DSH_HYPR_CUA_GRIM_TIMEOUT_MS: 'abc' }), DEFAULT_GRIM_TIMEOUT_MS)
  })
})

describe('captureScreenshot（§3 主路径 + R1 回退 + 错误码）', () => {
  const bounds = { x: 10, y: 20, w: 300, h: 400 }

  it('主路径 stdout：参数形状（-g/-s 1/-t png/-）+ IHDR 尺寸', async () => {
    const seen: string[][] = []
    const runner: GrimSpawner = async (args) => {
      seen.push(args)
      return ok(PNG_1X1)
    }
    const capture = await captureScreenshot(bounds, { runner, timeoutMs: 100 })
    assert.deepEqual(seen[0], ['-g', '10,20 300x400', '-s', '1', '-t', 'png', '-'])
    assert.equal(capture.png, PNG_1X1)
    assert.equal(capture.width, 1)
    assert.equal(capture.height, 1)
    assert.equal(seen.length, 1, '主路径成功 → 不回退')
  })

  it('stdout 不可解码 → 回退临时文件路径重试一次', async () => {
    const seen: string[][] = []
    const runner: GrimSpawner = async (args) => {
      seen.push(args)
      if (args.at(-1) === '-') return ok(Buffer.from('garbage'))
      // 回退路径：写临时文件
      const file = args.at(-1)
      assert.ok(file && file.endsWith('.png'), `回退参数应为临时文件：${file}`)
      writeFileSync(file, PNG_1X1)
      return ok(Buffer.alloc(0))
    }
    const capture = await captureScreenshot(bounds, { runner, timeoutMs: 100 })
    assert.equal(seen.length, 2)
    assert.equal(capture.width, 1)
    assert.match(seen[1]![0]!, /^-g$/)
  })

  it('主路径非零退出 → 回退；回退也非零 → SCREENSHOT_UNAVAILABLE 带 exit/stderr 首行', async () => {
    const runner: GrimSpawner = async () => nonzero(1, 'first line\nsecond line\n')
    await assert.rejects(
      () => captureScreenshot(bounds, { runner, timeoutMs: 100 }),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'SCREENSHOT_UNAVAILABLE')
        assert.match(err.message, /grim capture failed \(exit 1\): first line/)
        return true
      },
    )
  })

  it('超时 → SCREENSHOT_UNAVAILABLE（timed out after <ms>ms）', async () => {
    const runner: GrimSpawner = async () => timedOut()
    await assert.rejects(
      () => captureScreenshot(bounds, { runner, timeoutMs: 77 }),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'SCREENSHOT_UNAVAILABLE')
        assert.equal(err.message, 'grim capture timed out after 77ms')
        return true
      },
    )
  })

  it('ENOENT（grim 不存在）→ SCREENSHOT_UNAVAILABLE（is not installed）', async () => {
    const runner: GrimSpawner = async () => {
      const err = new Error('spawn grim ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }
    await assert.rejects(
      () => captureScreenshot(bounds, { runner, timeoutMs: 100 }),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'SCREENSHOT_UNAVAILABLE')
        assert.match(err.message, /grim is not installed/)
        return true
      },
    )
  })

  it('两次都产出不可解码 PNG → SCREENSHOT_UNAVAILABLE（no decodable PNG）', async () => {
    // 假 grim：stdout 路径吐 junk；文件路径真写 junk2（模拟 grim 落盘）。
    const runner: GrimSpawner = async (args) => {
      const last = args.at(-1)!
      if (last === '-') return ok(Buffer.from('junk'))
      writeFileSync(last, Buffer.from('junk2'))
      return ok(Buffer.alloc(0))
    }
    await assert.rejects(
      () => captureScreenshot(bounds, { runner, timeoutMs: 100 }),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'SCREENSHOT_UNAVAILABLE')
        assert.match(err.message, /no decodable PNG/)
        return true
      },
    )
  })

  it('grim exit 0 但未落盘文件 → SCREENSHOT_UNAVAILABLE（readFile 失败不泄裸错）', async () => {
    const runner: GrimSpawner = async (args) =>
      args.at(-1) === '-' ? ok(Buffer.from('junk')) : ok(Buffer.alloc(0)) // 文件路径：exit 0 但不写文件
    await assert.rejects(
      () => captureScreenshot(bounds, { runner, timeoutMs: 100 }),
      (err: unknown) => {
        assert.ok(err instanceof CuaProviderError)
        assert.equal(err.code, 'SCREENSHOT_UNAVAILABLE')
        assert.match(err.message, /no decodable PNG/)
        return true
      },
    )
  })

  it('负坐标原样进 -g 参数（grim 越界透明填充）', async () => {
    let geometry = ''
    const runner: GrimSpawner = async (args) => {
      geometry = args[1]!
      return ok(PNG_1X1)
    }
    await captureScreenshot({ x: -5, y: -7, w: 100, h: 50 }, { runner, timeoutMs: 100 })
    assert.equal(geometry, '-5,-7 100x50')
  })

  it('回退路径临时目录用后清理', async () => {
    const runner: GrimSpawner = async (args) => {
      if (args.at(-1) === '-') return ok(Buffer.from('garbage'))
      const file = args.at(-1)!
      writeFileSync(file, PNG_1X1)
      return ok(Buffer.alloc(0))
    }
    const seen: string[] = []
    const wrapped: GrimSpawner = async (args, opts) => {
      seen.push(args.at(-1)!)
      return runner(args, opts)
    }
    await captureScreenshot(bounds, { runner: wrapped, timeoutMs: 100 })
    const tmpFile = seen[1]!
    const dirPath = tmpFile.slice(0, tmpFile.lastIndexOf('/'))
    // mkdtemp 目录应已删除
    const { readdirSync } = await import('node:fs')
    let exists = true
    try {
      readdirSync(dirPath)
    } catch {
      exists = false
    }
    assert.equal(exists, false, `临时目录应被清理：${dirPath}`)
  })
})