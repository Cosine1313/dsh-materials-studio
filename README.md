# dsh-materials-studio

在 DeepSeek Harness 里直接驱动本机 **BIOVIA Materials Studio**：建模、力场优化、量子计算
（CASTEP / DMol3 / Forcite / DFTB+ / Reflex）、粉末 XRD、晶习预测与批量结果提取。

这是 WorkBuddy skill `materials-studio-automation`（v2.3.0）的 DSH 移植版：上游的
Python 脚本、35 个 Perl 案例模板、31 个 Python 模板与全部 references 原样保留，
外面套一层原生工具 + bundled skill，让模型在对话里直接调用，不必自己拼命令行。

当前插件版本为 **2.3.1**，适配 **DeepSeek Harness 0.4.0-rc.1**（`engines.dsh` 为
`^0.4.0-rc.1`）。2.3.1 只做宿主版本范围与版本元数据同步，功能行为与 2.3.0 相同。

已发布到 npm：**`dsh-materials-studio@2.3.1`**  
插件市场索引：<https://cdn.jsdelivr.net/gh/Cosine1313/dsh-materials-studio@main/index.json>  
源码仓库：<https://github.com/Cosine1313/dsh-materials-studio>

## 组成

| 部分 | 说明 |
|---|---|
| `index.js` | 宿主插件：注册 8 个原生工具 + 1 个 bundled skill |
| `skills/materials-studio-automation/` | skill 正文、16 个 `bin/*.py`、31 个 `templates/*.py`、8 篇 references、10 个示例结构 |
| `cordis.patch.yml` | bundle 挂载行 |
| `locale/*.json` | 插件列表里的中文 / 英文名称与描述 |

## 工具

| 工具 | 作用 | 启动 MS 计算 |
|---|---|---|
| `materials_studio_status` | 环境体检：已装版本、语言路径、RunMatScript、License、CPU、最近运行 | 否 |
| `materials_studio_cases` | 列案例（35 个 Perl + Python 模板），按模块/关键词过滤 | 否 |
| `materials_studio_preflight` | 细粒度预检：逐项 PASS/FAIL/WARN + 结论（成败按「所选版本路径」的结论判定；未安装版本的 FAIL 不计入） | 否 |
| `materials_studio_run` | 跑一次计算（内置 case 或自己的 .pl/.py），自动判定 PASS/FAIL | 是 |
| `materials_studio_jobs` | 列运行记录 / 展开某次的 manifest、判据、产物、日志 | 否 |
| `materials_studio_batch` | 批量任务清单：并发、失败隔离、断点续跑、dry-run | 是 |
| `materials_studio_verify` | 只重跑判据，不重跑计算（复核旧运行 / 查假绿） | 否 |
| `materials_studio_tools` | 白名单专项脚本：visualize_results、pl_syntax、api_discover、dftb_offline… | 视脚本 |

**推荐流程**：`status` → `cases`（挑案例）→ `run`（先 `dryRun: true` 看命令）→ 看判据 →
`jobs` / `verify` 复核。结果是 `PASS` 才算成功，`rc=0` 本身不能当结论。

## 前置条件

1. Windows，已登录图形会话。
2. 本机装有 Materials Studio（实测 **MS 2020.1**；脚本也识别 2017 与 2026+）：
   - 2017 / 2020.1：走 Perl 脚本 + x64 Server 的 `RunMatScript.bat` 无头引擎；
   - 2026+：走内置 Python（未校准前会被阻断，`allowUncalibrated: true` 仅供调试）。
3. 有效的 License Pack（`C:\Program Files (x86)\Common Files\Accelrys\LicensePack`）与
   一个 Python 3（只用标准库，`py -3` 即可）。
4. 结构输入文件（如 `skills/materials-studio-automation/examples/Methane.xsd`）。

## 安装

### 从 npm 安装（推荐）

```
plugin_manager  action=install_bundle  target=dsh-materials-studio@2.3.1
plugin_manager  action=set_bundle      target=dsh-materials-studio enabled=true
```

注意：`install_bundle` 只把包装进 `node_modules` 与 `dependencies`，**不会**自动进
`dsh.profile.bundles`；必须再跑一次 `set_bundle enabled=true` 才会真正挂载。

### 从市场索引安装

在 DSH 的「插件 → 发现 → 添加索引源」填入上面的市场索引地址，找到
**Materials Studio 材料计算** 后点击安装即可。

### 从本地开发目录安装

```
plugin_manager  action=install_bundle  target=<本目录绝对路径>
plugin_manager  action=set_bundle      target=dsh-materials-studio enabled=true
```

装好后新会话的工具目录里会出现上面 8 个工具，技能目录里出现 `materials-studio-automation`。
当前会话如果已经打开，重载插件或开新会话即可看到。

## 典型用法

```
materials_studio_status
materials_studio_cases    keyword=forcite
materials_studio_run      case=01_forcite_geoopt dryRun=true
materials_studio_run      case=01_forcite_geoopt workdir=ms-runs/geoopt
materials_studio_jobs     workdir=ms-runs/geoopt
materials_studio_verify   case=01_forcite_geoopt workdir=ms-runs/geoopt
materials_studio_tools    tool=result_summary args=["--root","ms-runs","--depth","3"]
```

`run` 的 `workdir` 相对路径按会话目录解析；默认落到 `~/ms_automation_outputs/<case>-<时间戳>`。
产物包括 `.xsd` / `.xcd` / `.csv`、`run_manifest.json` 与 `verify_report.json`。

## 判据是什么

`verify_results.py` 按三类证据判定，缺一不可：

1. **退出码** `rc == 0`；
2. **日志成功标志**（`run.log` + `<case>.pl.out` 合并，`[01]` 之类的标记）；
3. **数值证据**：CSV 数值 / 收敛标志；无 CSV 的 Forcite 案例从 `<case> Status.txt`
   抽 `Iteration`、`rms force`、`max force`、`Total energy`，残留力低于容差（0.005
   kcal/mol/Å）时 `converged: true`。

## 配置

```yaml
- id: materials-studio
  name: dsh-materials-studio
  config:
    pythonPath: 'D:\app\python\python.exe'       # 可选：指定解释器
    outputsRoot: 'D:\ms_runs'                    # 可选：运行产物根目录
```

## 许可

`skills/materials-studio-automation/` 内的脚本与文档来自 WorkBuddy skill
`materials-studio-automation` 2.3.0（skill-hub，作者 701504），本仓库对其做 DSH 适配；
原 skill 未附带许可证文本，这里按 MIT 保留署名并附 `LICENSE`。
