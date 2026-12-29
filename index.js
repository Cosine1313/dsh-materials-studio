/**
 * dsh-materials-studio —— 在 DeepSeek Harness 里直接驱动本机 BIOVIA Materials Studio。
 *
 * 宿主插件（Host-only bundle）：注册一组原生工具 + 一个 bundled skill。
 * 所有重活都在 skills/materials-studio-automation/bin/ 的 Python 脚本里
 * （版本探测、Perl 渲染、RunMatScript 无头执行、结果判据、批量调度），
 * 这里只负责：找解释器、拼命令行、跑进程、解析 JSON、把结果投影成模型可读内容。
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

/** Loader 诊断用的插件名。 */
export const name = 'materials-studio'

/** 依赖的宿主服务：工具注册表（skills 服务按需软取，缺失不影响激活）。 */
export const inject = ['tools', 'skills']

const PLUGIN_DIR = path.dirname(fileURLToPath(import.meta.url))
const SKILL_DIR = path.join(PLUGIN_DIR, 'skills', 'materials-studio-automation')
const BIN_DIR = path.join(SKILL_DIR, 'bin')
const KIT = path.join(BIN_DIR, 'ms_kit.py')
const LAUNCH = path.join(BIN_DIR, 'launch.py')
const PREFLIGHT = path.join(BIN_DIR, 'preflight.py')
const BATCH = path.join(BIN_DIR, 'batch_run.py')
const VERIFY = path.join(BIN_DIR, 'verify_results.py')

const EXIT_OK = 0
const EXIT_ARG = 1
const EXIT_RUN = 2
const EXIT_ENV = 3

const STAGE_LABEL = {
  env: '环境',
  prepare: '参数/路径',
  run: '计算',
  verify: '结果判据',
  status: '状态',
  cases: '案例',
  jobs: '任务',
  batch: '批量',
  tools: '工具',
  aborted: '已取消',
  timeout: '超时',
}

const TIMEOUT_STATUS_MS = 120_000
const TIMEOUT_PREFLIGHT_MS = 300_000
const TIMEOUT_RUN_MS = 3_600_000
const TIMEOUT_BATCH_MS = 7_200_000

/** 允许通过 materials_studio_tools 调用的 bin 脚本白名单（不带 .py）。 */
const KIT_TOOLS = {
  verify_results: '按 rc + 日志 + CSV 数值/收敛标志判定一次运行的结果（不重跑计算）。',
  result_summary: '把多个 workdir 的 verify_report.json 汇总成 CSV/JSON 表格。',
  visualize_results: '纯标准库把 .xcd / .bands / CSV 画成 SVG 曲线 + 汇总 HTML 报告。',
  pl_syntax: '用 MS 自带 Perl + 桩 MaterialsScript.pm 做真实 perl -c 语法校验（不耗 License）。',
  calibrate_ms2026: '探测/写入 MS 2026 路径、查看校准状态、用真机证据写校准标记。',
  api_discover: '扫本机 MS API 文档，把某个性质/方法分成 documented/named/deprecated/none 四态。',
  cluster_adapter: 'Windows↔Linux 路径映射 + SLURM/PBS 作业脚本生成（只生成不执行）。',
  dftb_offline: '完全离线跑 DFTB+（不依赖 MS 服务端），支持 .xsd/.cif/.car/.msi/.pdb/.mol2。',
  copyscript_diff: '把 GUI Copy Script 导出的脚本与内置案例基线做漂移比对。',
  unpack_skflib: '解包 .skflib 成 skf 参数库目录（供 dftb_offline 使用）。',
  selftest: 'skill 包一键自检门禁（编译 + 环境 + 案例语法 + 判据 + 包完整性 + 版本一致性）。',
}

// ---------------------------------------------------------------------------
// 解释器探测
// ---------------------------------------------------------------------------

/** @type {Promise<{exe: string, prefixArgs: string[], tried?: object[]} | {exe: null, prefixArgs: string[], tried: object[]}> | null} */
let pythonPromise = null

function pythonCandidates(config) {
  const out = []
  const push = (exe, prefixArgs = []) => {
    if (typeof exe !== 'string' || exe.trim() === '') return
    if (!out.some((c) => c.exe.toLowerCase() === exe.toLowerCase() && c.prefixArgs.join(' ') === prefixArgs.join(' '))) {
      out.push({ exe, prefixArgs })
    }
  }

  push(config?.pythonPath)
  push(process.env.MS_AUTOMATION_PYTHON)
  push(process.env.MATERIALS_STUDIO_PYTHON)

  // py 启动器：`py -3` 会挑最新 3.x，是这台机器上最稳的入口。
  const pyLauncher = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'py.exe')
  if (fs.existsSync(pyLauncher)) push(pyLauncher, ['-3'])

  const localAppData = process.env.LOCALAPPDATA
  if (localAppData) {
    const root = path.join(localAppData, 'Programs', 'Python')
    for (const entry of safeReaddir(root)) {
      if (/^Python3/i.test(entry)) push(path.join(root, entry, 'python.exe'))
    }
  }
  for (const driveRoot of ['C:\\', 'D:\\']) {
    for (const entry of safeReaddir(driveRoot)) {
      if (/^Python3/i.test(entry)) push(path.join(driveRoot, entry, 'python.exe'))
    }
    for (const entry of safeReaddir(path.join(driveRoot, 'Program Files'))) {
      if (/^Python3/i.test(entry)) push(path.join(driveRoot, 'Program Files', entry, 'python.exe'))
    }
  }
  push('python')
  return out
}

function safeReaddir(dir) {
  try {
    return fs.readdirSync(dir)
  } catch {
    return []
  }
}

const PROBE_CODE = 'import sys;print(sys.executable)'

async function probePython(config) {
  const tried = []
  for (const candidate of pythonCandidates(config)) {
    const result = await runProcess(candidate.exe, [...candidate.prefixArgs, '-c', PROBE_CODE], {
      timeoutMs: 25_000,
    })
    if (result.code === 0) {
      const exe = (result.stdout.trim().split(/\r?\n/).pop() ?? '').trim()
      return { exe: exe || candidate.exe, prefixArgs: [], tried }
    }
    tried.push({ exe: candidate.exe, error: (result.stderr || result.error || `exit ${result.code}`).trim().slice(0, 200) })
  }
  return { exe: null, prefixArgs: [], tried }
}

function resolvePython(config) {
  if (pythonPromise === null) {
    pythonPromise = probePython(config).catch((error) => {
      pythonPromise = null
      throw error
    })
  }
  return pythonPromise
}

// ---------------------------------------------------------------------------
// 进程执行
// ---------------------------------------------------------------------------

/**
 * 跑一个子进程并收集输出。超时或取消时杀掉进程树。
 * @returns {Promise<{code: number|null, stdout: string, stderr: string, timedOut: boolean, aborted: boolean, error?: string}>}
 */
