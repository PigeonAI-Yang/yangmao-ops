"""Regression tests for split-workspace paths and local ASR runtime discovery."""
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import common
import daily_storyboard
import openmotion_daily_gate
import openmotion_summary
import template_fitter


class RuntimeEnvironmentTest(unittest.TestCase):
    def test_workspace_root_prefers_explicit_env(self):
        with tempfile.TemporaryDirectory() as tmp:
            workspace = Path(tmp).resolve()
            with patch.dict(os.environ, {"YANGMAO_WORKSPACE": str(workspace)}):
                self.assertEqual(common.workspace_root(), workspace)

    def test_openmotion_template_paths_use_workspace_root_not_repo_ancestry(self):
        self.assertEqual(openmotion_summary.TEMPLATE,
                         common.ROOT / "video/templates/openmotion-projects/miejiang-summary")
        self.assertEqual(openmotion_daily_gate.MASTER,
                         common.ROOT / "video/templates/daily-openmotion-v1/index.html")
        self.assertEqual(daily_storyboard.TEMPLATES, common.ROOT / "video/templates")
        self.assertEqual(template_fitter.TEMPLATES, common.ROOT / "video/templates/openmotion-projects")

    def test_nvidia_runtime_dirs_are_activated_without_manual_path_edit(self):
        with tempfile.TemporaryDirectory() as tmp:
            site = Path(tmp) / "Lib" / "site-packages"
            cublas = site / "nvidia" / "cublas" / "bin"
            cudnn = site / "nvidia" / "cudnn" / "bin"
            cublas.mkdir(parents=True)
            cudnn.mkdir(parents=True)
            elsewhere = Path(tmp) / "elsewhere"
            with patch.object(sys, "path", [str(site)]), \
                    patch.dict(os.environ, {"PATH": str(elsewhere)}):
                dirs = common.activate_nvidia_runtime()
                self.assertEqual(dirs, [cublas, cudnn])
                parts = os.environ["PATH"].split(os.pathsep)
                self.assertEqual(parts[:2], [str(cublas), str(cudnn)])
                common.activate_nvidia_runtime()
                self.assertEqual(os.environ["PATH"].split(os.pathsep)[:2], [str(cublas), str(cudnn)])
                self.assertEqual(os.environ["PATH"].split(os.pathsep).count(str(cublas)), 1)


if __name__ == "__main__":
    unittest.main()
