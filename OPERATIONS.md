# Эксплуатация Smaartex Code

## Сервисы

`/opt/smaartex-code/scripts/compose.sh ps` показывает PostgreSQL, control-plane, web, workspace-manager, auth-broker, preview-gateway, Caddy и Squid egress proxy. Только manager имеет Docker socket. Динамические workspace-контейнеры видны через `docker ps --filter label=smaartex.workspace`.

`systemctl stop smaartex` сначала останавливает все workspace, затем сервисы. `systemctl start smaartex` запускает платформу; остановленные workspace возобновляются по запросу пользователя. Данные не удаляются. Systemd unit и Docker restart policies обеспечивают восстановление сервисов при загрузке хоста. Фактический результат теста reboot указан отдельно в отчёте.

## Пути и права

- `apps/`, `services/`, `packages/`, `docker/`, `infra/`: исходный код и конфигурация.
- `/srv/smaartex-code/postgres`: PostgreSQL 18 data directory.
- `/srv/smaartex-code/workspaces/<id>/project`: проект и установленные в него зависимости.
- `shell-home`, `agent-home`, `codex-home`: отдельные постоянные HOME и Codex state.
- `/srv/smaartex-code/users/<id>/git`: Git config, `gh/`, `ssh/` конкретного внутреннего профиля.
- `/srv/smaartex-code/manager/registry.json`: сопоставление UUID, владельцев, сетевых слотов и Codex threads.
- `/srv/smaartex-code/secrets/openai/oauth-record`: шифрованная центральная OAuth запись. Не копировать в workspace.
- `/srv/smaartex-code/secrets/app`: внутренние сервисные ключи и ключ резервного копирования, права `0600`.
- `/srv/smaartex-code/backups`: зашифрованные резервные копии, доступ root.

Параметры доступа и лимитов: `infra/.env`. Все секреты хранятся отдельно, не в env проекта и не в Git.

## Пользователи и рабочие среды

Администратор создаёт/блокирует профили и сбрасывает пароли. Заблокированный профиль теряет активные сессии и доступ к preview. Администратор также не получает через обычный API доступ к проектам чужих внутренних профилей: для них нужно войти как владелец.

Workspace delete — quarantine: контейнеры останавливаются, запись скрывается из активных, файлы и user-level Git identity сохраняются. Восстановление доступно через список архивных проектов. Автопауза после 30 минут пропускает активный Codex turn, открытый терминал, build/dev-server и другие процессы. Её можно отключить для конкретного workspace. Ручная остановка сохраняет запрет автоматического пробуждения: открытые preview/терминальные вкладки не запускают среду снова. После неё нажмите Start. После обычной автопаузы доступ к файлу может возобновить среду.

Ограничения текущего VPS: максимум две активные среды, на каждый Shell/Agent по 1 CPU, 768 MiB RAM, 256 PID. В сумме на пару — до 1,5 GiB RAM. Для тяжёлого Next build может потребоваться увеличить память и уменьшить число одновременно активных сред. При нехватке RAM процесс может завершиться с OOM; файлы остаются. Manager предупреждает при свободном диске менее 5 GiB и запрещает новые старты/создание при менее 2 GiB. Это предупреждение и резерв места, а не файловая квота каждого проекта.

## Сеть и Git

Прямой выход workspace в интернет закрыт. HTTP/HTTPS через Squid разрешены для npm, Node, PyPI, Python, GitHub, Debian/Ubuntu и указанных в `infra/squid.conf` источников зависимостей. Для новой зависимости добавляйте точный необходимый домен после проверки. Private/link-local/metadata IP адреса блокируются даже при разрешённом DNS имени. Raw SSH в GitHub не разрешён текущим egress: используйте Git HTTPS и `gh auth setup-git`.

Preview слушает только порт 3000 внутри выбранного Shell/Agent. Каждому workspace соответствует отдельный `<id>.localhost:8081`, cookie host-only и HttpOnly; доступ проверяется на каждом HTTP запросе и WS upgrade. Cookie приложения не передаётся проекту. Проектный Set-Cookie подавляется; полноценная разработка собственной cookie-auth потребует отдельной согласованной политики cookie namespace. HTTP+WebSocket/HMR поддерживаются. В SSH-режиме preview открывается отдельной вкладкой; личный браузер не доступен агенту.

## Codex / ChatGPT

Версия Codex закреплена `0.161.0`. Отдельный процесс и `CODEX_HOME` для каждого workspace; история содержится только в Codex store. Control-plane хранит UUID-связи и метаданные, не дублирует transcript.

При каждом старте/turn проверяются реальная версия, effective config, enforced requirements и MCP registry. Broker проверяет разрешённые локальные tools и структуру каждого исходящего Responses запроса, затем подставляет единственный текущий OAuth access token. Неподдерживаемый инструмент блокирует запрос. Личная память, Apps, плагины, MCP, hooks, web/browser/computer tools отключены.

Disconnect удаляет центральную запись и использует официальный revoke при доступности; файлы, Git и локальная история сохраняются. Терминальный `invalid_grant` требует повторного входа. Plan/rate-limit ошибки отображаются без удаления данных. Все профили расходуют одну квоту владельца.

