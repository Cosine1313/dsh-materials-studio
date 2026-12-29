# -*- coding: utf-8 -*-
"""离线回归测试：不启动 Materials Studio。

运行：
    python -m unittest discover -s tests -v
"""
import json
import os
import shutil
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
BIN = os.path.join(os.path.dirname(HERE), "bin")
sys.path.insert(0, BIN)

import verify_results as vr  # noqa: E402
import ms_kit  # noqa: E402


class TestVerifyStatusEvidence(unittest.TestCase):
    """[v2.3.0-dsh] Forcite 无 CSV 案例的证据抽取与收敛判定。"""

    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="ms-dsh-test-")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def _write(self, name, text):
        with open(os.path.join(self.dir, name), "w", encoding="utf-8") as fh:
            fh.write(text)

    def _case_files(self, case="01_forcite_geoopt", marker="[01]", forces=(0.001273, 0.002205), iterations=20):
        self._write(case + ".pl.out", "%s Methane.xsd: E=1.9e-09 -> Methane_geoopt.xsd\n" % marker)
        self._write(case + " Status.txt", (
            "Iteration:    %d\n"
            "Total energy                    :           0.000000 kcal/mol\n"
            "rms force  :  %.6E kcal/mol/A\n"
            "max force  :  %.6E kcal/mol/A\n" % (iterations, forces[0], forces[1])
        ))

    def test_status_file_gives_converged_metrics(self):
        self._case_files()
        rep = vr.verify_case("01_forcite_geoopt", self.dir)
        self.assertEqual(rep["verdict"], "PASS", rep["errors"])
        self.assertTrue(rep["converged"])
        self.assertEqual(rep["key_metrics"]["iterations"], 20.0)
        self.assertAlmostEqual(rep["key_metrics"]["rms_force_kcal_per_mol_per_A"], 0.001273)
        self.assertAlmostEqual(rep["key_metrics"]["max_force_kcal_per_mol_per_A"], 0.002205)

    def test_high_force_not_converged(self):
        self._case_files(forces=(0.02, 0.04))
        rep = vr.verify_case("01_forcite_geoopt", self.dir)
        # 判据本身不因未收敛而改判 FAIL，但必须如实标 converged=False
        self.assertEqual(rep["verdict"], "PASS", rep["errors"])
        self.assertFalse(rep["converged"])

    def test_missing_status_file_leaves_converged_unknown(self):
        self._write("01_forcite_geoopt.pl.out", "[01] boom\n")
        rep = vr.verify_case("01_forcite_geoopt", self.dir)
        self.assertEqual(rep["verdict"], "PASS", rep["errors"])
        self.assertIsNone(rep["converged"])

    def test_missing_tag_fails(self):
        self._case_files(marker="[nope]")
        rep = vr.verify_case("01_forcite_geoopt", self.dir)
        self.assertEqual(rep["verdict"], "FAIL")
        self.assertTrue(any("成功标志" in e for e in rep["errors"]))

    def test_no_magic_success_without_measurement(self):
        self._write("hello.pl.out", "[hello] ok\n")
        rep = vr.verify_case("hello", self.dir)
        self.assertEqual(rep["verdict"], "PASS", rep["errors"])
        self.assertEqual(rep["key_metrics"], {})

    def test_bad_rc_fails(self):
        self._case_files()
        rep = vr.verify_case("01_forcite_geoopt", self.dir, rc=2)
        self.assertEqual(rep["verdict"], "FAIL")
        self.assertTrue(any("退出码" in e for e in rep["errors"]))


class TestVerifyCsv(unittest.TestCase):
    def setUp(self):
        self.dir = tempfile.mkdtemp(prefix="ms-dsh-test-")

    def tearDown(self):
        shutil.rmtree(self.dir, ignore_errors=True)

    def test_energy_csv_gives_metric(self):
        with open(os.path.join(self.dir, "02_forcite_energy.pl.out"), "w", encoding="utf-8") as fh:
            fh.write("[02] Methane.xsd: total_energy=-1.23e-09\n")
        with open(os.path.join(self.dir, "energy_report.csv"), "w", encoding="utf-8") as fh:
            fh.write("structure,total_energy_kcal_per_mol\nMethane.xsd,-1.23e-09\n")
        rep = vr.verify_case("02_forcite_energy", self.dir)
        self.assertEqual(rep["verdict"], "PASS", rep["errors"])
        self.assertIn("total_energy_kcal_per_mol", rep["key_metrics"])
        self.assertAlmostEqual(rep["key_metrics"]["total_energy_kcal_per_mol"], -1.23e-09)

    def test_missing_csv_fails(self):
        with open(os.path.join(self.dir, "02_forcite_energy.pl.out"), "w", encoding="utf-8") as fh:
            fh.write("[02] Methane.xsd\n")
        rep = vr.verify_case("02_forcite_energy", self.dir)
        self.assertEqual(rep["verdict"], "FAIL")
        self.assertTrue(any("缺失" in e for e in rep["errors"]))

    def test_fatal_token_fails(self):
        with open(os.path.join(self.dir, "02_forcite_energy.pl.out"), "w", encoding="utf-8") as fh:
            fh.write("[02] ok\nRuntime error: license checkout failed\n")
        with open(os.path.join(self.dir, "energy_report.csv"), "w", encoding="utf-8") as fh:
            fh.write("structure,total_energy_kcal_per_mol\nMethane.xsd,-1.23e-09\n")
        rep = vr.verify_case("02_forcite_energy", self.dir)
        self.assertEqual(rep["verdict"], "FAIL")


class TestKitData(unittest.TestCase):
    """只读数据面：案例索引与 schema 完整。"""

    def test_cases_count_and_shape(self):
        names, meta = ms_kit.load_cases()
        self.assertIsInstance(names, (list, tuple))
        self.assertEqual(len(names), 35)
        self.assertEqual(len(meta), 35)
        self.assertIn("01_forcite_geoopt", names)

    def test_build_cases_keyword(self):
        out = ms_kit.build_cases("perl", "forcite")
        self.assertTrue(out["ok"])
        self.assertGreater(len(out["perl"]), 0)
        for row in out["perl"]:
            self.assertIn("name", row)
            self.assertIn("module", row)

    def test_build_cases_all_has_counts(self):
        out = ms_kit.build_cases(None, None)
        self.assertTrue(out["ok"])
        self.assertEqual(len(out["perl"]), 35)
        self.assertIn("counts", out)

    def test_every_spec_case_exists(self):
        cases = {r["name"] for r in ms_kit.build_cases(None, None)["perl"]}
        missing = sorted(set(vr.SPEC) - cases)
        self.assertEqual(missing, [], "SPEC has unknown case names: %s" % missing)


class TestSchemaContract(unittest.TestCase):
    """离线校验结果报告的 JSON 可序列化与关键字段。"""

    def test_report_roundtrip(self):
        d = tempfile.mkdtemp(prefix="ms-dsh-test-")
        try:
            with open(os.path.join(d, "hello.pl.out"), "w", encoding="utf-8") as fh:
                fh.write("[hello] ok\n")
            rep = vr.verify_case("hello", d)
            text = json.dumps(rep, ensure_ascii=False)
            back = json.loads(text)
            for key in ("verdict", "converged", "key_metrics", "errors", "warnings"):
                self.assertIn(key, back)
            self.assertEqual(back["verdict"], "PASS")
        finally:
            shutil.rmtree(d, ignore_errors=True)


if __name__ == "__main__":
    unittest.main(verbosity=2)
