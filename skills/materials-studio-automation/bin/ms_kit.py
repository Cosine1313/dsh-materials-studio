#!/usr/bin/env python
# bin/ms_kit.py — DSH 插件（dsh-materials-studio）用的机器可读适配层
#
# 为什么单独一个文件：插件侧（index.js）需要「一次调用拿到结构化状态/案例/历史运行」，
# 而 preflight.py 输出的是给人看的文本、launch.py 直接跑计算。这里只做只读汇总，
# 不启动计算、不改任何文件，输出单个 JSON 对象到 stdout（--json 为默认行为）。
#
# 用法：
#   python bin/ms_kit.py status [--outputs-root DIR] [--depth N]
#   python bin/ms_kit.py cases  [--language perl|python|all] [--keyword K]
#   python bin/ms_kit.py jobs   [--outputs-root DIR] [--depth N] [--limit N]
#   python bin/ms_kit.py read   --workdir DIR
#
# 注意：VERSION 必须与 config.json / SKILL.md / 其他 bin/*.py 一致（selftest 会查）。

import argparse
import glob
import json
import os
import re
import shutil
import sys

VERSION = "2.3.1"

HERE = os.path.dirname(os.path.abspath(__file__))
SKILL_DIR = os.path.dirname(HERE)
TEMPLATES_DIR = os.path.join(SKILL_DIR, "templates")
EXAMPLES_DIR = os.path.join(SKILL_DIR, "examples")

sys.path.insert(0, HERE)
sys.path.insert(0, TEMPLATES_DIR)

DEFAULT_OUTPUTS = os.path.join(os.path.expanduser("~"), "ms_automation_outputs")

# MS 2017 的 6 个 AMD32 专属案例：MS 2026 原生引擎不需要，也没有 .py 双胞胎
AMD32_ONLY = {
    "04b_castep_geoopt_amd32", "05b_castep_energy_amd32",
    "06b_dmol3_energy_amd32", "06c_dmol3_geoopt_amd32",
    "07b_dftb_energy_amd32", "07c_dftb_geoopt_amd32",
}


def cpu_vendor():
    """CPU 厂商（只读注册表，无子进程）。AMD Zen 跑 MS 2017 量子模块会 SIGILL，需提前提示。"""
    try:
        import winreg
        with winreg.OpenKey(winreg.HKEY_LOCAL_MACHINE,
                            r"HARDWARE\DESCRIPTION\System\CentralProcessor\0") as key:
            val, _ = winreg.QueryValueEx(key, "VendorIdentifier")
            if val:
                return str(val).strip()
    except Exception:
        pass
    return "unknown"


def _safe_exists(path):
    try:
        return bool(path) and os.path.exists(path)
    except Exception:
        return False


def load_cases():
    """返回 (perl 案例名列表, 元数据 dict)。templates/perl_lib.py 是唯一事实来源。"""
    try:
        import perl_lib
        cases = sorted(perl_lib.PERL_CASES)
        meta = getattr(perl_lib, "PERL_CASES_META", {}) or {}
        return cases, meta
    except Exception as exc:
        return [], {"__error__": str(exc)}


def py_templates():
    out = []
    for p in sorted(glob.glob(os.path.join(TEMPLATES_DIR, "*.py"))):
        name = os.path.splitext(os.path.basename(p))[0]
        if name.startswith("_"):
            continue
        out.append(name)
    return out