## Журналы и мониторинг

```sh
/opt/smaartex-code/scripts/compose.sh logs --tail 100 control-plane auth-broker workspace-manager
journalctl -u smaartex -u smaartex-firewall --since today
/opt/smaartex-code/scripts/healthcheck.sh
```

Audit UI содержит только тип операции, UUID, имя технического профиля и время. Не включайте HTTP body/header debug logging: в них могут быть пароли, cookies и проектный код. Docker logs ограничены по размеру и ротируются. Имеющиеся системные SSH настройки не ослабляются; root/password SSH сохранён для предотвращения потери текущего доступа. После отдельной проверки ключевого входа владелец может отключить password auth.

## Обновление

Проверьте изменения исходников и version pins перед `scripts/update.sh`. Скрипт создаёт encrypted backup, запускает compatibility/privacy tests, TypeScript check и UI build, собирает образы, пересоздаёт runtime containers с сохранением данных и проверяет health. Не заменяет автоматически версии Codex, модели или OAuth.

После изменения requirements/runtime image обязательно повторите `tests/privacy-codex.test.mjs`, live runtime tests и реальный turn с подключённым ChatGPT. Синтетический OAuth тест полезен для гонок, но не подтверждает entitlement.

## Будущий домен и HTTPS

Сейчас порты 80/443 закрыты и никакая DNS запись не используется. Архитектура уже разделяет UI origin и уникальные preview origins. Когда появится домен:

1. Настроить `code.smaartex.com` на VPS и отдельный wildcard namespace для preview.
2. В отдельном изменении Caddy включить автоматический TLS, persistent certificate data и публикацию 80/443; открыть эти порты firewall только после проверки.
3. Изменить `APP_PUBLIC_URL=https://code.smaartex.com`, `PREVIEW_PUBLIC_URL=https://preview.smaartex.com`; UI создаёт `https://<id>.preview.smaartex.com`.
4. Адаптировать host/CSP matchers Caddy, настроить wildcard сертификат через DNS challenge либо отдельную выдачу сертификатов.
5. Cookies приложения автоматически станут Secure с префиксом `__Host-`; не задавать Domain `.smaartex.com`.
6. SIWC loopback callback по официальному протоколу можно оставить через SSH. Не заменять redirect_uri произвольным публичным callback без проверки протокола.

Эти действия меняют конфигурацию периметра, а не файловую, сессионную или OAuth архитектуру.

## Проверка после подключения владельца

Приёмка завершена, служебные профили `acceptance-*` впоследствии удалены по просьбе владельца. Ни загрузка сервера, ни ежедневный backup, ни `scripts/update.sh` не создают их заново. Описанные ниже live-сценарии — инструменты повторной приёмки: перед их намеренным запуском требуется заново подготовить подходящие тестовые профили и проекты. Исторические evidence не означают, что использованные тестовые среды продолжают существовать.

После успешного SIWC входа запустите `/opt/smaartex-code/scripts/run-oauth-acceptance.sh`. Он проверяет настоящие turns двух тестовых identities, создание/запуск локального кода и commits, возобновление сессий и refresh, когда сервер разрешает его по `earliest_refresh_at`. Exit code 2 означает BLOCKED (нет авторизации, не наступило время refresh или заняты workspace-слоты). Скрипт не останавливает чужие проекты; созданные им запуски тестовых сред возвращаются в прежнее состояние. Его результат — `tests/chatgpt-live-evidence.json`; секреты не выводятся. Remote GitHub push/PR проверяются отдельно после подключения нужных аккаунтов и указания разрешённых репозиториев.

GitHub-авторизация общая для проектов одного внутреннего профиля. Для двух независимых аккаунтов используются два профиля; Shell и Agent получают Git-конфигурацию только своего владельца. В терминале проекта выполните `gh auth login --hostname github.com --git-protocol https --web`, затем `gh auth setup-git`. `gh api user --jq .login` показывает подключённый аккаунт. Имя и email автора коммитов задаются отдельно в панели «Git и GitHub».

Разрешённая владельцем приёмка для `github-one` / `sam-galaev` и `github-two` / `irina-galaeva` реализована в `tests/github-live.mjs`. Запускать её только при явном разрешении удалённых изменений: `node tests/github-live.mjs --allow-remote-writes`; для продолжения уже начатой проверки добавить `--resume`. Сценарий создаёт приватные тестовые репозитории и draft PR через настоящий Codex, проверяет отдельные аккаунты и запрет доступа к чужому приватному репозиторию, затем перезапускает выбранные workspace и проверяет сохранение GitHub, зависимостей и Codex-сессий. Не входит в автоматическое обновление или обычные unit tests. По отдельной просьбе владельца созданные в завершённой приёмке проекты, репозитории, PR и локальная история затем удалены; старый resume-state также удалён, поэтому `--resume` для прежней приёмки больше не применяется.

Для этих проверок root создаёт отдельные тестовые веб-сессии сроком до 60 минут и удаляет их при завершении. Пароли владельцев и их существующие сессии не меняются; это не повторная проверка password login. В `tests/github-live-evidence.json` сохраняются только результаты, идентификаторы и ссылки, без cookies, токенов или сырых ответов модели.
