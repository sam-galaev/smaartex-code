# Smaartex Code

Личная браузерная среда одного владельца ChatGPT: независимые внутренние профили, проекты, GitHub identities и официальные процессы Codex app-server. Не предназначена для передачи одной подписки другим людям.

## Доступ с MacBook

На VPS слушают только loopback-порты. DNS и публичный HTTPS пока не настраиваются.

```sh
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:8080:127.0.0.1:8080 \
  -L 127.0.0.1:8081:127.0.0.1:8081 \
  -L 127.0.0.1:1455:127.0.0.1:1455 root@178.162.252.7
```

Оставьте терминал открытым. Интерфейс: **http://127.0.0.1:8080**. Для изолированных адресов preview `<workspace-id>.localhost:8081` используйте Chrome или Firefox. Эти имена обрабатываются браузером как loopback, публичная DNS-запись не нужна.

Администратор `admin` уже настроен; используйте свой установленный пароль. Для первоначальной установки или намеренного сброса пароля выполните в другом терминале:

```sh
ssh -t root@178.162.252.7 /opt/smaartex-code/scripts/create-admin.sh
```

Логин по умолчанию `admin`, пароль вводится скрыто, не передаётся аргументом и не выводится в отчёт. Требуется 12–256 символов, буквы и хотя бы одна цифра или знак. При ошибке или несовпадении подтверждения скрипт повторит ввод, не завершая сеанс. Повторный запуск сбрасывает пароль и отзывает старые сессии.

## ChatGPT

Администрирование → ChatGPT → официальный Sign in with ChatGPT. Подтвердите вход в браузере. Callback `http://127.0.0.1:1455/auth/callback` проходит через третий SSH forward.

Нативный Codex Device Code технически выдаётся, но его OAuth grant отличается от документированного ChatGPT-plan SIWC. Его credentials не используются для inference в этой платформе. Поддерживаемый основной путь — SIWC dynamic public client + PKCE, `resource.invoke` / `chatgpt.tokens.use.direct` и `api.openai.com/v1`. Никаких API keys или внутренних `chatgpt.com/backend-api`.

Владелец подтвердил SIWC: реальные задачи GPT-5.5, локальные команды/commits, ротация OAuth и продолжение обеих Codex-сессий после фактической перезагрузки VPS проверены. Два отдельных GitHub-аккаунта прошли реальные commit/push/draft PR через Codex и сохранение авторизации после stop/start. Все 28 пунктов приёмки выполнены; доказательства и ссылки находятся в `DEPLOYMENT_REPORT.md`. Синтетические тесты транспорта не считаются реальным входом.

После приёмки тестовые проекты, репозитории GitHub и профили `acceptance-*` удалены по просьбе владельца. Сохранены администраторы `admin`, `sam-galaev` и профили `github-one`, `github-two` с их GitHub-подключениями. Новые проекты можно создавать в этих профилях; повторный GitHub login не нужен.

Для строгого чистого режима по умолчанию используется GPT-5.5. GPT-6.1-Sol стандартного профиля Codex 0.161.0 исключён из выбора, поскольку добавляет инструменты вне проверенного локального набора.

## Проект

1. Создайте внутренний профиль в админке или работайте как администратор.
2. Создайте workspace и запустите его. Одновременно доступны две среды; при превышении лимита остановите другую.
3. Редактируйте файлы в Monaco, команды выполняйте в терминале. `Ctrl+S` / `Cmd+S` сохраняет файл.
4. Для GitHub: `gh auth login --hostname github.com --git-protocol https --web`, затем `gh auth setup-git`. Автор коммитов задаётся отдельно в панели Git.
5. Для preview запустите сервер на `0.0.0.0:3000` и нажмите кнопку предпросмотра. Он открывается в отдельной вкладке на собственном origin проекта. Если сервер запущен самим Codex в agent-container, выберите этот контейнер в настройках preview.
6. Файлы `AGENTS.md`, `SPEC.md`, `roadmap.md` требуют явного review перед Codex. Проектные `.codex`, `.agents`, MCP/hooks configs блокируют запуск: исходники не удаляются автоматически. Запрещённые возможности нельзя разрешить через UI.

## Управление

```sh
sudo systemctl start smaartex
sudo systemctl stop smaartex
sudo systemctl restart smaartex
/opt/smaartex-code/scripts/healthcheck.sh
/opt/smaartex-code/scripts/create-user.sh
/opt/smaartex-code/scripts/backup.sh
/opt/smaartex-code/scripts/update.sh
```

Код `/opt/smaartex-code`, данные `/srv/smaartex-code`. Подробности: [OPERATIONS.md](OPERATIONS.md), [SECURITY.md](SECURITY.md), [RECOVERY.md](RECOVERY.md), [DEPLOYMENT_REPORT.md](DEPLOYMENT_REPORT.md).

## Изменился SSH host key

Текущий ED25519 fingerprint VPS, проверенный непосредственно на сервере: `SHA256:YM651uFVShQ557wwHZISd6/n3YqGLTr3CPBCgOMwof4`. Ключ создан 2026-10-07 18:40 UTC до развёртывания. Если Mac хранит ключ предыдущей установки, удалите только старую запись `ssh-keygen -R 178.162.252.7`, повторите подключение и подтвердите новый ключ только при совпадении этого отпечатка. Не отключайте `StrictHostKeyChecking`.
