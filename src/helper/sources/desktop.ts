// AppRegistry：.desktop 扫描 + 运行中 client 合并。
//
// 职责：
// - listApps：全部应用行（.desktop 条目 + 无 .desktop 匹配的运行中 client）。
// - findApps：大小写不敏感子串匹配 + 匹配质量排序 + maxAppMatches 截断。
// - resolve：selector → appHandle → desktop id → appId/class → pid 顺序解析。
// - windowsFor：appHandle → 该应用的窗口（WindowInfo[]）。
// - authorizationId：appHandle → sha256 hex（D3：consent store 确定性键）。
//
// appHandle 规则（D2）：能匹配 .desktop 条目时用 desktop id；运行中但无
// .desktop 条目时用 `class:<appId>`。getApp→launchApp→getApp 往返必须同键。
//
// .desktop 解析边界（R7）：v1 取默认 Name/Exec；本地化 Name[xx]= 不消费；
// Exec 字段码 %u %f %U %F %c %k %i %d 剥离（launchApp 用）。
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readdir, readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { DesktopState, RawClient, WindowInfo } from '../core/types.ts'
import type { HyprlandQuery } from './hyprland/client.ts'

/** .desktop 条目解析结果（原始字段，默认语言）。 */
export interface DesktopApp {
  /** .desktop 文件名去后缀，如 'firefox'。 */
  id: string
  /** Name= 字段（缺失时回退 id）。 */
  name: string
  /** Exec= 字段（含 % 占位符）。 */
  exec: string
  icon?: string
  startupWMClass?: string
  keywords: string[]
  comment?: string
  genericName?: string
  /** 来源目录（调试用）。 */
  dirs: string[]
}

/** 协议行：同时过 NativeAppsResult 与 AppsResult。 */
export interface AppRow {
  /** desktopId 或 `class:<appId>`（D2）。 */
  id: string
  /** 运行中 = appId(class)，否则 null。 */
  identity: string | null
  name: string
  /** 与 name 同值（AppsResult 要 displayName，NativeAppsResult 要 name）。 */
  displayName: string
  isRunning: boolean
  /** isRunning=true 时必填（protocol.ts appProcess 判别联合）；false 时不得带。 */
  pid?: number
}

/** Exec 字段码（desktop-entry-spec：出现即剥，替换为空）。 */
const EXEC_FIELD_CODES = ['%u', '%U', '%f', '%F', '%c', '%k', '%i', '%d'] as const

/** 剥离 Exec 字段的 % 占位符。 */
export function stripExecFieldCodes(exec: string): string {
  let out = exec
  for (const code of EXEC_FIELD_CODES) out = out.split(code).join('')
  return out
}

/** Exec 首 token = 可执行文件（字段码剥离后、按空白切分；引号 v1 不解析）。 */
export function execExecutable(exec: string): string | null {
  const tokens = stripExecFieldCodes(exec).split(/\s+/).filter((t) => t.length > 0 && t !== '""')
  const first = tokens[0]
  if (first === undefined || first.length === 0) return null
  return first
}

/** Exec 参数（首 token 之外）。 */
export function execArguments(exec: string): string[] {
  return stripExecFieldCodes(exec).split(/\s+/).filter((t) => t.length > 0 && t !== '""').slice(1)
}

/** Exec 首 token 的 basename（运行中匹配用：`Exec 首 token basename === client.class`）。 */
export function execBasename(exec: string): string | null {
  const exe = execExecutable(exec)
  if (exe === null) return null
  const i = exe.lastIndexOf('/')
  return i >= 0 ? exe.slice(i + 1) : exe
}

/** class:<appId> 行 id 前缀（D2）。 */
export const CLASS_HANDLE_PREFIX = 'class:'

/** .desktop 扫描目录（按序；同 id 后扫覆盖先扫——XDG 惯例用户目录在后优先级高）。 */
export function desktopScanDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = ['/usr/share/applications', '/usr/local/share/applications']
  const xdg = env.XDG_DATA_DIRS
  if (typeof xdg === 'string') {
    for (const part of xdg.split(':')) {
      if (part.length > 0) dirs.push(join(part, 'applications'))
    }
  }
  const home = env.HOME ?? homedir()
  dirs.push(join(home, '.local/share/applications'))
  dirs.push(join(home, '.local/share/flatpak/exports/share/applications'))
  dirs.push('/var/lib/flatpak/exports/share/applications')
  return dirs
}