def build_status(outputs_root, depth):
    from common import calibration_status, get_config
    cfg = get_config()
    profile = cfg.resolve_profile()
    cases, meta = load_cases()
    pys = py_templates()

    perl = profile.get("perl") or None
    py = profile.get("python") or None
    lic = profile.get("license") or ""

    checks = []
    if profile.get("chosen"):
        checks.append({"name": "识别到 Materials Studio", "ok": True,
                       "detail": "%s（语言路径 %s）" % (profile["chosen"], profile["language"])})
    else:
        checks.append({"name": "识别到 Materials Studio", "ok": False,
                       "detail": "未探测到 MS 2017 / 2020 / 2026 安装，检查 config.json 里的路径"})

    if perl:
        ok_exe = _safe_exists(perl.get("exe"))
        checks.append({"name": "Perl 解释器", "ok": ok_exe, "detail": perl.get("exe") or ""})
        ok_bat = _safe_exists(perl.get("runmatscript"))
        checks.append({"name": "RunMatScript.bat（无头引擎）", "ok": ok_bat,
                       "detail": perl.get("runmatscript") or ""})
        ok_lib = _safe_exists(perl.get("lib"))
        checks.append({"name": "MaterialsScript Perl 库", "ok": ok_lib, "detail": perl.get("lib") or ""})
    else:
        checks.append({"name": "Perl 分支", "ok": False, "detail": "当前选定版本不使用 Perl 路径"})

    if py:
        ok_py = _safe_exists(py.get("exe"))
        checks.append({"name": "MS 2026+ 内置 Python", "ok": ok_py, "detail": py.get("exe") or ""})

    checks.append({"name": "License Pack", "ok": bool(lic),
                   "detail": lic or "未探测到 BIOVIA/Accelrys LicensePack 目录"})

    calib = calibration_status()
    checks.append({"name": "MS 2026 Python 分支校准", "ok": bool(calib.get("ok")),
                   "detail": calib.get("reason") or "已校准"})

    runs = collect_runs(outputs_root, depth, limit=10)

    return {
        "ok": True,
        "kitVersion": VERSION,
        "skillDir": SKILL_DIR,
        "configPath": os.path.join(SKILL_DIR, "config.json"),
        "outputsRoot": outputs_root,
        "cpuVendor": cpu_vendor(),
        "amdQuantumWarning": cpu_vendor() == "AuthenticAMD",
        "ms": {
            "installed": profile.get("installed") or [],
            "chosen": profile.get("chosen"),
            "language": profile.get("language"),
            "ext": profile.get("ext"),
            "license": lic,
            "perl": perl,
            "python": py,
        },
        "calibration": calib,
        "cases": {"perl": len(cases), "python": len(pys)},
        "checks": checks,
        "ready": all(c["ok"] for c in checks if c["name"] not in
                     ("MS 2026 Python 分支校准",)),
        "recentRuns": runs,
    }


def collect_runs(root, depth, limit=20):
    """递归找 run_manifest.json（含 batch 子目录），按 started_at 倒序。"""
    root = os.path.abspath(os.path.expanduser(root))
    if not os.path.isdir(root):
        return []
    found = []
    base_depth = root.rstrip("\\/").count(os.sep)
    for dirpath, dirnames, filenames in os.walk(root):
        if dirpath.count(os.sep) - base_depth > depth:
            dirnames[:] = []
            continue
        if "run_manifest.json" not in filenames:
            continue
        mpath = os.path.join(dirpath, "run_manifest.json")
        try:
            with open(mpath, "r", encoding="utf-8") as fh:
                man = json.load(fh)
        except Exception:
            continue
        vpath = os.path.join(dirpath, "verify_report.json")
        verdict = man.get("verdict")
        if not verdict and os.path.isfile(vpath):
            try:
                with open(vpath, "r", encoding="utf-8") as fh:
                    verdict = json.load(fh).get("verdict")
            except Exception:
                pass
        found.append({
            "workdir": dirpath,
            "case": man.get("case"),
            "msVersion": man.get("ms_version"),
            "verdict": verdict or "NOT_VERIFIED",
            "rc": man.get("rc"),
            "startedAt": man.get("started_at"),
            "elapsedS": man.get("elapsed_s"),
            "log": man.get("log"),
        })
    found.sort(key=lambda r: r.get("startedAt") or "", reverse=True)
    return found[:limit]


