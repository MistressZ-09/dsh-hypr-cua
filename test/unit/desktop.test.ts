// M5 单测：AppRegistry + Exec 解析 + Chromium 判定 + detached spawn（m5-spec §4.0/§4.4）。
// .desktop fixtures 写进 mkdtemp 临时目录；query 假件注入 clients()。不碰真机。
import assert from 'node:assert/strict'
import { after, before, describe, it } from 'node:test'
import { createHash } from 'node:crypto'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { DesktopState, RawClient, WindowInfo } from '../../src/helper/core/types.ts'
import type { HyprlandQuery } from '../../src/helper/sources/hyprland/client.ts'
import {
  A11Y_LAUNCH_ENV,
  AppRegistry,
  CHROMIUM_A11Y_FLAG,
  CLASS_HANDLE_PREFIX,
  appClassSet,
  execArguments,
  execBasename,
  execExecutable,
  isChromiumLikeExecutable,
  parseDesktopText,
  spawnDetached,
  stripExecFieldCodes,
} from '../../src/helper/sources/desktop.ts'

let dir: string
const clients: RawClient[] = []

function makeClient(address: string, cls: string, pid: number, extra: Partial<RawClient> = {}): RawClient {
  return {
    address,
    class: cls,
    title: `${cls} title`,
    at: [0, 0],
    size: [800, 600],
    workspace: { id: 1, name: '1' },
    monitor: 'DP-1',
    floating: false,
    fullscreen: false,
    hidden: false,
    mapped: true,
    pid,
    xwayland: false,
    ...extra,
  }
}

function fakeQuery(): HyprlandQuery {
  const state: DesktopState = {
    generation: 1,
    monitors: [],
    workspaces: [],
    windows: [],
    activeWindow: null,
    cursor: { x: 0, y: 0 },
    layers: [],
    focusedMonitor: '',
  }
  return {
    clients: async () => clients,
    monitors: async () => [],
    workspaces: async () => [],
    activewindow: async () => null,
    cursorpos: async () => state.cursor,
    locked: async () => null,
    layers: async () => ({}),
    fullState: async () => state,
  }
}

before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'dsh-hypr-cua-desktop-'))
  await writeFile(
    join(dir, 'firefox.desktop'),
    [
      '[Desktop Entry]',
      'Type=Application',
      'Name=Firefox',
      'Exec=/usr/bin/firefox %u',
      'Keywords=web;browser;',
      'GenericName=Web Browser',
      '',
    ].join('\n'),
  )
  await writeFile(
    join(dir, 'kitty.desktop'),
    ['[Desktop Entry]', 'Type=Application', 'Name=Kitty', 'Exec=kitty', 'StartupWMClass=Kitty', ''].join('\n'),
  )
  await writeFile(
    join(dir, 'hidden-app.desktop'),
    ['[Desktop Entry]', 'Type=Application', 'Name=Hidden App', 'Exec=true', 'Hidden=true', ''].join('\n'),
  )
  await writeFile(
    join(dir, 'nodisplay-app.desktop'),
    ['[Desktop Entry]', 'Type=Application', 'Name=Nodisplay App', 'Exec=true', 'NoDisplay=true', ''].join('\n'),
  )
  await writeFile(
    join(dir, 'link.desktop'),
    ['[Desktop Entry]', 'Type=Link', 'Name=Link', 'URL=https://example.com', ''].join('\n'),
  )
  await writeFile(
    join(dir, 'electron-app.desktop'),
    ['[Desktop Entry]', 'Type=Application', 'Name=Electron App', 'Exec=/usr/bin/electron --no-sandbox', ''].join('\n'),
  )
  clients.push(makeClient('0x1', 'firefox', 100))
  clients.push(makeClient('0x2', 'firefox', 50))
  clients.push(makeClient('0x3', 'Kitty', 300))
  clients.push(makeClient('0x4', 'alacritty', 400))
})

