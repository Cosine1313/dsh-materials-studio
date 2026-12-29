# 发布清单

把 `dsh-materials-studio` 发出去，让陌生人能装。两条腿：**npm 包**（装的是包本身）
+ **市场索引**（告诉 DSH 的「发现」页有这个插件）。只发 npm 别人也能装，只是要自己
知道包名；只发索引则安装时会去 npm 找，找不到就失败。

在本机已经可以用 `plugin_manager action=install_bundle target=<插件目录绝对路径>` +
`set_bundle target=dsh-materials-studio enabled=true` 安装，下面的 npm / 索引流程是
面向公网发布的。

## 0. 一次性准备

- npm 账号：<https://www.npmjs.com/signup>，然后本机 `npm login`。
- GitHub 账号（用于托管索引与仓库，可选但建议）。
- 确认包名没被占：`npm view dsh-materials-studio version`。
- `package.json` 里 `author` / `homepage` / `repository.url` / `bugs.url` 已有真实
  GitHub 地址（Cosine1313），`check.mjs` 会拦住 `<YOUR...>` 这类占位符。

## 1. 自检

```powershell
node check.mjs
```

它做四件事：

1. 包结构检查：必需文件（`index.js`、`cordis.patch.yml`、`icon.svg`、`README.md`、
   `CHANGELOG.md`、`PUBLISHING.md`、`LICENSE`）、`dsh.bundle.patch`、`engines.dsh`、
   占位符、`private` 标记；
2. 确认没有 `node_modules`，且 skill 目录里没有 `.pyc` / `.pl` / `__pycache__` 与
   运行产物（`run_manifest.json`、`verify_report.json`、日志）；
3. 跑离线回归测试（`skills/materials-studio-automation/tests/test_offline.py`，14 个
   unittest，覆盖 verify_results 的 CSV / status_file 判据与 ms_kit 案例元数据）和
   `bin/selftest.py --quick`（10 项，含 47 个 .py 编译检查、schema 契约、判据合成、
   P3/P4 工具、CLI、零污染、版本一致）；
4. 版本一致：`package.json` 与 `SKILL.md` frontmatter 的 `version` 相同。

离线测试用的是 `py -3`（不是 `python`——Windows 上 `python` 常是 Microsoft Store
的占位程序，存在但什么都不做）。`check.mjs` 与 `selftest.py` 都设置了
`PYTHONDONTWRITEBYTECODE=1` / `sys.dont_write_bytecode = True`，避免自检本身在包内
留下 `__pycache__` 导致「包内零污染」判 FAIL。全绿才继续。

## 2. 发布前验证（dry-run）

维护者脚本都在 `publish/` 下，**不会进入 npm 包**。一条命令跑完自检、临时打包与
tarball 验证：

```powershell
node publish/release.mjs
```

它依次执行 `check.mjs` → `npm pack` 到临时目录 → `publish/verify-tarball.mjs`：
解包后用最小 `ctx` 替身加载 `index.js`，确认 8 个工具 + 1 个 bundled skill 注册成功、
disposer 能释放、缺服务时不崩，且 tarball 里没有 `publish/`、`node_modules/`、
`__pycache__`、`*.pyc` 或运行产物。

想人工看清单可以跑 `npm pack --dry-run --json`。`files` 白名单存在时 `.npmignore`
会被忽略，所以排除规则写在 `files` 里（例如 `tests/*.py` 而不是 `tests`）。

## 3. 发布到 npm

```powershell
node publish/release.mjs --publish
# 需要 2FA 时，用当前验证器生成的新 OTP：
node publish/release.mjs --publish --otp 123456
```

`release.mjs --publish` 会重新走完第 1、2 步，再执行
`npm publish <tarball> --access public`，最后用 `npm view` 核对版本。也可以直接
`npm publish --access public`，`prepublishOnly` 会自动再跑一遍 `check`。

发布后验证：

```powershell
npm view dsh-materials-studio version dist-tags --json
```

如果 npm 返回 `EOTP`，向用户索取当前 2FA 验证码后重试，不要绕过 2FA。

## 4. 同步 GitHub 源码

仓库是 <https://github.com/Cosine1313/dsh-materials-studio>（公开）。同步脚本用
Git Data API，不需要本机 git：

```powershell
node publish/sync-github.mjs --dry-run
node publish/sync-github.mjs
```

- 仓库不存在时自动创建公开仓库；
- 只同步 npm 包实际包含的文件（`npm pack --dry-run --json` 的 `files` 清单），
  不会把 `publish/`、`__pycache__`、`node_modules/` 带上去；
