# 模板与 API 发现流程（v1.10.0：MS 2017 Perl + MS 2026+ Python）

## 为什么不能靠搜索引擎写 MS 脚本
MS 的完整脚本 API（类名、方法名、属性名、枚举值）**只随安装介质提供**，保存在本机
内置 MaterialsScript 在线帮助里，公开渠道没有完整签名。网上的零散代码（CSDN 等）版本
参差、键名常错。正确起点只有两个：

1. **官方示例** `D:\Materials Studio 2017\Materials Studio 17.1 x64 Server\share\Examples\Scripting\`
   —— 与 2017 API 严格匹配，是"真值模板"。重点参考：
   - `BuildMethane.pl`        建结构 + Forcite 优化
   - `BuildStudyTable.pl`      结果汇总到 Study Table
   - `ForeachDocument.pl`      遍历项目内 3DAtomistic 文档
   - `DFTBEval.pl`             带 `Settings(...)` 跑 DMol3/DFTB+，含异常捕获范式
2. **本地 API 文档** `D:\Materials Studio 2017\Materials Studio 17.1\share\doc\content\scripting\scriptingapi\*.htm`（只在**客户端**安装里有）
   —— 按对象逐个页面列出方法/属性/枚举。

> **包内零 `.pl` 是设计纪律**：skill-hub 拒绝上传含 `.pl` 的包，因此本目录**不存放任何
> `.pl` 文件**，也没有 `reference/` 子目录。MS 2017 的 Perl 案例一律以**字符串**形式存在
> `templates/perl_lib.py` 的 `PERL_CASES` 字典里。

## CopyScript 起步法（每个新任务都先走这步）
1. 打开 Materials Studio GUI，手动把任务参数点好（模块、力场、精度…）。
2. 在计算对话框里点 **Copy Script**：
   - **MS 2017（Perl）**：复制出来的 Perl 源码作为新案例，整理成 `perl_lib.py` 中
     `PERL_CASES["<案例名>"] = r"""..."""` 的字符串条目，并在 `PERL_CASES_META`
     登记（模块/任务/示例输入/说明）。改造时加入 `ARGV` 输入、for 循环、Study Table。
   - **MS 2026+（Python）**：复制出来的 Python 源码替换同名 `templates/<case>.py` 里
     标 `[VERIFY]` 的 API 段，经真机跑通后按 `references/ms2026_calibration.md`
     用 `bin/calibrate_ms2026.py --mark-calibrated` 留校准证据。
3. **不要**把导出脚本另存为 `templates/reference/*.pl` 或本目录的 `.pl`——包内必须保持零 `.pl`。
   需要留档对照时，把"原始导出脚本"作为注释或字符串附在对应案例旁边，或存到 skill 包外的
   `~/ms_automation_outputs/`。
4. 新增 Perl 案例后跑 `python bin/pl_syntax.py <案例名>` 做真实 `perl -c` 语法校验
   （免许可）；`python bin/launch.py --list` 会自动带出新登记的案例。

## 调用方式（统一用 --case，不用 --script 裸 .pl）
```bash
# MS 2017：从 perl_lib.py 渲染成 <workdir>/<case>.pl 再交给 RunMatScript
python bin/launch.py --case 02_forcite_energy --workdir out -- Methane.xsd

# 只查看命令、不计算（v1.10.0）
python bin/launch.py --case 02_forcite_energy --dry-run --workdir out -- Methane.xsd

# 超时 / 失败重试（v1.10.0）
python bin/launch.py --case 05_castep_energy --timeout 1800 --retries 1 --workdir out -- NaCl.cif

# MS 2026+：内置 Python 跑 templates/*.py（需先完成校准）
python bin/launch.py --ms 2026 --case 01_forcite_geoopt --workdir out -- Methane.xsd
```
`--script PATH` 仍可用于跑工作目录里的外部脚本，但**新案例一律优先 `--case`**。

## flat vs project 模式（RunMatScript）
- `-flat`（默认）：脚本直接处理**工作目录**里的文件，`$Documents{"x.xsd"}` 读 cwd 里的 .xsd。
  最适合"一批结构进、结果出"。
- `-project`：在 `<script>.stp` 工程内运行，脚本需自行 import 外部文件进工程。
  该模式尚未真机验证（见 SKILL.md P3-2），使用前请先在简单案例上试跑。

## 真机验证纪律
- 语法预检（免许可）：`python bin/pl_syntax.py`（对全部 Perl 案例做真实 `perl -c`）；
  单案例：`python bin/pl_syntax.py 02_forcite`。
- 真机跑：`python bin/launch.py --case <名> --workdir <out> -- <结构文件>`。
- 成功判据（v1.9.0 起自动化）：不再是 `rc=0` 单独判定——`launch.py` 跑完自动做
  `rc + run.log 致命错误 + 结果 CSV 关键数值/收敛标志` 校验，写 `verify_report.json`，
  `PASS` 才算成功；可用 `--verify-only` 只复查已有 workdir。
- 产物写 skill 之外的 `~/ms_automation_outputs`，不污染 skill 包。
