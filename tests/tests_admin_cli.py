"""Regression checks for administrator setup; no real accounts are changed."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("create_user", ROOT / "scripts/create-user.py")
CLI = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(CLI)

# Synthetic fixtures are never used to create an account.
VALID = "SyntheticFixture42!"
OTHER = "DifferentFixture42!"
CHILD_OUTPUT = "synthetic-private-child-output"


class InteractiveSetupTests(unittest.TestCase):
    def invoke(self, names=None, secrets=None, *, tty=True, child=None,
               child_error=None, role="admin"):
        stdout, stderr = io.StringIO(), io.StringIO()
        terminal = Mock()
        terminal.isatty.return_value = tty
        arguments = ["create-user.py"] + (["--admin"] if role == "admin" else [])
        result = child or subprocess.CompletedProcess(CLI.HELPER_COMMAND, 0, "", "")
        with (
            patch.object(CLI.sys, "stdin", terminal),
            patch.object(CLI.sys, "argv", arguments),
            patch("builtins.input", side_effect=names or []) as input_mock,
            patch.object(CLI.getpass, "getpass", side_effect=secrets or []) as getpass_mock,
            patch.object(CLI.subprocess, "run", return_value=result,
                         side_effect=child_error) as run_mock,
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            status = CLI.main()
        output = stdout.getvalue() + stderr.getvalue()
        for forbidden in [VALID, OTHER, CHILD_OUTPUT, "Traceback", "ZodError"]:
            self.assertTrue(forbidden not in output, "Output must not reveal input or stack traces")
        return status, output, run_mock, input_mock, getpass_mock

    def test_admin_default_and_stdin_only_transport(self):
        status, output, run, _, _ = self.invoke(names=[""], secrets=[VALID, VALID])
        self.assertEqual(status, 0)
        self.assertIn("http://127.0.0.1:8080", output)
        run.assert_called_once()
        args, kwargs = run.call_args
        self.assertEqual(args[0], CLI.HELPER_COMMAND)
        self.assertTrue(VALID not in str(args), "Password must not appear in arguments")
        data = json.loads(kwargs["input"])
        self.assertEqual(data["username"], "admin")
        self.assertEqual(data["role"], "admin")
        self.assertTrue(data["password"] == VALID, "Password must be sent through stdin")
        self.assertTrue(kwargs["capture_output"])
        self.assertFalse(kwargs["check"])
        self.assertNotIn("env", kwargs)

    def test_short_long_and_missing_mix_retry_before_confirmation(self):
        status, output, run, _, secret_input = self.invoke(
            names=["test_profile"],
            secrets=["Short1!", "A" * 256 + "1", "OnlyLettersHere", "123456789012",
                     VALID, VALID],
        )
        self.assertEqual(status, 0)
        self.assertIn("слишком короткий", output)
        self.assertIn("слишком длинный", output)
        self.assertIn("хотя бы одну цифру", output)
        self.assertEqual(secret_input.call_count, 6)
        run.assert_called_once()

    def test_mismatch_retries_both_password_prompts(self):
        status, output, run, _, secret_input = self.invoke(
            names=["test_profile"], secrets=[VALID, OTHER, VALID, VALID],
        )
        self.assertEqual(status, 0)
        self.assertIn("Пароли не совпадают", output)
        self.assertEqual(secret_input.call_count, 4)
        run.assert_called_once()

    def test_invalid_username_retries_and_user_has_no_default(self):
        status, output, run, names, _ = self.invoke(
            names=["", "ab", "_invalid", "bad name", "x" * 41, "test_profile"],
            secrets=[VALID, VALID], role="user",
        )
        self.assertEqual(status, 0)
        self.assertEqual(names.call_count, 6)
        self.assertIn("Логин: 3–40", output)
        data = json.loads(run.call_args.kwargs["input"])
        self.assertEqual(data["role"], "user")
        self.assertEqual(data["username"], "test_profile")

    def test_non_tty_refuses_before_input(self):
        status, output, run, names, secrets = self.invoke(tty=False)
        self.assertEqual(status, 1)
        self.assertIn("ssh -t", output)
        run.assert_not_called()
        names.assert_not_called()
        secrets.assert_not_called()

    def test_eof_and_interrupt_at_each_prompt(self):
        for exception in [EOFError, KeyboardInterrupt]:
            for prompt in ["username", "password", "confirmation"]:
                with self.subTest(exception=exception.__name__, prompt=prompt):
                    names = [exception()] if prompt == "username" else ["test_profile"]
                    secrets = ([exception()] if prompt == "password" else
                               [VALID, exception()] if prompt == "confirmation" else [])
                    status, output, run, _, _ = self.invoke(names=names, secrets=secrets)
                    self.assertEqual(status, 130)
                    self.assertIn("Ввод отменён", output)
                    run.assert_not_called()

    def test_child_failure_output_is_not_forwarded(self):
        child = subprocess.CompletedProcess(CLI.HELPER_COMMAND, 1, CHILD_OUTPUT, CHILD_OUTPUT)
        status, output, run, _, _ = self.invoke(
            names=["test_profile"], secrets=[VALID, VALID], child=child,
        )
        self.assertEqual(status, 1)
        self.assertIn("healthcheck.sh", output)
        run.assert_called_once()

    def test_child_launch_error_is_controlled(self):
        status, output, _, _, _ = self.invoke(
            names=["test_profile"], secrets=[VALID, VALID],
            child_error=FileNotFoundError(CHILD_OUTPUT),
        )
        self.assertEqual(status, 1)
        self.assertIn("Проверьте Docker", output)

    def test_server_validation_retries_without_forwarding_child_output(self):
        children = [subprocess.CompletedProcess(CLI.HELPER_COMMAND, 2, "", CHILD_OUTPUT),
                    subprocess.CompletedProcess(CLI.HELPER_COMMAND, 0, "", "")]
        status, output, run, _, _ = self.invoke(
            names=["test_profile", "test_profile"], secrets=[VALID] * 4,
            child_error=children,
        )
        self.assertEqual(status, 0)
        self.assertIn("Сервер отклонил", output)
        self.assertEqual(run.call_count, 2)


class ServerValidationTests(unittest.TestCase):
    def server(self, payload, expected_hint):
        # Invalid requests must finish before any database secret is loaded.
        env = dict(os.environ, POSTGRES_PASSWORD_FILE="/does-not-exist/admin-cli-test-secret")
        result = subprocess.run(
            ["node", "--import", "tsx", "scripts/admin-user.ts"], cwd=ROOT,
            input=payload, text=True, capture_output=True, env=env, timeout=20,
        )
        output = result.stdout + result.stderr
        self.assertEqual(result.returncode, 2, "Invalid input must return a controlled validation status")
        self.assertEqual(result.stdout, "")
        self.assertIn(expected_hint, result.stderr)
        for forbidden in ["Traceback", "ZodError", "ENOENT", VALID, "admin-cli-test-secret"]:
            self.assertTrue(forbidden not in output, "Validation must not reveal input or internal errors")
        return result

    def test_malformed_json(self):
        for label, payload in [("empty", ""), ("truncated", "{"), ("null", "null")]:
            with self.subTest(case=label):
                self.server(payload, "Некорректн")

    def test_bad_username(self):
        self.server(json.dumps({"username": "x", "password": VALID, "role": "admin"}), "Логин:")

    def test_short_password_field_hint(self):
        self.server(json.dumps({"username": "test_profile", "password": "Short1!", "role": "admin"}), "Пароль:")

    def test_oversized_input(self):
        self.server(" " * 8193, "Слишком большой")

    def test_python_server_policy_parity_with_invalid_role_guard(self):
        fixtures = [
            ("below-minimum", "A" * 10 + "1", False),
            ("minimum", "A" * 11 + "1", True),
            ("maximum", "A" * 255 + "1", True),
            ("above-maximum", "A" * 256 + "1", False),
            ("letters-only", "OnlyLettersHere", False),
            ("digits-only", "123456789012", False),
            ("cyrillic", "Б" * 11 + "1", True),
            ("utf16-minimum", "A" * 10 + "😀", True),
            ("utf16-maximum", "A" * 254 + "😀", True),
            ("utf16-too-long", "A" * 255 + "😀", False),
        ]
        for label, secret, valid in fixtures:
            with self.subTest(case=label):
                self.assertEqual(CLI.password_error(secret) is None, valid)
                # The invalid role always prevents a write; issue order reveals password acceptance.
                self.server(
                    json.dumps({"username": "test_profile", "password": secret, "role": "invalid-role"}),
                    "Некорректные параметры" if valid else "Пароль:",
                )


if __name__ == "__main__":
    unittest.main()
