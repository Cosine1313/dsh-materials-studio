#!/usr/bin/env node
/**
 * 发布前自检：包结构检查 + 用第一个可用的 Python 3 跑离线回归测试与 skill selftest。
 *
 * 为什么不用 `python`：Windows 上 `python` 常是 Microsoft Store 的占位程序
 * （存在但什么都不做），所以逐个试候选解释器，确认退出码为 0 才算过。
 *
 * 用法：node check.mjs
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(fileURLToPath(import.meta.url))
const SKILL = path.join(ROOT, 'skills', 'materials-studio-automation')
const TEST = path.join(SKILL, 'tests', 'test_offline.py')
const SELFTEST = path.join(SKILL, 'bin', 'selftest.py')

/** 候选解释器：Windows 优先 py -3（绕开 Store 占位程序），其余平台用 python3/python。 */
const CANDIDATES =
  process.platform === 'win32'
    ? [['py', ['-3']], ['python3', []], ['python', []]]
    : [['python3', []], ['python', []]]

let failures = 0

function ok(message) {
  console.log(`  [PASS] ${message}`)
}
function bad(message) {
  failures += 1
  console.log(`  [FAIL] ${message}`)
}

function walk(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '__pycache__') continue
      walk(full, out)
    } else {
      out.push(full)
    }
  }
  return out
}

console.log('1) 包结构')
const manifest = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

for (const file of ['index.js', 'cordis.patch.yml', 'icon.svg', 'LICENSE', 'README.md', 'CHANGELOG.md', 'PUBLISHING.md']) {
  if (existsSync(path.join(ROOT, file))) ok(file)
  else bad(`缺少必需文件 ${file}`)
}
for (const file of ['SKILL.md', 'config.json', 'bin/launch.py', 'bin/verify_results.py', 'bin/ms_kit.py']) {
  if (existsSync(path.join(SKILL, file))) ok(`skill/${file}`)
  else bad(`缺少 skill 文件 ${file}`)
}
if (manifest.private === true) bad('package.json 仍是 private:true，无法发布')
else ok('未标记 private')
if (manifest.dsh?.bundle?.patch) ok(`dsh.bundle.patch = ${manifest.dsh.bundle.patch}`)
else bad('package.json 缺少 dsh.bundle.patch')
if (manifest.engines?.dsh) ok(`engines.dsh = ${manifest.engines.dsh}`)
else bad('package.json 缺少 engines.dsh')
for (const [field, value] of Object.entries({
  author: manifest.author,
  homepage: manifest.homepage,
  repository: manifest.repository?.url,
})) {
  if (typeof value === 'string' && value.includes('<YOUR')) bad(`${field} 仍是占位符：${value}`)
}

console.log('2) 无本地构建产物 / 无污染')
if (existsSync(path.join(ROOT, 'node_modules'))) bad('包内存在 node_modules')
else ok('无 node_modules')
const files = walk(SKILL)
const junk = files.filter((f) => /\.(pyc|pl|pyo)$/.test(f) || /__pycache__/.test(f))
if (junk.length === 0) ok(`skill 目录干净（${files.length} 个文件）`)
else bad(`skill 目录有污染文件：${junk.map((f) => path.relative(SKILL, f)).join(', ')}`)
const runtimeJunk = files.filter((f) => /run_manifest\.json$|verify_report\.json$|run\.log$|\.attempt.*\.log$/.test(f))
if (runtimeJunk.length === 0) ok('没有运行产物混进 skill 目录')
else bad(`运行产物混进 skill 目录：${runtimeJunk.map((f) => path.relative(SKILL, f)).join(', ')}`)

console.log('3) 离线回归测试 + skill selftest')
let python = null
for (const [command, prefix] of CANDIDATES) {
  const probe = spawnSync(command, [...prefix, '-c', 'import sys; print(sys.version_info[0])'], {
    encoding: 'utf8',
  })
  if (probe.status === 0 && probe.stdout.trim() === '3') {
    python = { command, prefix }
    break
  }
}
if (!python) {
  bad('找不到可用的 Python 3（离线测试需要它；请安装 Python 3 或改用 py -3）')
} else {
  ok(`解释器：${python.command} ${python.prefix.join(' ')}`.trim())
  const env = { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }
  const run = spawnSync(python.command, [...python.prefix, '-m', 'unittest', 'discover', '-s', 'tests'], {
    cwd: SKILL,
    encoding: 'utf8',
    env,
  })
  if (run.status === 0) {
    const tail = (run.stderr || '').trim().split('\n').filter(Boolean).slice(-2).join(' ')
    ok(`test_offline.py → ${tail}`)
  } else {
    bad(`test_offline.py 失败（exit ${run.status}）`)
    console.log((run.stderr || run.stdout || '').trim())
  }
  const self = spawnSync(python.command, [...python.prefix, SELFTEST, '--quick'], {
    cwd: SKILL,
    encoding: 'utf8',
    env,
  })
  if (self.status === 0) {
    const tail = (self.stdout || '').trim().split('\n').filter(Boolean).slice(-2).join(' ')
    ok(`selftest.py --quick → ${tail}`)
  } else {
    bad(`selftest.py --quick 失败（exit ${self.status}）`)
    console.log((self.stdout || self.stderr || '').trim())
  }
}

console.log('4) 版本号一致')
const skillFile = readFileSync(path.join(SKILL, 'SKILL.md'), 'utf8')
const skillVersion = /^version:\s*(\S+)/m.exec(skillFile)?.[1]
if (skillVersion === manifest.version) ok(`package.json = SKILL.md = ${manifest.version}`)
else bad(`版本不一致：package.json ${manifest.version} vs SKILL.md ${skillVersion}`)

console.log('')
if (failures > 0) {
  console.log(`FAILED: ${failures} 项未通过，先修好再发布。`)
  process.exit(1)
}
console.log('OK: 包结构与离线测试均通过。')
