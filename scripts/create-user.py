#!/usr/bin/env python3
"""Interactive profile setup; credentials go only to the helper's stdin."""
import getpass
import json
import re
import subprocess
import sys


HELPER_COMMAND = [
    "docker", "compose", "--project-directory", "/opt/smaartex-code/infra",
    "-f", "/opt/smaartex-code/infra/compose.yaml", "exec", "-T",
    "control-plane", "node", "--import", "tsx", "scripts/admin-user.ts",
]
USERNAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9_.-]{2,39}\Z")
LETTERS = re.compile(r"[a-zA-Zа-яА-Я]")
NON_LETTERS = re.compile(r"[^a-zA-Zа-яА-Я]")


def password_error(value):
    # Match the existing JavaScript/Zod policy, including UTF-16 length.
    length = len(value.encode("utf-16-le", "surrogatepass")) // 2
    if length < 12:
        return "Пароль слишком короткий: требуется минимум 12 символов."
    if length > 256:
        return "Пароль слишком длинный: допустимо не более 256 символов."
    if not LETTERS.search(value) or not NON_LETTERS.search(value):
        return "Пароль должен содержать буквы и хотя бы одну цифру или знак."
    return None


def prompt_credentials(role):
    while True:
        name = input("Логин [admin]: " if role == "admin" else "Логин: ").strip()
        if not name and role == "admin":
            name = "admin"
        if USERNAME.fullmatch(name):
            break
        print("Логин: 3–40 символов, латинские буквы, цифры, _, . или -. "
              "Первый символ — буква или цифра.")

    print("Пароль: 12–256 символов, буквы и хотя бы одна цифра или знак. "
          "При вводе символы не отображаются.")
    while True:
        secret = getpass.getpass("Новый пароль: ")
        error = password_error(secret)
        if error:
            print(error + " Повторите ввод.")
            continue
        confirmation = getpass.getpass("Повторите пароль: ")
        if secret != confirmation:
            print("Пароли не совпадают. Введите пароль заново.")
            continue
        return {"username": name, "password": secret, "role": role}


def main():
    if not sys.stdin.isatty():
        print("Нужен интерактивный терминал. Подключитесь командой ssh -t "
              "и повторите запуск скрипта.", file=sys.stderr)
        return 1
    role = "admin" if "--admin" in sys.argv else "user"
    try:
        while True:
            credentials = prompt_credentials(role)
            try:
                result = subprocess.run(
                    HELPER_COMMAND, input=json.dumps(credentials), text=True,
                    capture_output=True, check=False,
                )
            except OSError:
                print("Не удалось запустить сервис создания профиля. "
                      "Проверьте Docker и выполните scripts/healthcheck.sh.", file=sys.stderr)
                return 1
            if result.returncode == 0:
                print("Профиль сохранён. Предыдущие сеансы этого профиля отозваны.")
                print("Войдите с указанным логином и новым паролем: http://127.0.0.1:8080")
                return 0
            if result.returncode == 2:
                print("Сервер отклонил введённые данные. Повторите ввод; "
                      "требования к паролю указаны выше.")
                continue
            # Child output may contain sensitive data or stack traces; do not forward it.
            print("Не удалось сохранить профиль. Проверьте состояние платформы "
                  "командой /opt/smaartex-code/scripts/healthcheck.sh и повторите попытку.",
                  file=sys.stderr)
            return 1
    except (EOFError, KeyboardInterrupt):
        print("\nВвод отменён.", file=sys.stderr)
        return 130


if __name__ == "__main__":
    sys.exit(main())
