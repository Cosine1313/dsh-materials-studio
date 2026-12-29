# Changelog

本文件记录 `dsh-materials-studio`（DSH 插件）的变更。
`skills/materials-studio-automation/` 内的上游 skill 变更见其自带的 `references/changelog.md`。

## 2.3.1

适配 DeepSeek Harness 0.4.0-rc.1 的兼容性补丁。

- `engines.dsh` 从 `^0.3.0-rc.2` 收紧到 `^0.4.0-rc.1`，与当前宿主版本对齐。
- 插件与内置 skill 的版本元数据同步为 `2.3.1`（`package.json`、`SKILL.md`、`config.json`、
  `selftest.py` 等 `VERSION` 常量与 `launch.py` 写入 manifest 的 `skill_version`）。
- 功能行为不变：8 个原生工具、1 个 bundled skill、Python/Perl 模板与结果判据均未改动。
- 复核 DSH 0.4.0-rc.1 的 `ctx.tools.register`、`ctx.skills.register`、`ToolRunContext`
  与 `output.render` 契约，插件注册形状无需改写。
- 首次公开发布：补充 `publish/` 发布脚本（打包验证、npm 发布、GitHub 源码同步、市场索引
  生成与推送、发布后三处对照验收）以及 npm / 市场索引安装说明；这些维护者脚本不进入
  npm 包，也不影响插件运行时行为。

## 2.3.0

首个可用版本。把 WorkBuddy 的 `materials-studio-automation` skill（2.3.0，作者 701504）
移植为 DSH 原生插件：Python 脚本与模板原样保留，外面套一层原生工具 + bundled skill。

### 工具（8 个）

- `materials_studio_status` — 环境体检：已装版本、语言路径、RunMatScript、License、CPU、最近运行。
- `materials_studio_cases` — 列案例（35 个 Perl + Python 模板），按模块/关键词过滤。
- `materials_studio_preflight` — 细粒度预检：逐项 PASS/FAIL/WARN + 结论。
- `materials_studio_run` — 跑一次计算（内置 case 或自己的脚本），自动判定 PASS/FAIL。
- `materials_studio_jobs` — 列运行记录 / 展开某次的 manifest、判据、产物、日志。
- `materials_studio_batch` — 批量任务清单：并发、失败隔离、断点续跑、dry-run。
- `materials_studio_verify` — 只重跑判据，不重跑计算。
- `materials_studio_tools` — 白名单专项脚本：visualize_results、pl_syntax、api_discover、dftb_offline 等 11 个。

### 移植时做的适配

- **结果判据补数值证据**：上游 `01_forcite_geoopt` 只有 stdout 标志，PASS 时
  `converged: null`、`key_metrics: {}`。现从 MS 写出的 `<case> Status.txt` 抽
  `Iteration` / `rms force` / `max force` / `Total energy`，并按 `force_tolerance`
  0.005 kcal/mol/Å 给出 `converged: true`。
- **无 bash 的机器**：`selftest.py` 的 P4 集群脚本自检在 `cluster_adapter.py --self-check`
  输出 `SKIP(无 bash)` 时判为 PASS 并明确标注 SKIP（脚本已生成，只是没做 `bash -n`），
  不再把「本机没装 bash」误报成失败。
- **输出 schema 收窄到 DSH 子集**：`type` 必须是单个字符串，可空字段在 `toolResult()`
  里省略；渲染按载荷分派（status / run / jobs / batch / verify / tools）。
- **bundled skill**：注册 `materials-studio-automation`，正文取 `SKILL.md`（去 frontmatter）
  并在前面加一段「在 DSH 里用这个 skill」的工具表与约束；`resourceBase` 指向 skill 目录，
  模板与 references 可直接按相对路径读。
- **解释器探测**：先试 `py -3`、`python3`、`python`，再试配置里的 `pythonPath`，
  避开 Windows 上 Microsoft Store 的 `python.exe` 占位程序。
- **安全边界**：只跑白名单里的 `bin/*.py`，不接受任意脚本名；MS 2026+ 未校准前
  阻断 `.py` 分支；dry-run 不启动计算。
- **预检成败按所选路径判**：`preflight.py` 会把本机没装的版本（MS 2017 / MS 2026 校准）
  也打成 `[FAIL]`；`materials_studio_preflight` 改为按输出末尾的「结论：MS 20xx 环境 +
  许可 + Perl 案例语法就绪」定成败，并把其它版本的 FAIL 单独计数说明，不再误报「环境失败」。
- **不污染包目录**：跑 Python 子进程时强制 `PYTHONDONTWRITEBYTECODE=1`，插件运行后
  skill 目录里不再生成 `__pycache__/*.pyc`。

### 已知限制

- MS 2017 未装在本机，只有 2020.1 真机验证过；2017 路径按脚本默认值推断。
- MS 2026 未装，`allowUncalibrated` 下跑 `.py` 只能当调试，不能当结论。
- `materials_studio_batch` 的一次失败不会拖垮其它任务，但并发数建议 1~2。