def build_cases(language, keyword):
    cases, meta = load_cases()
    pys = set(py_templates())
    kw = (keyword or "").lower().strip()

    perl_rows = []
    for name in cases:
        m = meta.get(name)
        if m and len(m) >= 4:
            mod, task, inp, note = m[0], m[1], m[2], m[3]
        else:
            mod, task, inp, note = "", "", "", "(基础/辅助案例)"
        row = {
            "name": name,
            "module": mod,
            "task": task,
            "input": inp,
            "note": note,
            "pythonTwin": name in pys,
            "amd32Only": name in AMD32_ONLY,
        }
        if kw and kw not in " ".join([name, mod, task, note]).lower():
            continue
        perl_rows.append(row)

    py_rows = []
    for name in sorted(pys):
        if name in ("perl_lib", "hello"):
            continue
        if kw and kw not in name.lower():
            continue
        py_rows.append({"name": name, "template": os.path.join(TEMPLATES_DIR, name + ".py")})

    return {
        "ok": True,
        "kitVersion": VERSION,
        "perl": [] if language == "python" else perl_rows,
        "python": [] if language == "perl" else py_rows,
        "counts": {"perl": len(perl_rows), "python": len(py_rows)},
        "note": "Perl 案例由 launch.py 从 templates/perl_lib.py 渲染成 .pl 后交给 RunMatScript；"
                "Python 模板对应 MS 2026+ 的 .py 分支（需先校准）。",
    }


# Perl 脚本里写死的默认入参：my @inputs = @ARGV ? @ARGV : ("a.xsd", "b.xsd");
_ARGV_DEFAULT_RE = re.compile(r"@inputs\s*=\s*@ARGV\s*\?\s*@ARGV\s*:\s*\(\s*(.*?)\)\s*;", re.S)


def _sha256(path):
    import hashlib
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _example_file(name):
    """在 examples/ 下按不区分大小写找文件（案例里 methane.xsd 与 Methane.xsd 大小写不一致）。"""
    direct = os.path.join(EXAMPLES_DIR, name)
    if os.path.isfile(direct):
        return direct
    try:
        for entry in os.listdir(EXAMPLES_DIR):
            if entry.lower() == name.lower():
                return os.path.join(EXAMPLES_DIR, entry)
    except OSError:
        pass
    return None


def build_examples(case_name=None):
    """列出内置案例所需的示例输入文件（examples/），供插件在开跑前拷进 workdir。

    返回 {ok, cases: {case: {files:[{name,source,bytes,sha256}], env:{...}, missing:[...]}}}。
    """
    cases, _meta = load_cases()
    try:
        import perl_lib
        sources = perl_lib.PERL_CASES
    except Exception as exc:
        return {"ok": False, "error": "无法读取 templates/perl_lib.py: %s" % exc, "cases": {}}

    names = [case_name] if case_name else cases
    out = {}
    for name in names:
        src = sources.get(name)
        if src is None:
            out[name] = {"files": [], "env": {}, "missing": [], "error": "未知案例: %s" % name}
            continue
        m = _ARGV_DEFAULT_RE.search(src)
        wanted = re.findall(r'"([^"]+)"', m.group(1)) if m else []
        # 22 号吸附案例除框架外还要吸附质：脚本用 $ENV{MS_ADSORBATE} / $ENV{MS_INPUTS_DIR} 定位
        env = {}
        if "MS_ADSORBATE" in src or "MS_INPUTS_DIR" in src:
            wanted = wanted + ["Methane.xsd"]
            env = {"MS_ADSORBATE": "Methane.xsd", "MS_INPUTS_DIR": "."}
        files, missing = [], []
        seen = set()
        for w in wanted:
            key = w.lower()
            if key in seen:
                continue
            seen.add(key)
            p = _example_file(w)
            if p is None:
                missing.append(w)
                continue
            files.append({"name": w, "source": p, "bytes": os.path.getsize(p), "sha256": _sha256(p)})
        # 案例里 methane.xsd 是小写、examples 里是 Methane.xsd：统一用 examples 的真实文件名
        for f in files:
            f["name"] = os.path.basename(f["source"])
        out[name] = {"files": files, "env": env, "missing": missing}

    payload = {"ok": True, "examplesDir": EXAMPLES_DIR, "cases": out}
    if case_name:
        payload["case"] = out.get(case_name, {})
    return payload


