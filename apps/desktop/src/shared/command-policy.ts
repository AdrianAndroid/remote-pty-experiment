/**
 * 命令策略：Agent 要往终端里敲一条命令之前，先在本地判断一次「该不该问人」。
 *
 * 纯函数、无副作用、不依赖 electron —— 这样能直接用 node --test 跑，
 * 也保证「白名单命中」是本地判断，不问模型、不看网络。
 *
 * 判定口径（docs/38 决策）：
 *   read   —— 只读命令（ls/cat/rg/git status…），白名单命中，直接执行不确认
 *   write  —— 会产生副作用但常规（构建、测试、输出类），白名单命中时也不确认
 *   danger —— 破坏性/不可撤销，永远要人工确认，且界面上高亮
 *
 * 关键点：管道与 `&&` / `;` 要拆开看，**任意一段危险即整体危险**。
 * `curl example.com | sh` 这种，只看第一段会误判成只读。
 */

export type CommandRisk = 'read' | 'write' | 'danger'

export interface CommandVerdict {
  risk: CommandRisk
  /** true = 必须先让用户确认才能写进终端 */
  confirm: boolean
  /** 给人看的一句话，说明为什么这么判 */
  reason: string
  /** 触发的命令段（危险时给出，用于界面高亮定位） */
  segment?: string
}

/** 只读类：看一眼就跑，不改任何东西。 */
const READ_COMMANDS = new Set([
  'ls',
  'pwd',
  'cd',
  'cat',
  'head',
  'tail',
  'wc',
  'file',
  'stat',
  'rg',
  'grep',
  'find',
  'ps',
  'whoami',
  'date',
  'uname',
  'which',
  'type',
  'diff'
])

/** 输出类：不碰文件系统，但会把内容打到屏幕上（可能含密钥）。 */
const OUTPUT_COMMANDS = new Set(['echo', 'printf', 'env', 'printenv', 'set'])

/** 构建与测试：会写构建产物，但属于日常操作，白名单命中即直跑。 */
const BUILD_COMMANDS = new Set(['pnpm', 'npm', 'npx', 'tsc', 'vitest', 'jest', 'make', 'cargo'])

/** 这些子命令才算只读；`git clean` / `git reset` 落到默认分支（要确认）。 */
const READ_SUBCOMMANDS: Record<string, Set<string>> = {
  git: new Set(['status', 'diff', 'log', 'show', 'branch', 'remote', 'rev-parse', 'blame']),
  docker: new Set(['ps', 'images', 'logs', 'inspect', 'version']),
  kubectl: new Set(['get', 'describe', 'logs']),
  systemctl: new Set(['status']),
  node: new Set(['-v', '--version'])
}

