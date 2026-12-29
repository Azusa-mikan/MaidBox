import importlib.metadata
import subprocess
import sys
import unittest
from unittest.mock import patch

import telebox
from telebox import pip_install


class PipInstallTest(unittest.TestCase):
    def test_exported(self):
        self.assertIn('pip_install', telebox.__all__)
        self.assertIs(telebox.pip_install, pip_install)

    def test_rejects_empty_or_non_string_spec(self):
        for bad in ('', '   ', None, 123):
            with self.assertRaises(ValueError):
                pip_install(bad)

    def test_skips_installed_bare_package(self):
        with patch('telebox._pip.importlib.metadata.version', return_value='1.0.0'), \
                patch('telebox._pip.subprocess.run') as run:
            pip_install('httpx')
            run.assert_not_called()

    def test_skips_satisfied_constraint_and_inapplicable_marker(self):
        with patch('telebox._pip.importlib.metadata.version', return_value='2.1'), \
                patch('telebox._pip.subprocess.run') as run:
            pip_install('example>=2,<3', "not-installed; python_version < '2'")
            run.assert_not_called()

    def test_rejects_pip_options_local_paths_and_direct_urls(self):
        with patch('telebox._pip.subprocess.run') as run:
            for bad in ('-r requirements.txt', './test.whl', 'x @ https://example.com/x.whl'):
                with self.subTest(bad=bad), self.assertRaises(ValueError):
                    pip_install(bad)
            run.assert_not_called()

    def test_installs_missing_and_versioned_specs_then_invalidates_caches(self):
        def version(name):
            if name == 'installed-pkg':
                return '1.0.0'
            raise importlib.metadata.PackageNotFoundError(name)

        completed = subprocess.CompletedProcess([], 0, '', '')
        with patch('telebox._pip.importlib.metadata.version', side_effect=version), \
                patch('telebox._pip.subprocess.run', return_value=completed) as run, \
                patch('telebox._pip.importlib.invalidate_caches') as invalidate:
            pip_install('installed-pkg', 'missing-pkg', 'httpx>=0.27')
            run.assert_called_once_with(
                [sys.executable, '-m', 'pip', 'install', '--disable-pip-version-check', 'missing-pkg', 'httpx>=0.27'],
                capture_output=True, text=True, timeout=240,
            )
            invalidate.assert_called_once()

    def test_falls_back_to_uv_when_pip_missing(self):
        no_pip = subprocess.CompletedProcess([], 1, '', f'{sys.executable}: No module named pip\n')
        ok = subprocess.CompletedProcess([], 0, '', '')
        with patch('telebox._pip.importlib.metadata.version', side_effect=importlib.metadata.PackageNotFoundError('x')), \
                patch('telebox._pip.subprocess.run', side_effect=[no_pip, ok]) as run, \
                patch('telebox._pip.shutil.which', return_value='/usr/bin/uv'):
            pip_install('x')
            self.assertEqual(run.call_args_list[1].args[0], ['/usr/bin/uv', 'pip', 'install', '--python', sys.executable, 'x'])

    def test_raises_runtime_error_with_stderr_summary(self):
        failed = subprocess.CompletedProcess([], 1, '', 'line 1\nERROR: No matching distribution found\n')
        with patch('telebox._pip.importlib.metadata.version', side_effect=importlib.metadata.PackageNotFoundError('x')), \
                patch('telebox._pip.subprocess.run', return_value=failed):
            with self.assertRaisesRegex(RuntimeError, 'No matching distribution found'):
                pip_install('x')