def build_read(workdir):
    wd = os.path.abspath(os.path.expanduser(workdir))
    out = {"ok": True, "workdir": wd, "manifest": None, "verify": None,
           "artifacts": [], "logTail": ""}
    mpath = os.path.join(wd, "run_manifest.json")
    if os.path.isfile(mpath):
        try:
            with open(mpath, "r", encoding="utf-8") as fh:
                out["manifest"] = json.load(fh)
        except Exception as exc:
            out["ok"] = False
            out["error"] = "run_manifest.json 解析失败: %s" % exc
    vpath = os.path.join(wd, "verify_report.json")
    if os.path.isfile(vpath):
        try:
            with open(vpath, "r", encoding="utf-8") as fh:
                out["verify"] = json.load(fh)
        except Exception as exc:
            out["error"] = "verify_report.json 解析失败: %s" % exc
    for pat in ("*.csv", "*.xcd", "*.bands", "*.xsd", "*.stp", "*.out"):
        for p in sorted(glob.glob(os.path.join(wd, pat))):
            out["artifacts"].append({"name": os.path.basename(p),
                                     "bytes": os.path.getsize(p)})
    log = os.path.join(wd, "run.log")
    if os.path.isfile(log):
        try:
            with open(log, "r", encoding="utf-8", errors="replace") as fh:
                out["logTail"] = fh.read()[-3000:]
        except Exception:
            pass
    if out["manifest"] is None and out["verify"] is None:
        out["ok"] = False
        out["error"] = "该目录下没有 run_manifest.json / verify_report.json（不是 launch.py 的工作目录）"
    return out


def main(argv=None):
    ap = argparse.ArgumentParser(description="DSH 插件适配层（只读，JSON 输出）v%s" % VERSION)
    sub = ap.add_subparsers(dest="cmd", required=True)

    p_status = sub.add_parser("status")
    p_status.add_argument("--outputs-root", default=DEFAULT_OUTPUTS)
    p_status.add_argument("--depth", type=int, default=3)

    p_cases = sub.add_parser("cases")
    p_cases.add_argument("--language", choices=["perl", "python", "all"], default="all")
    p_cases.add_argument("--keyword", default=None)

    p_jobs = sub.add_parser("jobs")
    p_jobs.add_argument("--outputs-root", default=DEFAULT_OUTPUTS)
    p_jobs.add_argument("--depth", type=int, default=3)
    p_jobs.add_argument("--limit", type=int, default=20)

    p_read = sub.add_parser("read")
    p_read.add_argument("--workdir", required=True)

    p_examples = sub.add_parser("examples")
    p_examples.add_argument("--case", default=None)
    p_examples.add_argument("--seed-to", default=None,
                            help="把该案例所需示例输入拷进此目录（写操作，仅 --case 时有效）")

    args = ap.parse_args(argv)

    if args.cmd == "status":
        payload = build_status(args.outputs_root, args.depth)
    elif args.cmd == "cases":
        payload = build_cases(args.language, args.keyword)
    elif args.cmd == "jobs":
        payload = {"ok": True, "outputsRoot": os.path.abspath(os.path.expanduser(args.outputs_root)),
                   "runs": collect_runs(args.outputs_root, args.depth, limit=args.limit)}
    elif args.cmd == "examples":
        payload = build_examples(args.case)
        if args.seed_to and args.case:
            target = os.path.abspath(os.path.expanduser(args.seed_to))
            os.makedirs(target, exist_ok=True)
            seeded = []
            for f in payload.get("case", {}).get("files", []):
                dst = os.path.join(target, f["name"])
                if not os.path.isfile(dst):
                    shutil.copy(f["source"], dst)
                seeded.append({"name": f["name"], "path": dst, "bytes": os.path.getsize(dst),
                               "sha256": _sha256(dst), "existed": False})
            payload["seeded"] = seeded
            payload["seedTo"] = target
    else:
        payload = build_read(args.workdir)

    print(json.dumps(payload, ensure_ascii=False, indent=2))
    return 0 if payload.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