function runProcess(exe, args, { cwd, env, timeoutMs = TIMEOUT_STATUS_MS, signal } = {}) {
  return new Promise((resolve) => {
    let child
    try {
      child = spawn(exe, args, {
        cwd,
        env: {
          ...process.env,
          ...env,
          PYTHONIOENCODING: 'utf-8',
          PYTHONUTF8: '1',
          // 不让 Python 往 skill 目录里写 __pycache__（保持包干净、避免发布被打包检查拦下）。
          PYTHONDONTWRITEBYTECODE: '1',
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch (error) {
      resolve({ code: null, stdout: '', stderr: '', timedOut: false, aborted: false, error: errorMessage(error) })
      return
    }

    let stdout = ''
    let stderr = ''
    let timedOut = false
    let aborted = false
    let settled = false

    const finish = (payload) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (signal) signal.removeEventListener('abort', onAbort)
      resolve(payload)
    }

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => {
      stdout += chunk
      if (stdout.length > 4_000_000) stdout = stdout.slice(-2_000_000)
    })
    child.stderr?.on('data', (chunk) => {
      stderr += chunk
      if (stderr.length > 1_000_000) stderr = stderr.slice(-500_000)
    })

    const killTree = () => {
      if (child.pid === undefined) return
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        } else {
          child.kill('SIGKILL')
        }
      } catch {
        /* 已经退出 */
      }
    }

    const timer = setTimeout(() => {
      timedOut = true
      killTree()
    }, timeoutMs)

    const onAbort = () => {
      aborted = true
      killTree()
    }
    if (signal) {
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (error) => {
      finish({ code: null, stdout, stderr, timedOut, aborted, error: errorMessage(error) })
    })
    child.on('close', (code) => {
      finish({ code, stdout, stderr, timedOut, aborted })
    })
  })
}