after(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('parseDesktopText / stripExecFieldCodes / Exec 解析（§4.4-3）', () => {
  it('字段解析：= 分割、注释跳过、同键后覆盖', () => {
    const fields = parseDesktopText('# c\nType=Application\nName=A\nName=B\n; comment\nBad\n')
    assert.equal(fields.get('Type'), 'Application')
    assert.equal(fields.get('Name'), 'B')
    assert.equal(fields.has('Bad'), false)
  })

  it('A1：[Desktop Action] 组的 key 不进入字段（不得覆盖 Name/Exec）', () => {
    const fields = parseDesktopText(
      [
        '[Desktop Entry]',
        'Type=Application',
        'Name=Browser',
        'Exec=firefox %u',
        '',
        '[Desktop Action new-window]',
        'Name=New Window',
        'Exec=firefox --new-window %u',
        '',
      ].join('\n'),
    )
    assert.equal(fields.get('Name'), 'Browser')
    assert.equal(fields.get('Exec'), 'firefox %u')
    assert.equal(fields.get('Type'), 'Application')
  })

  it('A1：无组头文件视为 Desktop Entry（裸 key 容忍）', () => {
    const fields = parseDesktopText('Name=Bare\nExec=true\n')
    assert.equal(fields.get('Name'), 'Bare')
    assert.equal(fields.get('Exec'), 'true')
  })

  it('stripExecFieldCodes：%u %U %f %F %c %k %i %d 全剥（替换为空，§4.4-3；残留空白不影响 token 解析）', () => {
    const stripped = stripExecFieldCodes('firefox %u --tab %f %U %F %c %k %i %d')
    assert.ok(!/%[uUfFckid]/.test(stripped), '不得残留任何字段码')
    assert.deepEqual(
      stripped.split(/\s+/).filter((t) => t.length > 0),
      ['firefox', '--tab'],
      '按空白切分后 token 正确（剥离留下的连续空白被过滤）',
    )
    assert.equal(stripExecFieldCodes('plain exec'), 'plain exec')
  })

  it('execExecutable/execArguments/execBasename', () => {
    assert.equal(execExecutable('/usr/bin/firefox %u'), '/usr/bin/firefox')
    assert.deepEqual(execArguments('/usr/bin/firefox %u --private'), ['--private'])
    assert.equal(execBasename('/usr/bin/firefox'), 'firefox')
    assert.equal(execBasename('kitty'), 'kitty')
    assert.equal(execExecutable('   '), null)
  })

  it('appClassSet：id + startupWMClass + exec basename', () => {
    const set = appClassSet({
      id: 'kitty-app',
      name: 'K',
      exec: '/usr/bin/kitty',
      startupWMClass: 'Kitty',
      keywords: [],
      dirs: [dir],
    })
    assert.deepEqual([...set].sort(), ['Kitty', 'kitty', 'kitty-app'])
  })
})

describe('AppRegistry.scanDesktopApps（§4.0 跳过规则）', () => {
  it('Type!=Application/NoDisplay/Hidden 跳过；其余字段解析', async () => {
    const registry = new AppRegistry(fakeQuery(), { dirs: [dir] })
    const apps = await registry.scanDesktopApps()
    const ids = apps.map((a) => a.id).sort()
    assert.deepEqual(ids, ['electron-app', 'firefox', 'kitty'])
    const firefox = apps.find((a) => a.id === 'firefox')
    assert.ok(firefox)
    assert.equal(firefox.name, 'Firefox')
    assert.equal(firefox.exec, '/usr/bin/firefox %u')
    assert.deepEqual(firefox.keywords, ['web', 'browser'])
    assert.equal(firefox.genericName, 'Web Browser')
  })

  it('Name 缺失 → 回退 id', async () => {
    const sub = await mkdtemp(join(tmpdir(), 'dsh-hypr-cua-desktop-'))
    try {
      await writeFile(join(sub, 'noname.desktop'), '[Desktop Entry]\nType=Application\nExec=true\n')
      const apps = await new AppRegistry(fakeQuery(), { dirs: [sub] }).scanDesktopApps()
      assert.equal(apps[0]?.name, 'noname')
    } finally {
      await rm(sub, { recursive: true, force: true })
    }
  })

  it('目录不可读 → 静默跳过（不抛错）', async () => {
    const apps = await new AppRegistry(fakeQuery(), { dirs: [join(dir, 'does-not-exist')] }).scanDesktopApps()
    assert.deepEqual(apps, [])
  })
})

describe('AppRegistry.listApps / findApps（§4.1/§4.2）', () => {
  it('listApps：运行中合并（pid 最小）+ 孤儿 class:<x> 行', async () => {
    const rows = await new AppRegistry(fakeQuery(), { dirs: [dir] }).listApps()
    const firefox = rows.find((r) => r.id === 'firefox')
    assert.ok(firefox)
    assert.equal(firefox.isRunning, true)
    assert.equal(firefox.pid, 50, '同 class 多 client → pid 最小')
    assert.equal(firefox.identity, 'firefox')
    const kitty = rows.find((r) => r.id === 'kitty')
    assert.ok(kitty)
    assert.equal(kitty.identity, 'Kitty', 'startupWMClass 匹配')
    const alacritty = rows.find((r) => r.id === `${CLASS_HANDLE_PREFIX}alacritty`)
    assert.ok(alacritty)
    assert.equal(alacritty.isRunning, true)
    assert.equal(alacritty.name, 'alacritty')
    const electron = rows.find((r) => r.id === 'electron-app')
    assert.ok(electron)
    assert.equal(electron.isRunning, false)
    assert.equal(electron.pid, undefined, '未运行不得带 pid')
  })

  it('findApps：null/空 query → 全部行；子串匹配 + 排序；纯空白 → []', async () => {
    const registry = new AppRegistry(fakeQuery(), { dirs: [dir] })
    const all = await registry.findApps(null, 1000)
    assert.ok(all.length >= 4)
    const empty = await registry.findApps('', 1000)
    assert.equal(empty.length, all.length)
    const blank = await registry.findApps('   ', 1000)
    assert.deepEqual(blank, [])
    const fire = await registry.findApps('fire', 1000)
    assert.equal(fire[0]?.id, 'firefox', 'name startsWith 优先')
    const kittyUpper = await registry.findApps('KITTY', 1000)
    assert.ok(kittyUpper.some((r) => r.id === 'kitty'), '大小写不敏感')
  })

  it('findApps：maxAppMatches 截断', async () => {
    const rows = await new AppRegistry(fakeQuery(), { dirs: [dir] }).findApps(null, 2)
    assert.equal(rows.length, 2)
  })
})

describe('AppRegistry.resolve（§4.0 selector 顺序）', () => {
  it('appHandle 精确 → desktop id → class → pid → null', async () => {
    const registry = new AppRegistry(fakeQuery(), { dirs: [dir] })
    assert.equal((await registry.resolve('firefox'))?.id, 'firefox')
    assert.equal((await registry.resolve(`${CLASS_HANDLE_PREFIX}alacritty`))?.id, 'class:alacritty')
    assert.equal((await registry.resolve('Kitty'))?.id, 'kitty', 'class 匹配 StartupWMClass 应用')
    assert.equal((await registry.resolve('alacritty'))?.id, 'class:alacritty', '孤儿 class')
    assert.equal((await registry.resolve('400'))?.id, 'class:alacritty', 'pid 解析')
    assert.equal((await registry.resolve('50'))?.id, 'firefox', 'pid 50 → firefox client → desktop 行')
    assert.equal(await registry.resolve('nope'), null)
    assert.equal(await registry.resolve('999999'), null, '不存在的 pid')
  })
})

describe('AppRegistry.classSetFor / windowsFor / authorizationId / desktopAppFor', () => {
  const window = (address: string, appId: string): WindowInfo => ({
    address,
    appId,
    title: `${appId} window`,
    workspaceId: 1,
    monitor: 'DP-1',
    bounds: { x: 0, y: 0, w: 100, h: 100 },
    floating: false,
    fullscreen: false,
    hidden: false,
    mapped: true,
    focused: false,
    pid: 1,
    xwayland: false,
  })

  it('classSetFor：desktop 应用 → id/startupWMClass/exec basename；class:<x> → {x}；未知 → 空', async () => {
    const registry = new AppRegistry(fakeQuery(), { dirs: [dir] })
    assert.deepEqual([...(await registry.classSetFor('firefox'))].sort(), ['firefox'])
    assert.deepEqual([...(await registry.classSetFor('kitty'))].sort(), ['Kitty', 'kitty'])
    assert.deepEqual([...(await registry.classSetFor('class:alacritty'))], ['alacritty'])
    assert.equal((await registry.classSetFor('unknown')).size, 0)
  })

  it('windowsFor：按 class 集合过滤窗口', async () => {
    const registry = new AppRegistry(fakeQuery(), { dirs: [dir] })
    const state = {
      generation: 1,
      monitors: [],
      workspaces: [],
      windows: [window('0x1', 'firefox'), window('0x2', 'alacritty'), window('0x3', 'kitty')],
      activeWindow: null,
      cursor: { x: 0, y: 0 },
      layers: [],
      focusedMonitor: '',
    } satisfies DesktopState
    assert.deepEqual(
      (await registry.windowsFor('firefox', state)).map((w) => w.address),
      ['0x1'],
    )
    assert.deepEqual(
      (await registry.windowsFor('kitty', state)).map((w) => w.address),
      ['0x3'],
    )
    assert.deepEqual(await registry.windowsFor('unknown', state), [])
  })

  it('authorizationId：sha256(desktopId 或 class) 确定性；class:<x> 剥前缀', () => {
    const registry = new AppRegistry(fakeQuery(), { dirs: [dir] })
    const expected = createHash('sha256').update('firefox').digest('hex')
    assert.equal(registry.authorizationId('firefox'), expected)
    assert.equal(registry.authorizationId('firefox'), registry.authorizationId('firefox'), '确定性')
    assert.equal(
      registry.authorizationId('class:alacritty'),
      createHash('sha256').update('alacritty').digest('hex'),
    )
    assert.notEqual(registry.authorizationId('firefox'), registry.authorizationId('kitty'))
  })

  it('desktopAppFor：desktop 行 → 应用；class:<x>/未知 → null', async () => {
    const registry = new AppRegistry(fakeQuery(), { dirs: [dir] })
    assert.equal((await registry.desktopAppFor('firefox'))?.exec, '/usr/bin/firefox %u')
    assert.equal(await registry.desktopAppFor('class:alacritty'), null)
    assert.equal(await registry.desktopAppFor('unknown'), null)
  })
})

describe('Chromium 判定 + a11y 常量（§4.4-4）', () => {
  it('isChromiumLikeExecutable：electron/chrom/brave/vivaldi/opera/edge 系 true，其余 false', () => {
    assert.equal(isChromiumLikeExecutable('/usr/bin/electron'), true)
    assert.equal(isChromiumLikeExecutable('/usr/bin/chromium'), true)
    assert.equal(isChromiumLikeExecutable('chromium-browser'), true)
    assert.equal(isChromiumLikeExecutable('brave-browser'), true)
    assert.equal(isChromiumLikeExecutable('vivaldi'), true)
    assert.equal(isChromiumLikeExecutable('opera'), true)
    assert.equal(isChromiumLikeExecutable('microsoft-edge'), true)
    assert.equal(isChromiumLikeExecutable('edge'), true)
    assert.equal(isChromiumLikeExecutable('/usr/bin/firefox'), false)
    assert.equal(isChromiumLikeExecutable('kitty'), false)
  })

  it('A11Y_LAUNCH_ENV 四键 + CHROMIUM_A11Y_FLAG', () => {
    assert.deepEqual(A11Y_LAUNCH_ENV, {
      QT_ACCESSIBILITY: '1',
      QT_LINUX_ACCESSIBILITY_ALWAYS_ON: '1',
      GNOME_ACCESSIBILITY: '1',
      ACCESSIBILITY_ENABLED: '1',
    })
    assert.equal(CHROMIUM_A11Y_FLAG, '--force-renderer-accessibility')
  })
})

describe('spawnDetached（§4.4-4）', () => {
  it('存在的可执行文件 → resolve（spawn 事件）', async () => {
    await spawnDetached('/bin/true', [], process.env)
  })

  it('不存在的可执行文件 → reject（ENOENT）', async () => {
    await assert.rejects(
      () => spawnDetached('/nonexistent-dsh-hypr-cua-binary', [], process.env),
      (err: NodeJS.ErrnoException) => err.code === 'ENOENT',
    )
  })
})