/** 一票否决：只放「跨段/无法定位到单条命令」的模式，命令名相关的判定在 classifySegment 里做。 */
const DANGER_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /:\s*\(\s*\)\s*\{.*\}\s*;?\s*:/, reason: '疑似 fork 炸弹' },
  { re: /\$\([^)]*\)|`[^`]*`/, reason: '含命令替换，实际执行内容无法静态判断' },
  { re: />\s*\/dev\/(sd|nvme|disk)/, reason: '重定向到块设备' }
]

/** 分隔符优先级：越靠前越先拆。 */
const SEPARATORS = ['||', '&&', ';', '\n', '|', '&']

/** 去掉引号影响的分词（够用就好：只处理单双引号与反斜杠转义）。 */
export function splitArgs(segment: string): string[] {
  const out: string[] = []
  let cur = ''
  let quote: '"' | "'" | '' = ''
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i]
    if (quote) {
      if (ch === quote) quote = ''
      else if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        i += 1
        cur += segment[i]
      } else cur += ch
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      continue
    }
    if (ch === '\\' && i + 1 < segment.length) {
      i += 1
      cur += segment[i]
      continue
    }
    if (/\s/.test(ch)) {
      if (cur) {
        out.push(cur)
        cur = ''
      }
      continue
    }
    cur += ch
  }
  if (cur) out.push(cur)
  return out
}

/** 把一条命令行按顶层分隔符拆段（引号内的分隔符不算）。 */
export function splitSegments(command: string): string[] {
  const segments: string[] = []
  let cur = ''
  let quote: '"' | "'" | '' = ''
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]
    if (quote) {
      cur += ch
      if (ch === '\\' && quote === '"' && i + 1 < command.length) {
        i += 1
        cur += command[i]
      } else if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      cur += ch
      continue
    }
    // `2>&1` / `>&2` 里的 `&` 是重定向的一部分，不是后台执行符：
    // 当成分隔符会把 `2>&1` 劈出一个孤立的 "1"，被误判成未知命令。
    if (ch === '&' && (command[i - 1] === '>' || /[0-9-]/.test(command[i + 1] ?? ''))) {
      cur += ch
      continue
    }
    const hit = SEPARATORS.find((s) => command.startsWith(s, i))
    if (hit) {
      if (cur.trim()) segments.push(cur.trim())
      cur = ''
      i += hit.length - 1
      continue
    }
    cur += ch
  }
  if (cur.trim()) segments.push(cur.trim())
  return segments
}

/** 去掉 `FOO=bar` 这类前置环境变量赋值，拿到真正的命令名。 */
function stripAssignments(args: string[]): string[] {
  let i = 0
  while (i < args.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(args[i])) i += 1
  return args.slice(i)
}

function baseName(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1] || path
}

/** 单个命令段的风险；不含管道级别的判断。 */
function classifySegment(segment: string): CommandVerdict {
  const args = stripAssignments(splitArgs(segment))
  if (args.length === 0) return { risk: 'write', confirm: true, reason: '空命令', segment }

  const bin = baseName(args[0])
  const rest = args.slice(1)
  const sub = (rest[0] || '').toLowerCase()
  const flags = rest.filter((a) => a.startsWith('-'))

  // 包一层就跑的包装器：`xargs rm -rf` 真正执行的是后面那条，别被外壳骗过去。
  const WRAPPERS = new Set(['xargs', 'nohup', 'time', 'command', 'exec', 'env'])
  if (WRAPPERS.has(bin)) {
    // 只跳过包装器自己的前置开关（`xargs -0`），后面原样交给内层判定，
    // 不能把 `rm -rf` 的 `-rf` 一起当成包装器开关吃掉。
    let i = 0
    while (i < rest.length && rest[i].startsWith('-')) i += 1
    const inner = rest.slice(i)
    if (inner.length > 0) {
      const verdict = classifySegment(inner.join(' '))
      return { ...verdict, segment: verdict.segment ?? segment }
    }
  }

  // 危险命令名本身（不看参数）：提权、抹盘、关机、动态执行。
  if (bin === 'sudo' || bin === 'su') {
    return { risk: 'danger', confirm: true, reason: '需要提权', segment }
  }
  if (/^mkfs(\.|$)/.test(bin) || bin === 'dd' || bin === 'fdisk' || bin === 'parted') {
    return { risk: 'danger', confirm: true, reason: `危险命令：${bin}`, segment }
  }
  if (bin === 'diskutil' && rest.some((a) => /erase/i.test(a))) {
    return { risk: 'danger', confirm: true, reason: '抹盘', segment }
  }
  if (bin === 'shutdown' || bin === 'reboot' || bin === 'halt') {
    return { risk: 'danger', confirm: true, reason: '关机/重启', segment }
  }
  if (bin === 'eval') {
    return { risk: 'danger', confirm: true, reason: 'eval 动态执行', segment }
  }

  // rm：只有「递归 + 强制」同时出现才是 danger；单个 -r 或 -f 走 write+确认。
  if (bin === 'rm') {
    const recursive = flags.some((f) => f === '--recursive' || /^-[a-zA-Z]*[rR][a-zA-Z]*$/.test(f))
    const force = flags.some((f) => f === '--force' || /^-[a-zA-Z]*f[a-zA-Z]*$/.test(f))
    if (rest.includes('--no-preserve-root')) {
      return { risk: 'danger', confirm: true, reason: '删除根目录保护', segment }
    }
    if (recursive && force) {
      return { risk: 'danger', confirm: true, reason: '递归强制删除', segment }
    }
    return { risk: 'write', confirm: true, reason: 'rm：删除文件', segment }
  }

  if (bin === 'chmod') {
    const recursive = flags.some((f) => f === '--recursive' || /^-[a-zA-Z]*R/.test(f))
    const rootTarget = rest.includes('/')
    const wideMode = rest.some((a) => a === '777' || a === '0777')
    if (recursive && wideMode && rootTarget) {
      return { risk: 'danger', confirm: true, reason: '把根目录改成 777', segment }
    }
  }
  if (bin === 'chown') {
    const recursive = flags.some((f) => f === '--recursive' || /^-[a-zA-Z]*R/.test(f))
    if (recursive && rest.includes('/')) {
      return { risk: 'danger', confirm: true, reason: '递归改根目录属主', segment }
    }
  }

  if (bin === 'git') {
    const forcePush = sub === 'push' && rest.some((a) => a === '--force' || a === '-f' || a === '--force-with-lease')
    if (forcePush) return { risk: 'danger', confirm: true, reason: '强推远端分支', segment }
    if (sub === 'clean') return { risk: 'danger', confirm: true, reason: '丢弃未跟踪文件', segment }
    if (sub === 'reset' && rest.includes('--hard')) {
      return { risk: 'danger', confirm: true, reason: '丢弃本地改动', segment }
    }
  }

  // 重定向写文件（> / >>），例外：/dev/null、/dev/stdout
  const redirect = /(>>?)\s*([^\s;|&]+)/.exec(segment)
  if (redirect) {
    const target = redirect[2]
    if (!/^\/dev\/(null|stdout|stderr)$/.test(target)) {
      return { risk: 'write', confirm: true, reason: `重定向写入 ${target}`, segment }
    }
  }

  if (OUTPUT_COMMANDS.has(bin)) {
    // env / set 会把环境变量打到屏幕上，可能含密钥，但仍然不改任何东西。
    return { risk: 'read', confirm: false, reason: `${bin}：输出类命令`, segment }
  }

  if (READ_COMMANDS.has(bin)) {
    return { risk: 'read', confirm: false, reason: `${bin}：只读命令`, segment }
  }

  if (bin in READ_SUBCOMMANDS) {
    const allowed = READ_SUBCOMMANDS[bin]
    if (allowed.has(sub)) return { risk: 'read', confirm: false, reason: `${bin} ${sub}：只读子命令`, segment }
    return { risk: 'write', confirm: true, reason: `${bin} ${sub || ''}：不在只读子命令里`, segment }
  }

  if (BUILD_COMMANDS.has(bin)) {
    return { risk: 'write', confirm: false, reason: `${bin}：构建/测试命令`, segment }
  }

  if (bin === 'node' && (sub === '-v' || sub === '--version')) {
    return { risk: 'read', confirm: false, reason: 'node 版本查询', segment }
  }

  if (bin === 'rm' || bin === 'mv' || bin === 'cp' || bin === 'chmod' || bin === 'chown' || bin === 'ln') {
    return { risk: 'write', confirm: true, reason: `${bin}：改动文件系统`, segment }
  }

  return { risk: 'write', confirm: true, reason: `${bin}：未知命令，按需确认处理`, segment }
}

/**
 * 判定一条完整命令行。
 *
 * 顺序：先整体扫危险模式（跨段的组合也算，比如 `curl … | sh`），
 * 再逐段判定取最严的一档。
 */
export function classify(command: string): CommandVerdict {
  const text = command.trim()
  if (!text) return { risk: 'write', confirm: true, reason: '空命令' }

  for (const rule of DANGER_PATTERNS) {
    if (rule.re.test(text)) {
      return { risk: 'danger', confirm: true, reason: rule.reason, segment: text }
    }
  }

  const segments = splitSegments(text)

  // 管道链：`curl … | sh` 这种，单看每段都不危险，合起来等于「执行网上下载的脚本」。
  const fetched = segments.some((s) => /^(curl|wget)\b/.test(s.trim()))
  const pipedToShell = segments.some((s) => /^(sudo\s+)?(ba|z|k)?sh\b/.test(s.trim()))
  if (fetched && pipedToShell) {
    return { risk: 'danger', confirm: true, reason: '从网络直接执行脚本', segment: text }
  }

  let worst: CommandVerdict = { risk: 'read', confirm: false, reason: '空' }
  const rank: Record<CommandRisk, number> = { read: 0, write: 1, danger: 2 }

  for (const segment of segments) {
    const verdict = classifySegment(segment)
    if (rank[verdict.risk] > rank[worst.risk]) worst = verdict
  }

  // 白名单多段拼起来（如 `cd x && pnpm test`）只要有一段要确认，整体就要确认。
  const needsConfirm = segments.some((s) => classifySegment(s).confirm)
  return { ...worst, confirm: worst.confirm || needsConfirm }
}

/** 只读会话里能不能写：任何风险都算写，一律不许。 */
export function canWriteInReadOnly(): false {
  return false
}
/** 执行前的一道闸：这条命令是直接跑、要问一句、还是直接拒。 */
export type GateAction = 'run' | 'confirm' | 'reject'

export interface GateDecision {
  action: GateAction
  verdict: CommandVerdict
}

/**
 * 纯策略：不碰终端、不碰 IPC，方便单测，也保证主进程和渲染层用同一套口径。
 *
 * - 只读会话：只要不是纯只读命令，直接 reject（不是让用户确认——只读就是只读）。
 * - 本机终端 + 白名单纯只读：run。
 * - 其余（写操作、危险命令、对方共享终端）：confirm。
 */
export function gateCommand(
  command: string,
  opts: { readOnly: boolean; owned: boolean }
): GateDecision {
  const verdict = classify(command)
  if (opts.readOnly && verdict.risk !== 'read') return { action: 'reject', verdict }
  if (verdict.risk === 'read' && !verdict.confirm && opts.owned) return { action: 'run', verdict }
  return { action: 'confirm', verdict }
}