function errorMessage(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

// ---------------------------------------------------------------------------
// 结果解析
// ---------------------------------------------------------------------------

/** ms_kit.py 的 stdout 只应有一个 JSON 对象；这里容忍前后杂音。 */
function parseJsonLoose(text) {
  const trimmed = (text ?? '').trim()
  if (trimmed === '') return undefined
  try {
    return JSON.parse(trimmed)
  } catch {
    /* 继续尝试 */
  }
  const first = trimmed.indexOf('{')
  const last = trimmed.lastIndexOf('}')
  if (first >= 0 && last > first) {
    try {
      return JSON.parse(trimmed.slice(first, last + 1))
    } catch {
      /* 继续尝试 */
    }
  }
  const lines = trimmed.split(/\r?\n/).reverse()
  for (const line of lines) {
    const candidate = line.trim()
    if (!candidate.startsWith('{') || !candidate.endsWith('}')) continue
    try {
      return JSON.parse(candidate)
    } catch {
      /* 下一行 */
    }
  }
  return undefined
}

function tail(text, limit = 1500) {
  const value = (text ?? '').trim()
  if (value.length <= limit) return value
  return `…${value.slice(-limit)}`
}

function jsonValue(value) {
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// 公共：路径 / 输出根 / 结果装配
// ---------------------------------------------------------------------------

function workdirOf(exec) {
  const cwd = exec?.agent?.session?.header?.cwd
  if (typeof cwd === 'string' && cwd !== '') return cwd
  return process.cwd()
}

function resolvePath(workdir, value) {
  if (typeof value !== 'string' || value.trim() === '') return value
  return path.isAbsolute(value) ? value : path.resolve(workdir, value)
}

function outputsRootOf(args, config) {
  const raw = args?.outputsRoot ?? config?.outputsRoot
  if (typeof raw === 'string' && raw.trim() !== '') return path.resolve(os.homedir(), raw)
  return path.join(os.homedir(), 'ms_automation_outputs')
}

function pushFlag(argv, flag, value) {
  if (value === undefined || value === null || value === '') return
  argv.push(flag, String(value))
}

function pushBool(argv, flag, value) {
  if (value === true) argv.push(flag)
}

function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** 在工作目录里（含 is_dirty 触发的子目录）找最新的 run_manifest.json。 */
function findManifest(workdir) {
  const direct = path.join(workdir, 'run_manifest.json')
  if (fs.existsSync(direct)) return direct
  let best
  let bestTime = -1
  for (const entry of safeReaddir(workdir)) {
    const sub = path.join(workdir, entry, 'run_manifest.json')
    if (!fs.existsSync(sub)) continue
    try {
      const mtime = fs.statSync(sub).mtimeMs
      if (mtime > bestTime) {
        bestTime = mtime
        best = sub
      }
    } catch {
      /* 忽略 */
    }
  }
  return best
}

function listArtifacts(dir) {
  const out = []
  for (const entry of safeReaddir(dir)) {
    const full = path.join(dir, entry)
    try {
      const stat = fs.statSync(full)
      if (!stat.isFile()) continue
      if (!/\.(csv|xcd|bands|xsd|stp|out|pl|log|json|svg|html)$/i.test(entry)) continue
      if (/^(run_manifest|verify_report)\.json$/i.test(entry)) continue
      out.push({ name: entry, bytes: stat.size })
    } catch {
      /* 忽略 */
    }
  }
  return out.sort((a, b) => b.bytes - a.bytes)
}

/** 一次 launch.py 跑完后，把结构化产物（manifest + 判据 + 文件清单）挂回来。 */
function collectRun(workdir) {
  const manifestPath = findManifest(workdir)
  if (!manifestPath) return undefined
  const dir = path.dirname(manifestPath)
  const manifest = readJsonFile(manifestPath)
  const verify = readJsonFile(path.join(dir, 'verify_report.json'))
  return {
    workdir: dir,
    manifest,
    verify,
    verdict: manifest?.verdict ?? verify?.verdict ?? 'NOT_VERIFIED',
    rc: manifest?.rc,
    elapsedS: manifest?.elapsed_s,
    artifacts: listArtifacts(dir),
  }
}

// ---------------------------------------------------------------------------
// kit 调用
// ---------------------------------------------------------------------------

/**
 * 跑 bin/ 下的一个 Python 脚本。
 * @returns {Promise<{ok: boolean, exitCode: number|null, stage: string, error?: string, message?: string,
 *   data?: object, stderr?: string, command: string, tried?: object[]}>}
 */
async function runScript(scriptPath, argv, { exec, config, timeoutMs, stage, parseJson = false, cwd }) {
  const python = await resolvePython(config)
  const command = [python.exe ?? '(python)', ...(python.prefixArgs ?? []), scriptPath, ...argv].join(' ')
  if (!python.exe) {
    return {
      ok: false,
      exitCode: EXIT_ENV,
      stage: 'env',
      error:
        '没有找到可用的 Python 3 解释器。插件需要 py -3 或 PATH 上的 python。' +
        '也可以用插件配置 pythonPath 指定绝对路径。',
      tried: python.tried ?? [],
      command,
    }
  }

  const result = await runProcess(python.exe, [...(python.prefixArgs ?? []), scriptPath, ...argv], {
    cwd: cwd ?? workdirOf(exec),
    timeoutMs,
    signal: exec?.signal,
  })

  const base = { command, exitCode: result.code, stage }
  if (result.aborted) return { ...base, ok: false, stage: 'aborted', error: '任务已被取消。' }
  if (result.timedOut) {
    return {
      ...base,
      ok: false,
      stage: 'timeout',
      error: `脚本超时（${Math.round(timeoutMs / 1000)}s）后被终止。`,
      stderr: tail(result.stderr),
    }
  }
  if (result.error) return { ...base, ok: false, stage: 'env', error: result.error }

  const payload = parseJson ? parseJsonLoose(result.stdout) : undefined
  const ok = result.code === EXIT_OK && (payload === undefined || payload?.ok !== false)

  const out = { ...base, ok, data: payload }
  if (payload?.error && typeof payload.error === 'string') out.error = payload.error
  if (payload?.message && typeof payload.message === 'string') out.message = payload.message
  if (!ok && result.stderr.trim() !== '') out.stderr = tail(result.stderr)
  else if (ok && result.stderr.trim() !== '') out.stderr = tail(result.stderr, 600)
  // 解析失败时 stdout 是唯一的线索，一律留尾部（含 --help 之类的纯文本输出）。
  out.stdout = tail(result.stdout, 6000)
  return out
}

function kit(subcommand, argv, options) {
  return runScript(KIT, [subcommand, ...argv], { parseJson: true, ...options })
}

// ---------------------------------------------------------------------------
// 渲染
// ---------------------------------------------------------------------------

function renderChecks(checks) {
  if (!Array.isArray(checks) || checks.length === 0) return []
  return checks.map((c) => `  ${c.ok ? '✔' : '✘'} ${c.name}${c.detail ? ` — ${c.detail}` : ''}`)
}

function renderStatus(data) {
  const lines = []
  const ms = data.ms ?? {}
  const installed = Array.isArray(ms.installed) && ms.installed.length > 0 ? ms.installed.join(', ') : '（无）'
  lines.push(`Materials Studio 环境：${ms.chosen ?? '未识别'}${ms.language ? `（${ms.language} 路径，脚本后缀 ${ms.ext}）` : ''}`)
  lines.push(`  已装版本：${installed}`)
  lines.push(`  许可目录：${ms.license || '（未探测到）'}`)
  if (ms.perl) lines.push(`  Perl 引擎：${ms.perl.runmatscript || '（未找到 RunMatScript.bat）'}`)
  if (ms.python) lines.push(`  MS Python：${ms.python.exe || '（未找到）'}`)
  lines.push(`  CPU：${data.cpuVendor}${data.amdQuantumWarning ? '（AMD：MS 2017 量子模块需走 32 位引擎，插件会自动告警）' : ''}`)
  lines.push(`  案例：Perl ${data.cases?.perl ?? '?'} 个 / Python 模板 ${data.cases?.python ?? '?'} 个`)
  lines.push(`  输出根目录：${data.outputsRoot}`)
  lines.push('')
  lines.push('体检：')
  for (const line of renderChecks(data.checks)) lines.push(line)
  lines.push('')
  lines.push(`结论：${data.ready ? '环境就绪，可以直接跑计算。' : '有未就绪项，先修上方 ✘ 项。'}`)
  const runs = Array.isArray(data.recentRuns) ? data.recentRuns : []
  if (runs.length > 0) {
    lines.push('')
    lines.push('最近运行：')
    for (const run of runs.slice(0, 8)) {
      lines.push(`  · ${run.case ?? '?'} [${run.verdict}] rc=${run.rc ?? '?'} ${run.elapsedS ?? '?'}s  ${run.workdir}`)
    }
  }
  return lines.join('\n')
}

function renderCases(data) {
  const lines = []
  const perl = Array.isArray(data.perl) ? data.perl : []
  const py = Array.isArray(data.python) ? data.python : []
  if (perl.length > 0) {
    lines.push(`Perl 案例（${perl.length} 个，launch.py --case <名>）：`)
    for (const row of perl) {
      const flags = [row.pythonTwin ? '有 .py 双胞胎' : null, row.amd32Only ? 'MS2017 AMD32 专属' : null]
        .filter(Boolean)
        .join('，')
      const head = `  · ${row.name}${row.module ? `  [${row.module}${row.task ? `/${row.task}` : ''}]` : ''}`
      lines.push(`${head}${row.input ? `  输入示例 ${row.input}` : ''}${row.note ? `  — ${row.note}` : ''}${flags ? `（${flags}）` : ''}`)
    }
  }
  if (py.length > 0) {
    lines.push('')
    lines.push(`Python 模板（${py.length} 个，MS 2026+ 分支，需先校准）：`)
    lines.push('  ' + py.map((row) => row.name).join(', '))
  }
  if (lines.length === 0) lines.push('没有匹配的案例。')
  if (data.note) {
    lines.push('')
    lines.push(data.note)
  }
  return lines.join('\n')
}

/**
 * 解读 preflight.py 的输出。
 *
 * preflight.py 会把「本机没装的版本」（MS 2017、MS 2026 校准标记）也打成 [FAIL]，
 * 但它在末尾给出的「结论：MS 20xx 环境 + 许可 + Perl 案例语法就绪」才是权威判定。
 * 直接数全篇 [FAIL] 会把只装了 MS 2020 的机器误判成环境失败。
 */
function summarizePreflight(text) {
  const linesOut = String(text ?? '').split(/\r?\n/)
  let section = '(general)'
  const sections = new Map()
  const totals = { pass: 0, fail: 0, warn: 0 }
  for (const line of linesOut) {
    const head = /^---\s*(.+?)\s*---\s*$/.exec(line)
    if (head) {
      section = head[1]
      continue
    }
    const tag = /^\[(PASS|FAIL|WARN)\]/.exec(line)
    if (!tag) continue
    const bucket = sections.get(section) ?? { pass: 0, fail: 0, warn: 0 }
    sections.set(section, bucket)
    if (tag[1] === 'PASS') bucket.pass += 1
    else if (tag[1] === 'FAIL') bucket.fail += 1
    else bucket.warn += 1
    totals[tag[1].toLowerCase()] += 1
  }

  const conclusion = (/结论：(.+)/.exec(String(text ?? ''))?.[1] ?? '').trim()
  const selected = /选定路径\s*:\s*MS\s*(\d{4})/i.exec(String(text ?? ''))?.[1] ?? null

  // 权威判定看结论句：各路径就绪的措辞一致（「MS 20xx 环境 + 许可 + Perl 案例语法就绪」）；
  // 「…但缺许可包」「存在缺失项」都不算就绪。
  let ok = /^MS \d{4} 环境 \+ 许可 \+ Perl 案例语法就绪/.test(conclusion)
  if (!conclusion) ok = totals.fail === 0 // 兼容旧版/截断输出：没有结论句时退回数 FAIL

  // 只把「所选版本」分节里的 FAIL 算到这条路径头上，其余版本的 FAIL 单独列。
  let relevantFail = 0
  let otherFail = 0
  for (const [name, bucket] of sections) {
    const isVersionSection = /^MS\s*\d{4}/.test(name)
    const isSelectedSection = selected !== null && name.startsWith(`MS ${selected}`)
    if (isVersionSection && !isSelectedSection) otherFail += bucket.fail
    else relevantFail += bucket.fail
  }

  return { totals, conclusion, selected, ok, relevantFail, otherFail }
}

function renderPreflight(data) {
  const text = typeof data.stdout === 'string' ? data.stdout : ''
  const s = summarizePreflight(text)
  const lines = [
    `预检：${s.ok ? '✔ 通过' : '✘ 未通过'}（选中路径${s.selected ? ` MS ${s.selected}` : ''}）` +
      `  PASS ${s.totals.pass} / FAIL ${s.totals.fail} / WARN ${s.totals.warn}`,
  ]
  if (s.conclusion) lines.push(`结论：${s.conclusion}`)
  if (s.otherFail > 0) {
    lines.push(`注：全篇 FAIL 里有 ${s.otherFail} 项来自未安装/未校准的其它版本路径，不影响所选路径；所选路径相关 FAIL ${s.relevantFail} 项。`)
  }
  lines.push('')
  lines.push(text.trim() || '（无输出）')
  return lines.join('\n')
}

function renderRun(data) {
  const lines = []
  const run = data.run
  if (!run) {
    lines.push(data.dryRun ? '试运行（dry-run）：只解析环境与命令，未启动计算。' : '计算已结束，但工作目录里没有找到 run_manifest.json。')
    if (data.workdir) lines.push(`  计划工作目录：${data.workdir}`)
    if (data.stdout) {
      lines.push('')
      lines.push(tail(data.stdout, 3000))
    }
    return lines.join('\n')
  }
  const man = run.manifest ?? {}
  lines.push(`结果判据：${run.verdict}`)
  lines.push(`  案例：${man.case ?? '(脚本)'}   版本：${man.ms_version ?? '?'}   引擎：${man.engine ?? '?'}`)
  lines.push(`  退出码：${man.rc ?? '?'}   耗时：${man.elapsed_s ?? '?'}s`)
  lines.push(`  工作目录：${run.workdir}`)
  if (man.log) lines.push(`  日志：${man.log}`)
  const rep = run.verify
  if (rep) {
    const bad = checkLines(rep.checks, { onlyProblems: true })
    if (bad.length > 0) {
      lines.push('')
      lines.push('判据明细（未通过项）：')
      for (const line of bad) lines.push(line)
    } else if (Array.isArray(rep.checks) && rep.checks.length > 0) {
      lines.push('')
      lines.push('判据明细：')
      for (const line of checkLines(rep.checks)) lines.push(line)
    }
  }
  if (Array.isArray(run.artifacts) && run.artifacts.length > 0) {
    lines.push('')
    lines.push('产物：')
    for (const item of run.artifacts.slice(0, 12)) lines.push(`  · ${item.name} (${formatBytes(item.bytes)})`)
  }
  if (run.verdict !== 'PASS') {
    lines.push('')
    lines.push('注意：不是 PASS 就不算成功——rc=0 本身不能作为结论，请看判据明细与 run.log。')
  }
  if (data.stdout) {
    const text = String(data.stdout).trim()
    if (text !== '') {
      lines.push('')
      lines.push('launch.py 输出（尾部）：')
      lines.push(tail(text, 2500))
    }
  }
  return lines.join('\n')
}

/** verify_report.checks 既有 "spec=hello" 这样的字符串，也可能是 {status,name,detail} 对象。 */
function checkLine(check) {
  if (typeof check === 'string') return `  · ${check}`
  if (!check || typeof check !== 'object') return `  · ${String(check)}`
  const status = check.status ?? (check.ok === true ? 'PASS' : check.ok === false ? 'FAIL' : '')
  const name = check.name ?? check.check ?? ''
  const detail = check.detail ?? check.message ?? ''
  return `  ${status ? `${status} ` : '· '}${name}${detail ? ` — ${detail}` : ''}`.trimEnd()
}

/** 判据里真正需要人看的部分：字符串全列，对象只列 FAIL/WARN。 */
function checkLines(checks, { onlyProblems = false } = {}) {
  if (!Array.isArray(checks)) return []
  const rows = []
  for (const check of checks) {
    const status = typeof check === 'object' && check !== null ? (check.status ?? '') : ''
    if (onlyProblems && status !== 'FAIL' && status !== 'WARN') continue
    rows.push(checkLine(check))
  }
  return rows
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0
  if (value > 1024 * 1024) return `${(value / 1024 / 1024).toFixed(1)} MB`
  if (value > 1024) return `${(value / 1024).toFixed(1)} KB`
  return `${value} B`
}

function renderJobs(data) {
  const lines = []
  const runs = Array.isArray(data.runs) ? data.runs : []
  if (runs.length === 0) {
    lines.push(`输出根目录下没有找到运行记录：${data.outputsRoot}`)
    return lines.join('\n')
  }
  lines.push(`运行记录（${runs.length} 条，根目录 ${data.outputsRoot}）：`)
  for (const run of runs) {
    lines.push(
      `  · [${run.verdict}] ${run.case ?? '?'}  rc=${run.rc ?? '?'}  ${run.elapsedS ?? '?'}s  ${run.startedAt ?? ''}`,
    )
    lines.push(`    ${run.workdir}`)
  }
  lines.push('')
  lines.push('提示：给 workdir 参数可以看单次运行的 manifest / 判据 / 产物 / 日志尾部。')
  return lines.join('\n')
}

function renderJobDetail(data) {
  const lines = [`工作目录：${data.workdir}`]
  const man = data.manifest
  if (man) {
    lines.push(`  案例：${man.case ?? '?'}  版本：${man.ms_version ?? '?'}  判据：${man.verdict ?? '?'}`)
    lines.push(`  退出码：${man.rc ?? '?'}  耗时：${man.elapsed_s ?? '?'}s  命令：${man.cmd ?? ''}`)
    if (man.inputs && Array.isArray(man.inputs) && man.inputs.length > 0) {
      lines.push(`  输入：${man.inputs.join(' ')}`)
    }
  } else {
    lines.push('  （没有 run_manifest.json）')
  }
  const rep = data.verify
  if (rep) {
    lines.push('')
    lines.push(`判据 ${rep.verdict ?? '?'}：`)
    for (const line of checkLines(rep.checks)) lines.push(line)
    const extra = []
    if (Array.isArray(rep.warnings) && rep.warnings.length > 0) extra.push(`warnings: ${rep.warnings.join('; ')}`)
    if (Array.isArray(rep.errors) && rep.errors.length > 0) extra.push(`errors: ${rep.errors.join('; ')}`)
    for (const line of extra) lines.push(`  ${line}`)
  }
  if (Array.isArray(data.artifacts) && data.artifacts.length > 0) {
    lines.push('')
    lines.push('产物：')
    for (const item of data.artifacts.slice(0, 20)) lines.push(`  · ${item.name} (${formatBytes(item.bytes)})`)
  }
  if (data.logTail) {
    lines.push('')
    lines.push('run.log 尾部：')
    lines.push(tail(data.logTail, 2000))
  }
  if (data.error) {
    lines.push('')
    lines.push(`注意：${data.error}`)
  }
  return lines.join('\n')
}

function renderBatch(data) {
  const payload = data.data ?? {}
  const lines = []
  if (payload.summary || payload.total !== undefined) {
    const s = payload.summary ?? {}
    lines.push(`批量调度完成：共 ${payload.total ?? '?'} 个任务`)
    for (const [key, value] of Object.entries(s)) lines.push(`  ${key}: ${value}`)
  } else {
    lines.push('批量调度已结束。')
  }
  const results = Array.isArray(payload.results) ? payload.results : []
  if (results.length > 0) {
    lines.push('')
    for (const row of results.slice(0, 40)) {
      lines.push(`  · [${row.verdict ?? '?'}] ${row.case ?? row.name ?? '?'}  rc=${row.rc ?? '?'}  ${row.workdir ?? ''}`)
    }
  }
  if (payload.csv) lines.push(`\n汇总 CSV：${payload.csv}`)
  if (payload.json) lines.push(`汇总 JSON：${payload.json}`)
  if (data.stdout) {
    lines.push('')
    lines.push(tail(String(data.stdout), 2000))
  }
  return lines.join('\n')
}

function renderVerify(data) {
  const payload = data.data ?? {}
  if (payload.verdict) {
    const lines = [`判据：${payload.verdict}`]
    for (const line of checkLines(payload.checks)) lines.push(line)
    if (Array.isArray(payload.errors) && payload.errors.length > 0) lines.push(`  errors: ${payload.errors.join('; ')}`)
    if (Array.isArray(payload.warnings) && payload.warnings.length > 0) {
      lines.push(`  warnings: ${payload.warnings.join('; ')}`)
    }
    if (payload.workdir) lines.push(`\n工作目录：${payload.workdir}`)
    return lines.join('\n')
  }
  return tail(String(data.stdout ?? ''), 3000) || '（无输出）'
}

function renderToolResult(data) {
  const payload = data.data
  if (payload && typeof payload === 'object') return JSON.stringify(payload, null, 2).slice(0, 6000)
  return tail(String(data.stdout ?? ''), 6000) || '（无输出）'
}

function renderResult(_args, value) {
  const data = value?.data ?? {}
  const kind = data.kind
  const lines = []

  if (value?.ok === false || data.ok === false) {
    const stage = STAGE_LABEL[value?.stage] ?? value?.stage ?? '执行'
    lines.push(`✘ ${stage}失败${value?.exitCode !== undefined && value?.exitCode !== null ? `（退出码 ${value.exitCode}）` : ''}`)
    if (value?.error ?? data.error) lines.push(`  ${value.error ?? data.error}`)
    if (value?.stderr) {
      lines.push('')
      lines.push('stderr：')
      lines.push(tail(value.stderr, 1500))
    }
    if (Array.isArray(value?.tried) && value.tried.length > 0) {
      lines.push('')
      lines.push('尝试过的解释器：')
      for (const item of value.tried) lines.push(`  · ${item.exe} — ${item.error ?? ''}`)
    }
    if (data.stdout) {
      lines.push('')
      lines.push(tail(String(data.stdout), 2000))
    }
    return [{ type: 'text', text: lines.join('\n') }]
  }

  switch (kind) {
    case 'status':
      lines.push(renderStatus(data))
      break
    case 'cases':
      lines.push(renderCases(data))
      break
    case 'preflight':
      lines.push(renderPreflight(data))
      break
    case 'run':
      lines.push(renderRun(data))
      break
    case 'jobs':
      lines.push(data.runs !== undefined ? renderJobs(data) : renderJobDetail(data))
      break
    case 'batch':
      lines.push(renderBatch(data))
      break
    case 'verify':
      lines.push(renderVerify(data))
      break
    default:
      lines.push(renderToolResult(data))
  }

  if (value?.stderr) {
    lines.push('')
    lines.push(`stderr（尾部）：${tail(value.stderr, 800)}`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

const outputSchema = {
  type: 'object',
  properties: {
    ok: { type: 'boolean', description: '脚本是否成功退出且没有报告 ok=false。' },
    exitCode: { type: 'integer', description: '子进程退出码。' },
    stage: { type: 'string', description: '失败阶段：env / prepare / run / verify / timeout / aborted。' },
    stageLabel: { type: 'string', description: '阶段的中文名。' },
    error: { type: 'string', description: '失败原因。' },
    message: { type: 'string', description: '脚本给出的补充说明。' },
    command: { type: 'string', description: '实际执行的命令行。' },
    stderr: { type: 'string', description: 'stderr 尾部。' },
    stdout: { type: 'string', description: '脚本 stdout 尾部（解析不出 JSON 时是唯一线索）。' },
    data: { type: 'object', description: '脚本返回的 JSON 结果（含 kind 字段）。' },
    tried: {
      type: 'array',
      description: '探测 Python 解释器时试过的候选。',
      items: {
        type: 'object',
        properties: { exe: { type: 'string' }, error: { type: 'string' } },
        additionalProperties: false,
      },
    },
  },
  required: ['ok'],
  additionalProperties: false,
}

const output = {
  schema: outputSchema,
  render: (args, value) => renderResult(args, value),
}

/** 把内部结果包装成符合 output schema 的载荷（schema 没有 nullable，必须删 undefined/null）。 */
function toolResult(payload) {
  const cleaned = {}
  for (const [key, value] of Object.entries(payload ?? {})) {
    if (value === undefined || value === null) continue
    const json = jsonValue(value)
    if (json === undefined) continue
    cleaned[key] = json
  }
  if (cleaned.stage !== undefined) cleaned.stageLabel = STAGE_LABEL[cleaned.stage] ?? cleaned.stage
  return cleaned
}

const TOOLS = [
  {
    name: 'materials_studio_status',
    description:
      '检查本机 Materials Studio 环境：识别已装版本（2017 / 2020.1 / 2026+）、语言路径（Perl 或 Python）、' +
      'RunMatScript 无头引擎、License Pack、CPU 厂商（AMD 需 32 位引擎）、案例数量与最近运行。' +
      '任何 Materials Studio 任务开始前先跑这个。',
    parameters: {
      type: 'object',
      properties: {
        outputsRoot: { type: 'string', description: '运行产物根目录（默认 ~/ms_automation_outputs）。' },
        depth: { type: 'integer', description: '扫描运行记录的递归深度，默认 3。' },
      },
      additionalProperties: false,
    },
    timeoutMs: TIMEOUT_STATUS_MS,
    execute: async (args, exec) => {
      const argv = ['--outputs-root', outputsRootOf(args, exec.config)]
      pushFlag(argv, '--depth', args.depth)
      const result = await kit('status', argv, { exec, config: exec.config, timeoutMs: TIMEOUT_STATUS_MS, stage: 'status' })
      if (result.data) result.data.kind = 'status'
      return toolResult(result)
    },
  },
  {
    name: 'materials_studio_cases',
    description:
      '列出内置案例：35 个 Perl 案例（Forcite / CASTEP / DMol3 / DFTB+ / Reflex / Morphology 等，含模块、任务、示例输入）' +
      '与 MS 2026+ 的 Python 模板。支持按语言和关键词过滤，用来挑选 --case 名。',
    parameters: {
      type: 'object',
      properties: {
        language: {
          type: 'string',
          enum: ['all', 'perl', 'python'],
          description: '只看某条路径的案例，默认 all。',
        },
        keyword: { type: 'string', description: '按名称/模块/任务/说明做子串过滤，如 forcite、castep、xrd。' },
      },
      additionalProperties: false,
    },
    timeoutMs: TIMEOUT_STATUS_MS,
    execute: async (args, exec) => {
      const argv = []
      pushFlag(argv, '--language', args.language)
      pushFlag(argv, '--keyword', args.keyword)
      const result = await kit('cases', argv, { exec, config: exec.config, timeoutMs: TIMEOUT_STATUS_MS, stage: 'cases' })
      if (result.data) result.data.kind = 'cases'
      return toolResult(result)
    },
  },
  {
    name: 'materials_studio_preflight',
    description:
      '跑 skill 自带的环境预检：逐项检查 MS 安装路径、Perl 解释器、RunMatScript、MaterialsScript 库、' +
      'License Pack、32 位客户端引擎、Perl 案例语法、Python 模板编译、MS 2026 校准状态，最后给一句结论。' +
      '排查「为什么跑不起来」时用这个，比 status 更细。',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    timeoutMs: TIMEOUT_PREFLIGHT_MS,
    execute: async (_args, exec) => {
      const result = await runScript(PREFLIGHT, [], {
        exec,
        config: exec.config,
        timeoutMs: TIMEOUT_PREFLIGHT_MS,
        stage: 'env',
        cwd: SKILL_DIR,
      })
      // preflight.py 无论有无 FAIL 都返回 0；成败按它自己给出的「结论」句定
      // （它会把本机没装的版本也打成 FAIL，不能直接数全篇 FAIL）。
      const text = String(result.stdout ?? '')
      const s = summarizePreflight(text)
      const ok = result.ok && s.ok
      return toolResult({
        ...result,
        ok,
        data: {
          kind: 'preflight',
          ok,
          stdout: result.stdout,
          fails: s.totals.fail,
          relevantFails: s.relevantFail,
          otherVersionFails: s.otherFail,
          selected: s.selected,
          conclusion: s.conclusion,
        },
      })
    },
  },
  {
    name: 'materials_studio_run',
    description:
      '跑一次 Materials Studio 计算（同步等结果）。用 case 选内置案例，或 script 指定自己的 .pl / .py。' +
      '插件会自动：识别版本 → 渲染/复制脚本 → 拼引擎命令 → 跑 RunMatScript → 按 rc + 日志 + CSV 数值判定结果。' +
      '返回结果判据（PASS/FAIL）、manifest、产物清单与日志尾部；**不是 PASS 就不算成功**。' +
      '长时间计算请把 timeoutSec 设大，或改用 materials_studio_batch 后台调度。',
    parameters: {
      type: 'object',
      properties: {
        case: { type: 'string', description: '内置案例名，如 hello、01_forcite_geoopt、13_reflex_powder_xrd。' },
        script: { type: 'string', description: '自己的脚本路径（2017/2020 必须 .pl；2026 可 .pl 或 .py）。' },
        ms: { type: 'string', enum: ['2017', '2020', '2026'], description: '强制指定 MS 版本，默认自动识别。' },
        runmode: {
          type: 'string',
          enum: ['flat', 'project'],
          description: 'flat=平铺脚本（默认）；project=生成 .stp 工程。',
        },
        np: { type: 'integer', description: '并行核数，默认 1（MS 2017/2020 建议 1~2）。' },
        workdir: { type: 'string', description: '工作目录（相对路径按会话目录解析）；默认 ~/ms_automation_outputs/<case>-<时间戳>。' },
        licenseDir: { type: 'string', description: '显式指定 BIOVIA/Accelrys License Pack 目录。' },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: '透传给脚本的参数（相当于 launch.py 的 -- 之后内容），如输入结构文件名。',
        },
        timeoutSec: { type: 'integer', description: '计算超时秒数，0 表示不限制（插件侧仍有 1 小时硬上限）。' },
        retries: { type: 'integer', description: '失败重试次数，默认 0。' },
        noVerify: { type: 'boolean', description: '跳过结果判据（仅调试；此时 rc=0 不能当成功）。' },
        dryRun: { type: 'boolean', description: '只打印将要执行的命令与环境，不启动计算。' },
        allowUncalibrated: { type: 'boolean', description: '允许在 MS 2026 未校准的情况下跑 .py（结果不可当真机结论）。' },
      },
      additionalProperties: false,
    },
    timeoutMs: TIMEOUT_RUN_MS,
    execute: async (args, exec) => {
      const workdir = workdirOf(exec)
      const caseName = typeof args.case === 'string' ? args.case.trim() : ''
      const script = typeof args.script === 'string' ? args.script.trim() : ''
      if (caseName === '' && script === '') {
        return toolResult({
          ok: false,
          exitCode: EXIT_ARG,
          stage: 'prepare',
          error: '要么给 case（内置案例名），要么给 script（脚本路径）。先用 materials_studio_cases 看有哪些案例。',
          data: { kind: 'run' },
        })
      }

      const runDir =
        typeof args.workdir === 'string' && args.workdir.trim() !== ''
          ? resolvePath(workdir, args.workdir.trim())
          : path.join(
              outputsRootOf(args, exec.config),
              'runs',
              `${caseName || path.parse(script).name}-${timestamp()}`,
            )

      const argv = []
      pushFlag(argv, '--case', caseName)
      if (script !== '') argv.push('--script', resolvePath(workdir, script))
      pushFlag(argv, '--ms', args.ms)
      pushFlag(argv, '--runmode', args.runmode)
      pushFlag(argv, '--np', args.np)
      argv.push('--workdir', runDir)
      if (typeof args.licenseDir === 'string' && args.licenseDir.trim() !== '') {
        argv.push('--license-dir', resolvePath(workdir, args.licenseDir.trim()))
      }
      pushFlag(argv, '--timeout', args.timeoutSec)
      pushFlag(argv, '--retries', args.retries)
      pushBool(argv, '--no-verify', args.noVerify)
      pushBool(argv, '--dry-run', args.dryRun)
      pushBool(argv, '--allow-uncalibrated', args.allowUncalibrated)
      if (Array.isArray(args.args) && args.args.length > 0) {
        argv.push('--', ...args.args.map((item) => String(item)))
      }

      const result = await runScript(LAUNCH, argv, {
        exec,
        config: exec.config,
        timeoutMs: TIMEOUT_RUN_MS,
        stage: 'run',
      })

      const run = args.dryRun ? undefined : collectRun(runDir)
      const data = { kind: 'run', workdir: runDir, dryRun: args.dryRun === true, run, stdout: result.stdout }
      const ok = result.ok && (args.dryRun ? true : run?.verdict === 'PASS')
      if (!args.dryRun && run && run.verdict !== 'PASS') {
        data.message =
          `结果判据是 ${run.verdict}，不是 PASS。请看判据明细、run.log，或按 references/troubleshooting.md 排查。`
      }
      return toolResult({ ...result, ok, data })
    },
  },
  {
    name: 'materials_studio_jobs',
    description:
      '查看运行记录：不给 workdir 时列出输出根目录下所有 run_manifest.json（按时间倒序，含判据/退出码/耗时）；' +
      '给 workdir 时展开那一次运行的 manifest、判据明细、产物清单与 run.log 尾部。',
    parameters: {
      type: 'object',
      properties: {
        workdir: { type: 'string', description: '某个运行的工作目录；给了就展开单次详情。' },
        outputsRoot: { type: 'string', description: '运行产物根目录（默认 ~/ms_automation_outputs）。' },
        depth: { type: 'integer', description: '递归深度，默认 3。' },
        limit: { type: 'integer', description: '最多列多少条，默认 20。' },
      },
      additionalProperties: false,
    },
    timeoutMs: TIMEOUT_STATUS_MS,
    execute: async (args, exec) => {
      const workdir = workdirOf(exec)
      if (typeof args.workdir === 'string' && args.workdir.trim() !== '') {
        const target = resolvePath(workdir, args.workdir.trim())
        const result = await kit('read', ['--workdir', target], {
          exec,
          config: exec.config,
          timeoutMs: TIMEOUT_STATUS_MS,
          stage: 'jobs',
        })
        if (result.data) result.data.kind = 'jobs'
        return toolResult(result)
      }
      const argv = ['--outputs-root', outputsRootOf(args, exec.config)]
      pushFlag(argv, '--depth', args.depth)
      pushFlag(argv, '--limit', args.limit)
      const result = await kit('jobs', argv, {
        exec,
        config: exec.config,
        timeoutMs: TIMEOUT_STATUS_MS,
        stage: 'jobs',
      })
      if (result.data) result.data.kind = 'jobs'
      return toolResult(result)
    },
  },
  {
    name: 'materials_studio_batch',
    description:
      '批量跑任务清单（JSON 数组，每项含 case/args/workdir 等）：支持并发、失败隔离、断点续跑（resume 跳过已 PASS）' +
      '与 dry-run。适合一次扫参数、扫结构、扫力场。返回每个任务的判据与汇总表路径。',
    parameters: {
      type: 'object',
      properties: {
        list: { type: 'string', description: '任务清单 JSON 路径（必需）。' },
        root: { type: 'string', description: '批量输出根目录，默认 ~/ms_automation_outputs/batch。' },
        jobs: { type: 'integer', description: '并发数，默认 1（MS 2017/2020 建议 1~2）。' },
        resume: { type: 'boolean', description: '跳过已 PASS 的任务（断点续跑）。' },
        dryRun: { type: 'boolean', description: '只打印命令，不启动计算。' },
        timeoutSec: { type: 'integer', description: '覆盖清单中未指定的单次超时秒数。' },
        retries: { type: 'integer', description: '覆盖清单中未指定的重试次数。' },
        out: { type: 'string', description: '汇总 CSV 输出路径。' },
        jsonOut: { type: 'string', description: '汇总 JSON 输出路径。' },
      },
      required: ['list'],
      additionalProperties: false,
    },
    timeoutMs: TIMEOUT_BATCH_MS,
    execute: async (args, exec) => {
      const workdir = workdirOf(exec)
      const argv = ['--list', resolvePath(workdir, args.list)]
      if (typeof args.root === 'string' && args.root.trim() !== '') {
        argv.push('--root', resolvePath(workdir, args.root.trim()))
      }
      pushFlag(argv, '--jobs', args.jobs)
      pushBool(argv, '--resume', args.resume)
      pushBool(argv, '--dry-run', args.dryRun)
      pushFlag(argv, '--timeout', args.timeoutSec)
      pushFlag(argv, '--retries', args.retries)
      if (typeof args.out === 'string' && args.out.trim() !== '') argv.push('--out', resolvePath(workdir, args.out.trim()))
      if (typeof args.jsonOut === 'string' && args.jsonOut.trim() !== '') {
        argv.push('--json-out', resolvePath(workdir, args.jsonOut.trim()))
      }
      const result = await runScript(BATCH, argv, {
        exec,
        config: exec.config,
        timeoutMs: TIMEOUT_BATCH_MS,
        stage: 'batch',
        parseJson: true,
      })
      if (result.data) result.data.kind = 'batch'
      else result.data = { kind: 'batch' }
      return toolResult(result)
    },
  },
  {
    name: 'materials_studio_verify',
    description:
      '只跑结果判据、不重跑计算：按退出码 + run.log 成功标志 + CSV 数值/收敛标志判定某次运行是否真的成功。' +
      '想复核一次旧运行、或怀疑 rc=0 假绿时用。listSpecs 可列出哪些案例有登记的校验规格。',
    parameters: {
      type: 'object',
      properties: {
        case: { type: 'string', description: '案例名（对应 launch.py --case），决定用哪套校验规格。' },
        workdir: { type: 'string', description: '运行工作目录，默认当前目录。' },
        log: { type: 'string', description: '日志路径，默认 <workdir>/run.log。' },
        rc: { type: 'integer', description: '引擎退出码，默认 0。' },
        jsonOut: { type: 'string', description: 'JSON 报告输出路径。' },
        listSpecs: { type: 'boolean', description: '列出已登记校验规格的案例后退出。' },
      },
      additionalProperties: false,
    },
    timeoutMs: TIMEOUT_STATUS_MS,
    execute: async (args, exec) => {
      const workdir = workdirOf(exec)
      const argv = []
      pushFlag(argv, '--case', args.case)
      if (typeof args.workdir === 'string' && args.workdir.trim() !== '') {
        argv.push('--workdir', resolvePath(workdir, args.workdir.trim()))
      }
      if (typeof args.log === 'string' && args.log.trim() !== '') argv.push('--log', resolvePath(workdir, args.log.trim()))
      pushFlag(argv, '--rc', args.rc)
      if (typeof args.jsonOut === 'string' && args.jsonOut.trim() !== '') {
        argv.push('--json-out', resolvePath(workdir, args.jsonOut.trim()))
      }
      pushBool(argv, '--list-specs', args.listSpecs)
      const result = await runScript(VERIFY, argv, {
        exec,
        config: exec.config,
        timeoutMs: TIMEOUT_STATUS_MS,
        stage: 'verify',
        parseJson: true,
      })
      if (result.data) result.data.kind = 'verify'
      else result.data = { kind: 'verify' }
      // --list-specs 等纯文本输出没有 JSON，原始 stdout 就是结果本身
      if (result.data.stdout === undefined) result.data.stdout = result.stdout
      return toolResult(result)
    },
  },
  {
    name: 'materials_studio_tools',
    description:
      '调用 skill 里的专项工具（白名单）：verify_results / result_summary / visualize_results / pl_syntax / ' +
      'calibrate_ms2026 / api_discover / cluster_adapter / dftb_offline / copyscript_diff / unpack_skflib / selftest。' +
      'args 原样透传成命令行参数（如 ["--root","~/ms_automation_outputs","--out","summary.csv"]）。' +
      '不确定参数时先跑 selftest 或看 references/。',
    parameters: {
      type: 'object',
      properties: {
        tool: {
          type: 'string',
          enum: Object.keys(KIT_TOOLS),
          description: '要调用的 bin 脚本名（不带 .py）。',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: '原样透传的命令行参数。',
        },
        timeoutSec: { type: 'integer', description: '超时秒数，默认 120；批量/可视化可设更大。' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    timeoutMs: TIMEOUT_BATCH_MS,
    execute: async (args, exec) => {
      const tool = String(args.tool ?? '')
      if (!Object.hasOwn(KIT_TOOLS, tool)) {
        return toolResult({
          ok: false,
          exitCode: EXIT_ARG,
          stage: 'tools',
          error: `未知工具 "${tool}"。可用：${Object.keys(KIT_TOOLS).join(', ')}`,
          data: { kind: 'tools' },
        })
      }
      const scriptPath = path.join(BIN_DIR, `${tool}.py`)
      if (!fs.existsSync(scriptPath)) {
        return toolResult({
          ok: false,
          exitCode: EXIT_ENV,
          stage: 'env',
          error: `脚本不存在：${scriptPath}`,
          data: { kind: 'tools' },
        })
      }
      const argv = Array.isArray(args.args) ? args.args.map((item) => String(item)) : []
      const timeoutMs = typeof args.timeoutSec === 'number' && args.timeoutSec > 0
        ? Math.min(args.timeoutSec * 1000, TIMEOUT_BATCH_MS)
        : TIMEOUT_STATUS_MS
      const result = await runScript(scriptPath, argv, {
        exec,
        config: exec.config,
        timeoutMs,
        stage: 'tools',
        parseJson: true,
      })
      const data = result.data && typeof result.data === 'object' ? result.data : {}
      data.kind = 'tools'
      data.tool = tool
      if (data.kind === 'tools' && result.stdout !== undefined) data.stdout = result.stdout
      return toolResult({ ...result, data })
    },
  },
]

// ---------------------------------------------------------------------------
// 插件入口
// ---------------------------------------------------------------------------

export function apply(ctx, config = {}) {
  const tools = ctx.tools ?? ctx.get?.('tools')
  const disposers = []

  if (tools !== undefined && tools !== null && typeof tools.register === 'function') {
    for (const definition of TOOLS) {
      const run = definition.execute
      const registered = {
        name: definition.name,
        description: definition.description,
        parameters: definition.parameters,
        output,
        timeoutMs: definition.timeoutMs,
        execute: (args, exec) => run(args, { ...exec, config }),
      }
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => tools.register(registered), `materials-studio: ${definition.name}`)
      } else {
        disposers.push(tools.register(registered))
      }
    }
  } else {
    log(ctx, 'warn', 'tools 服务不可用，Materials Studio 工具未注册。')
  }

  // bundled skill：把 SKILL.md 与 bin/ templates/ references/ 一起交给 skills 服务
  const skills = ctx.skills ?? ctx.get?.('skills')
  if (skills !== undefined && skills !== null && typeof skills.register === 'function') {
    try {
      const content = readSkillContent()
      const skill = {
        name: 'materials-studio-automation',
        description:
          '驱动本机 BIOVIA Materials Studio 做材料计算：版本感知（2017/2020.1 走 Perl + RunMatScript 无头引擎，2026+ 走内置 Python），' +
          '覆盖 Forcite 力场优化/力学性质/MD、CASTEP、DMol3、DFTB+、Reflex 粉末 XRD、Morphology 晶习、晶体构建与批量 Study Table。' +
          '35 个真机验证过的 Perl 案例 + Python 模板，结果按 rc + 日志 + CSV 数值判定（不是 PASS 不算成功）。' +
          '触发词：Materials Studio、MaterialsScript、BIOVIA、MS 自动化、Forcite、CASTEP、DMol3、DFTB、Reflex、XRD、晶习、' +
          '力学性质、弹性常数、几何优化、分子动力学、批量计算、Study Table、材料计算、RunMatScript。',
        content,
        source: 'bundled',
        resourceBase: { kind: 'directory', path: SKILL_DIR },
      }
      if (typeof ctx.effect === 'function') {
        ctx.effect(() => skills.register(skill), 'materials-studio: skill')
      } else {
        disposers.push(skills.register(skill))
      }
    } catch (error) {
      log(ctx, 'warn', `skill 注册失败：${errorMessage(error)}`)
    }
  }

  return () => {
    for (const dispose of disposers.splice(0)) {
      try {
        dispose?.()
      } catch {
        /* 忽略清理错误 */
      }
    }
  }
}

function timestamp() {
  const now = new Date()
  const pad = (value) => String(value).padStart(2, '0')
  return (
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
  )
}

function readSkillContent() {
  const file = path.join(SKILL_DIR, 'SKILL.md')
  const text = fs.readFileSync(file, 'utf8')
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(text)
  const body = match ? text.slice(match[0].length).trimStart() : text
  return `${SKILL_USAGE_HEADER}\n\n${body}`
}

const SKILL_USAGE_HEADER = [
  '# 在 DSH 里用这个 skill',
  '',
  '这个 skill 由 dsh-materials-studio 插件注册，配套 8 个原生工具，直接驱动本机 Materials Studio：',
  '',
  '| 工具 | 用途 |',
  '| --- | --- |',
  '| `materials_studio_status` | 环境体检：已装版本、语言路径、RunMatScript、License、CPU、最近运行 |',
  '| `materials_studio_cases` | 列案例（35 个 Perl + Python 模板），按模块/关键词过滤 |',
  '| `materials_studio_preflight` | 细粒度预检，逐项 PASS/FAIL/WARN + 结论 |',
  '| `materials_studio_run` | 跑一次计算（case 或自己的脚本），自动判定 PASS/FAIL |',
  '| `materials_studio_jobs` | 列运行记录 / 展开某次的 manifest、判据、产物、日志 |',
  '| `materials_studio_batch` | 批量任务清单：并发、失败隔离、断点续跑、dry-run |',
  '| `materials_studio_verify` | 只重跑判据，不重跑计算（复核旧运行 / 查假绿） |',
  '| `materials_studio_tools` | 白名单专项脚本：visualize_results、pl_syntax、api_discover、dftb_offline… |',
  '',
  '**推荐流程**：`status` → `cases`（挑案例）→ `run`（先 `dryRun: true` 看命令）→ 看判据 → `jobs`/`verify` 复核。',
  '',
  '**关键约束**：',
  '- 结果是 `PASS` 才算成功；`rc=0` 本身不能当结论（skill 内置假绿检查）。',
  '- 脚本路径用 `bin/` 下的相对位置；下面的命令示例里的 `python bin/xxx.py` 等价于 `materials_studio_tools` 调用。',
  '- AMD CPU 跑 MS 2017 量子模块（CASTEP/DMol3/DFTB）会 SIGILL，走 `*_amd32` 案例或 32 位客户端引擎；插件会自动告警。',
  '- MS 2026+ 的 Python 分支未校准前会被阻断（`allowUncalibrated: true` 仅供调试）。',
  '',
  '下面是 skill 原始文档（命令示例里的 `python bin/...` 可直接用 `materials_studio_tools` 复现）。',
].join('\n')

function log(ctx, level, message) {
  try {
    const factory = ctx.logger
    const logger = typeof factory === 'function' ? factory.call(ctx, 'materials-studio') : undefined
    const method = logger?.[level]
    if (typeof method === 'function') {
      method(message)
      return
    }
  } catch {
    /* 退化到控制台 */
  }
  if (level === 'warn') console.warn(`[materials-studio] ${message}`)
  else console.log(`[materials-studio] ${message}`)
}