/**
 * 解析单个 .desktop 文件文本为字段 Map。只收 [Desktop Entry] 组的 key——
 * [Desktop Action ...] 等其它组的 key 忽略（Action 不得覆盖 Name/Exec）；
 * 无任何组头的文件视为 Desktop Entry（容忍裸 key 文件）。注释行跳过。
 */
export function parseDesktopText(text: string): Map<string, string> {
  const fields = new Map<string, string>()
  // null = 尚未见到组头（直接收）；true/false = 首个组头后是否处于 [Desktop Entry] 组。
  let inEntryGroup: boolean | null = null
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (line.length === 0 || line.startsWith('#') || line.startsWith(';')) continue
    if (line.startsWith('[') && line.endsWith(']')) {
      inEntryGroup = line.slice(1, -1) === 'Desktop Entry'
      continue
    }
    if (inEntryGroup === false) continue
    const eq = line.indexOf('=')
    if (eq <= 0) continue
    // 同键后行覆盖前行；本地化键（Name[zh_CN]）原样存但不消费（R7：v1 取默认）。
    fields.set(line.slice(0, eq), line.slice(eq + 1))
  }
  return fields
}

/** 跳过规则：Type=Application 以外、NoDisplay=true、Hidden=true。 */
function eligible(fields: Map<string, string>): boolean {
  if ((fields.get('Type') ?? '') !== 'Application') return false
  if ((fields.get('NoDisplay') ?? '').toLowerCase() === 'true') return false
  if ((fields.get('Hidden') ?? '').toLowerCase() === 'true') return false
  return true
}

  /** 一个 DesktopApp 关联的 class 集合（client.class 匹配用）。 */
export function appClassSet(app: DesktopApp): Set<string> {
  const set = new Set<string>()
  set.add(app.id)
  if (app.startupWMClass !== undefined && app.startupWMClass.length > 0) set.add(app.startupWMClass)
  const base = execBasename(app.exec)
  if (base !== null && base.length > 0) set.add(base)
  return set
}

export interface AppRegistryOptions {
  /** .desktop 扫描目录（单测注入 fixtures；缺省 desktopScanDirs()）。 */
  dirs?: string[]
  /** 环境（HOME/XDG_DATA_DIRS；缺省 process.env）。 */
  env?: NodeJS.ProcessEnv
}

/** .desktop 扫描 + 运行中 client 合并。query 每次现查（hyprctl clients 轻量）。 */
export class AppRegistry {
  readonly #query: HyprlandQuery
  readonly #dirs: string[]
  readonly #env: NodeJS.ProcessEnv

  constructor(query: HyprlandQuery, options: AppRegistryOptions = {}) {
    this.#query = query
    this.#dirs = options.dirs ?? desktopScanDirs(options.env ?? process.env)
    this.#env = options.env ?? process.env
  }