- 保留仓库根部的市场索引 `index.json` 与 `icons/`，不会被源码同步覆盖或删除。

GitHub token 从 `E:\App_data\DSH_data\bot\secrets.json` 的 `GITHUB_TOKEN` 读取
（也可用环境变量覆盖），任何日志都不打印 token。

## 5. 生成并发布市场索引

索引是静态 JSON，放在仓库根目录，由 jsDelivr 镜像 `main` 分支提供：

<https://cdn.jsdelivr.net/gh/Cosine1313/dsh-materials-studio@main/index.json>

```powershell
node publish/build-index.mjs --github Cosine1313
node publish/push-index.mjs --dry-run
node publish/push-index.mjs
```

`build-index.mjs` 从 npm registry 读取已发布版本、真实发布时间，以及**每个版本自己的**
`engines.dsh`（旧版本不会错用新版本的 engines），生成：

- `publish/site/index.json`：`title` 含 `en`/`zh`，`icon` 用相对路径 `icons/icon.svg`，
  `versions[]` 按发布时间升序；
- `publish/site/icons/icon.svg`：与 `icon.svg` 相同。

脚本会用 DSH 自带的 `@deepseek-ai/dsh-plugin-market-index` 校验索引；也可手动跑：

```powershell
$env:ELECTRON_RUN_AS_NODE='1'
& 'D:\app\Deepseek Harness\DeepSeek Harness.exe' publish\validate-index.mjs `
    publish\site\index.json https://cdn.jsdelivr.net/gh/Cosine1313/dsh-materials-studio@main/index.json
```

`push-index.mjs` 把 `publish/site/` 下的 `index.json` 与 `icons/icon.svg` 推到仓库根目录。
jsDelivr 有缓存，急用可访问
<https://purge.jsdelivr.net/gh/Cosine1313/dsh-materials-studio@main/index.json> 刷新。

## 6. 发布后验收

```powershell
node publish/verify-publish.mjs
```

它会核对：npm 上的版本 / `dist-tags.latest` / `engines.dsh` / tarball 可下载；
GitHub `main` 上每个包文件与本地逐字节一致；仓库根部 `index.json`、`icons/icon.svg`
与 jsDelivr 的索引和图标均可访问且内容一致。

## 7. 换版本时

1. 同步改版本号：`package.json`、`SKILL.md` frontmatter、`config.json`、
   `bin/selftest.py` 的 `VERSION`、`bin/launch.py` 写入 manifest 的 `skill_version`
   等（`check.mjs` 会拦住不一致）。
2. 重跑第 1、2 步。
3. 重复第 3～6 步。`build-index.mjs` 默认从 npm registry 自动取全部历史版本，无需手工
   维护 `--versions`；确需覆盖时可传 `--versions "版本@ISO时间@engines.dsh,..."`。
4. 推送索引后如 jsDelivr 仍返回旧内容，访问上面的 purge 地址再验。

## 8. 验收（当成陌生人）

在**干净的 profile** 里装一次，不要用开发时的 link：

```
plugin_manager  action=install_bundle  target=dsh-materials-studio@<版本>
plugin_manager  action=set_bundle      target=dsh-materials-studio enabled=true
```

装完开新会话，确认：

- 工具目录出现 `materials_studio_status` / `cases` / `preflight` / `run` / `jobs` /
  `batch` / `verify` / `tools`（全名带 `materials_studio_` 前缀）；
- 技能目录出现 `materials-studio-automation`；
- `materials_studio_status` 能报出 MS 2020.1、Perl / 32 位引擎与 License；
- `materials_studio_run` 跑 `hello` 与 `01_forcite_geoopt` 能得到 `verdict: PASS`。

## 常见坑

| 现象 | 原因 |
|---|---|
| `npm publish` 报 `private` | `package.json` 还有 `"private": true` |
| `check.mjs` 报占位符 | `package.json` 里还有 `<YOUR...>` 没换成真实地址 |
| `check.mjs` 报 `selftest.py --quick 失败 … 污染=['*.pyc×N', '__pycache__×N']` | 自检/测试在包内写了字节码；`selftest.py` 已设 `sys.dont_write_bytecode = True`，如果手工跑过 `python -m unittest` 需删掉 `__pycache__` 再跑 |
| 装完工具不出现 | 只 `install_bundle` 没 `set_bundle enabled=true`，或没进 `dsh.profile.bundles` |
| `materials_studio_run` 报 `needsConfirmation` | 目标 MS 版本未校准（2026+）或缺环境；先运行 `materials_studio_preflight` 按提示修 |
| 索引校验失败 `title` | `title` 必须是对象且含 `en` 键 |