  /** 扫描 .desktop 目录（按序去重 by id，后扫覆盖）。不可读目录/文件静默跳过。 */
  async scanDesktopApps(): Promise<DesktopApp[]> {
    const byId = new Map<string, DesktopApp>()
    for (const dir of this.#dirs) {
      let entries: string[]
      try {
        entries = await readdir(dir)
      } catch {
        continue // ENOENT/EACCES：目录不可用，跳过
      }
      for (const entry of entries) {
        if (!entry.endsWith('.desktop')) continue
        let text: string
        try {
          text = await readFile(join(dir, entry), 'utf8')
        } catch {
          continue
        }
        const fields = parseDesktopText(text)
        if (!eligible(fields)) continue
        const id = entry.slice(0, -'.desktop'.length)
        if (id.length === 0) continue
        const name = fields.get('Name')
        const exec = fields.get('Exec') ?? ''
        byId.set(id, {
          id,
          name: name !== undefined && name.length > 0 ? name : id,
          exec,
          ...(fields.get('Icon') !== undefined ? { icon: fields.get('Icon') } : {}),
          ...(fields.get('StartupWMClass') !== undefined
            ? { startupWMClass: fields.get('StartupWMClass') }
            : {}),
          keywords: (fields.get('Keywords') ?? '')
            .split(';')
            .map((k) => k.trim())
            .filter((k) => k.length > 0),
          ...(fields.get('Comment') !== undefined ? { comment: fields.get('Comment') } : {}),
          ...(fields.get('GenericName') !== undefined
            ? { genericName: fields.get('GenericName') }
            : {}),
          dirs: [dir],
        })
      }
    }
    return [...byId.values()]
  }

/** 运行中 client → DesktopApp 匹配（严格 ===）：class/startupWMClass、class/id、initialClass/id、exec basename/class。 */
  #matchClient(client: RawClient, app: DesktopApp): boolean {
    if (app.startupWMClass !== undefined && client.class === app.startupWMClass) return true
    if (client.class === app.id) return true
    if (client.initialClass !== undefined && client.initialClass === app.id) return true
    const base = execBasename(app.exec)
    if (base !== null && client.class === base) return true
    return false
  }

  /** apps + clients → 行集合（listApps/findApps 共用；matched = 已归属 DesktopApp 的 client 地址）。 */
  #buildRows(apps: DesktopApp[], clients: RawClient[]): { rows: AppRow[]; matched: Set<string> } {
    const rows: AppRow[] = []
    const matched = new Set<string>()
    for (const app of apps) {
      const mine = clients.filter((c) => this.#matchClient(c, app))
      if (mine.length > 0) {
        for (const c of mine) matched.add(c.address)
        // pid 取最小；identity = 该 client 的 class。
        const primary = mine.reduce((a, b) => (b.pid < a.pid ? b : a))
        rows.push({
          id: app.id,
          identity: primary.class,
          name: app.name,
          displayName: app.name,
          isRunning: true,
          pid: primary.pid,
        })
      } else {
        rows.push({ id: app.id, identity: null, name: app.name, displayName: app.name, isRunning: false })
      }
    }
    return { rows, matched }
  }

  /** 孤儿（无 .desktop 匹配）client → `class:<x>` 行（同 class 多 client 取 pid 最小一行）。 */
  #orphanRows(clients: RawClient[], matched: Set<string>): AppRow[] {
    const orphans = clients
      .filter((c) => !matched.has(c.address))
      .sort((a, b) => (a.class === b.class ? a.pid - b.pid : a.class < b.class ? -1 : 1))
    const rows: AppRow[] = []
    let lastClass: string | null = null
    for (const client of orphans) {
      if (client.class === lastClass) continue // 同 class 多 client → 一行（pid 最小者已在排序首位）
      lastClass = client.class
      rows.push({
        id: CLASS_HANDLE_PREFIX + client.class,
        identity: client.class,
        name: client.class,
        displayName: client.class,
        isRunning: true,
        pid: client.pid,
      })
    }
    return rows
  }

  /**
   * 全部行：DesktopApp（含运行状态合并）在前（扫描序），无 .desktop 匹配的运行中
   * client 以 `class:<appId>` 行追加（按 class 排序）。
   */
  async listApps(): Promise<AppRow[]> {
    const [apps, clients] = await Promise.all([this.scanDesktopApps(), this.#query.clients()])
    const { rows, matched } = this.#buildRows(apps, clients)
    rows.push(...this.#orphanRows(clients, matched))
    return rows
  }

  /** 匹配质量分（0 = 不匹配）。 */
  #score(app: DesktopApp, q: string): number {
    const name = app.name.toLowerCase()
    const generic = (app.genericName ?? '').toLowerCase()
    const comment = (app.comment ?? '').toLowerCase()
    const execBase = (execBasename(app.exec) ?? '').toLowerCase()
    if (app.id.toLowerCase() === q) return 100
    if (name === q) return 90
    if (name.startsWith(q)) return 80
    if (name.includes(q)) return 70
    if (generic.includes(q) || comment.includes(q)) return 50
    if (app.keywords.some((k) => k.toLowerCase().includes(q))) return 45
    if (execBase.includes(q) || app.id.toLowerCase().includes(q)) return 40
    return 0
  }

/** 对全部行（含 class:<x> 孤儿行）做匹配 + 排序 + 截断。 */
  async findApps(query: string | null, maxAppMatches: number): Promise<AppRow[]> {
    const limit = Number.isFinite(maxAppMatches) && maxAppMatches > 0 ? Math.floor(maxAppMatches) : 1000
    if (query !== null && query.trim().length === 0 && query.length > 0) return [] // 纯空白 → 空数组，不抛错
    const [apps, clients] = await Promise.all([this.scanDesktopApps(), this.#query.clients()])
    const { rows, matched } = this.#buildRows(apps, clients)
    if (query === null || query.length === 0) {
      // 空/缺省 query → 等同 listApps（含孤儿 class:<x> 行）。
      rows.push(...this.#orphanRows(clients, matched))
      return rows.slice(0, limit)
    }
    const q = query.toLowerCase()

    const scored: { row: AppRow; score: number }[] = []
    apps.forEach((app, index) => {
      const score = this.#score(app, q)
      if (score > 0) scored.push({ score, row: rows[index]! })
    })
    // 孤儿 class 行也参与匹配（class 子串）。
    for (const row of this.#orphanRows(clients, matched)) {
      const classLower = (row.identity ?? '').toLowerCase()
      if (classLower.includes(q)) {
        scored.push({ score: classLower === q ? 85 : 30, row })
      }
    }
    scored.sort((a, b) => (b.score === a.score ? (a.row.id < b.row.id ? -1 : 1) : b.score - a.score))
    return scored.slice(0, limit).map((s) => s.row)
  }

  /**
 * selector → 行（顺序）：appHandle（行 id 精确）→ desktop id →
   * appId/class（先认匹配到 DesktopApp 的，否则孤儿行）→ pid（数字）。
   */
  async resolve(selector: string): Promise<AppRow | null> {
    const rows = await this.listApps()
    // 1) appHandle 精确（行 id，含 class:<x>）。
    const byHandle = rows.find((r) => r.id === selector)
    if (byHandle !== undefined) return byHandle
    // 2) appId/class：运行中 client 的 class/initialClass（desktop id 精确已被步骤 1 覆盖）。
    const clients = await this.#query.clients()
    const hit = clients.find((c) => c.class === selector || c.initialClass === selector)
    if (hit !== undefined) {
      // 该 client 若已匹配某 DesktopApp → 其行（appHandle=desktop id）；否则孤儿行。
      const apps = await this.scanDesktopApps()
      for (const app of apps) {
        if (this.#matchClient(hit, app)) {
          const row = rows.find((r) => r.id === app.id)
          if (row !== undefined) return row
        }
      }
      const orphan = rows.find((r) => r.id === CLASS_HANDLE_PREFIX + hit.class)
      if (orphan !== undefined) return orphan
      return {
        id: CLASS_HANDLE_PREFIX + hit.class,
        identity: hit.class,
        name: hit.class,
        displayName: hit.class,
        isRunning: true,
        pid: hit.pid,
      }
    }
    // 3) pid（数字）。
    if (/^\d+$/.test(selector)) {
      const pid = Number(selector)
      const byPid = clients.find((c) => c.pid === pid)
      if (byPid !== undefined) {
        const apps = await this.scanDesktopApps()
        for (const app of apps) {
          if (this.#matchClient(byPid, app)) {
            const row = rows.find((r) => r.id === app.id)
            if (row !== undefined) return row
          }
        }
        return {
          id: CLASS_HANDLE_PREFIX + byPid.class,
          identity: byPid.class,
          name: byPid.class,
          displayName: byPid.class,
          isRunning: true,
          pid: byPid.pid,
        }
      }
    }
    return null
  }

  /** appHandle → 该应用的 class 集合（desktop id/startupWMClass/exec basename；class:<x> → {x}）。 */
  async classSetFor(appHandle: string): Promise<Set<string>> {
    if (appHandle.startsWith(CLASS_HANDLE_PREFIX)) {
      return new Set([appHandle.slice(CLASS_HANDLE_PREFIX.length)])
    }
    const apps = await this.scanDesktopApps()
    const app = apps.find((a) => a.id === appHandle)
    if (app !== undefined) return appClassSet(app)
    // 未知 handle：空集（listWindows/getState 过滤时全部窗口标 cacheOnly）。
    return new Set()
  }

/** appHandle → 该应用的窗口。state 缺省时全量重查。 */
  async windowsFor(appHandle: string, state?: DesktopState): Promise<WindowInfo[]> {
    const classes = await this.classSetFor(appHandle)
    if (classes.size === 0) return []
    const s = state ?? (await this.#query.fullState())
    return s.windows.filter((w) => classes.has(w.appId))
  }

  /** appHandle → authorization.id（D3：sha256(<desktopId 或 appId>) 64 位小写 hex，确定性）。 */
  authorizationId(appHandle: string): string {
    const key = appHandle.startsWith(CLASS_HANDLE_PREFIX)
      ? appHandle.slice(CLASS_HANDLE_PREFIX.length)
      : appHandle
    return createHash('sha256').update(key).digest('hex')
  }

  /** 环境访问（launchApp 需要 HOME/XDG；D13：scrubbedParentEnv 保留这些）。 */
  get env(): NodeJS.ProcessEnv {
    return this.#env
  }

  /**
 * appHandle → DesktopApp（launchApp 需要 Exec 解析）。
   * `class:<x>` 孤儿行或未知 handle → null（无 .desktop Exec；dispatch 侧据此决定备路径）。
   */
  async desktopAppFor(appHandle: string): Promise<DesktopApp | null> {
    if (appHandle.startsWith(CLASS_HANDLE_PREFIX)) return null
    const apps = await this.scanDesktopApps()
    return apps.find((a) => a.id === appHandle) ?? null
  }
}

/**
 * launchApp 注入的 a11y 环境变量。
 * helper 自己 spawn 子进程时注入，不经 channel env（D13）。
 */
export const A11Y_LAUNCH_ENV: Readonly<Record<string, string>> = {
  QT_ACCESSIBILITY: '1',
  QT_LINUX_ACCESSIBILITY_ALWAYS_ON: '1',
  GNOME_ACCESSIBILITY: '1',
  ACCESSIBILITY_ENABLED: '1',
}

/** Chromium 系追加的 a11y 标志。 */
export const CHROMIUM_A11Y_FLAG = '--force-renderer-accessibility'

/** 可执行文件名是否 Chromium/Electron 系（含 electron/Chromium 系）。 */
export function isChromiumLikeExecutable(executable: string): boolean {
  const i = executable.lastIndexOf('/')
  const base = (i >= 0 ? executable.slice(i + 1) : executable).toLowerCase()
  return (
    base.includes('electron') ||
    base.includes('chrom') ||
    base.includes('brave') ||
    base.includes('vivaldi') ||
    base.startsWith('opera') ||
    base === 'microsoft-edge' ||
    base === 'edge'
  )
}

/**
 * detached spawn：detached:true、stdio:'ignore'、unref。
 * 'spawn' 事件到达（或 1s 内无 error）即 resolve；'error'（ENOENT/EACCES 等）→ reject。
 * dispatch 侧 catch → Lua 备路径。
 */
export function spawnDetached(
  executable: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(executable, args, { detached: true, stdio: 'ignore', env })
    let settled = false
    const failTimer = setTimeout(() => {
      // 1s 内既无 'spawn' 也无 'error'：进程已创建（spawn 事件理论上必达），视为启动成功。
      if (!settled) {
        settled = true
        resolve()
      }
    }, 1000)
    failTimer.unref()
    child.once('error', (error: Error) => {
      if (settled) return
      settled = true
      clearTimeout(failTimer)
      reject(error)
    })
    child.once('spawn', () => {
      if (settled) return
      settled = true
      clearTimeout(failTimer)
      resolve()
    })
    child.unref()
  })
}
