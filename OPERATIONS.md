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
- `/srv/smaartex-code/manager/registry.json`: сопоставление UUID, владельцев, сетевых слотов, Codex threads, сохранённых планов, измерений контекста и режима доступа агента.
- `/srv/smaartex-code/manager/preview/<id>.json`: команда запуска и выбранный Shell/Agent.
- `<shell-home|agent-home>/.local/state/smaartex-preview`: состояние управляемого процесса и ограниченный журнал; сам процесс после остановки не возобновляется автоматически.
- `/srv/smaartex-code/secrets/openai/oauth-record`: шифрованная центральная OAuth запись. Не копировать в workspace.
- `/srv/smaartex-code/secrets/app`: внутренние сервисные ключи и ключ резервного копирования, права `0600`.
- `/srv/smaartex-code/backups`: зашифрованные резервные копии, доступ root.

С 2026-10-27 ежедневный systemd backup запускается с `--daily`: сохраняются семь последних успешных ежедневных копий, помеченных `<timestamp>.daily`. Копии перед обновлениями и ручные запуски без `--daily` не ротируются. Перед удалением старых ежедневных копий проверяются SHA-256 всех семи сохраняемых архивов; при несовпадении очистка отменяется. Проверка контрольной суммы подтверждает целостность файла, но не заменяет проверку восстановления.

Перед остановкой сервисов `scripts/backup-maintenance.py preflight` требует свободное место под несжатый размер исходных данных с запасом 10% и дополнительные 5 GiB. При нехватке места backup завершается ошибкой, сервисы продолжают работать; это видно в `journalctl -u smaartex-backup`. Текущий незавершённый архив пишется с расширением `.partial` и удаляется при обычном выходе с ошибкой. Ротация выполняется после успешного создания новой копии и возобновления сервисов.

Параметры доступа и лимитов: `infra/.env`. Все секреты хранятся отдельно, не в env проекта и не в Git.

## Пользователи и рабочие среды

Администратор создаёт/блокирует профили и сбрасывает пароли. Заблокированный профиль теряет активные сессии и доступ к preview. Администратор также не получает через обычный API доступ к проектам чужих внутренних профилей: для них нужно войти как владелец.

Workspace delete — quarantine: контейнеры останавливаются, запись скрывается из активных, файлы и user-level Git identity сохраняются. Восстановление доступно через список архивных проектов. Автопауза после 30 минут пропускает активный Codex turn, открытый терминал, build/dev-server и другие процессы. Её можно отключить для конкретного workspace. Ручная остановка сохраняет запрет автоматического пробуждения: открытые preview/терминальные вкладки не запускают среду снова. После неё нажмите Start. После обычной автопаузы доступ к файлу может возобновить среду.

Ограничения текущего VPS: максимум восемь активных сред на весь сайт (`MAX_RUNNING_WORKSPACES=8` в `infra/.env`), на каждый Shell/Agent по 1 CPU, 768 MiB RAM, 256 PID. Лимит общий для всех пользователей: даже первый проект нового пользователя занимает один слот. В сумме на пару — до 1,5 GiB RAM; восемь пар могут потребовать до 12 GiB, поэтому на VPS с 5,8 GiB RAM восемь одновременных тяжёлых сборок не гарантируются. Лимит разрешает запустить до восьми сред при обычной нагрузке; следите за доступной RAM, а для тяжёлых Next build может потребоваться меньше одновременно активных сред. При нехватке RAM процесс может завершиться с OOM; файлы остаются. Manager предупреждает при свободном диске менее 5 GiB и запрещает новые старты/создание при менее 2 GiB. Это предупреждение и резерв места, а не файловая квота каждого проекта.

После изменения `MAX_RUNNING_WORKSPACES` выполните `scripts/compose.sh up -d --no-deps --no-build workspace-manager control-plane`, предварительно проверив отсутствие активных Codex turns через manager `/health`. Это применяет лимит и обновляет его отображение в админке; соединения с терминалом/Codex переподключаются. Копия прежнего `infra/.env` перед повышением лимита сохранена в `/srv/smaartex-code/backups/workspace-limit-20261011T151919Z/infra.env` (права `0600`). Для отката восстановите её в `infra/.env` и повторите команду.

## Сеть и Git

Прямой выход workspace в интернет закрыт. Squid пропускает публичный HTTPS CONNECT на TCP 443; обычный HTTP на TCP 80 остаётся ограничен текущим списком зависимостей и Git. Private, special-use, metadata, VPS и workspace destinations блокируются ещё и host firewall по фактическому адресу. Squid использует два DNS resolver из `EGRESS_DNS_PRIMARY`/`EGRESS_DNS_SECONDARY`; IPv6 на proxy bridge закрыт. Клиенты: `curl`, Python `urllib`, npm; для встроенного Node `fetch` действует `NODE_USE_ENV_PROXY=1`. Особенности DNS-rebinding и тесты после выпуска описаны в [docs/egress-network.md](docs/egress-network.md). Raw SSH в GitHub не разрешён текущим egress: используйте Git HTTPS и `gh auth setup-git`.

Preview слушает только порт 3000 внутри выбранного Shell/Agent. Каждому workspace соответствует отдельный `https://<id>.preview.smaartex.com`, cookie host-only и HttpOnly; доступ проверяется на каждом HTTP запросе и WS upgrade. Cookie приложения не передаётся проекту. Проектный Set-Cookie подавляется; полноценная разработка собственной cookie-auth потребует отдельной согласованной политики cookie namespace. HTTPS+WebSocket/HMR поддерживаются. Preview доступен внутри интерфейса и в отдельной вкладке без SSH-туннеля; личный браузер не доступен агенту.

Инструкция для пользователя по запуску сайта и разбору журнала: [docs/preview.md](docs/preview.md). Подсказка команды строится по `scripts.dev`/`scripts.start` в `package.json`; платформа не проверяет, запускает ли такой script веб-сервер. Если `dev` запускает тесты, нужно исправить команду проекта или явно указать серверную команду в панели превью. `SyntaxError` в журнале относится к указанному файлу проекта; смена DNS/TLS его не исправляет.

## Codex / ChatGPT

Начальная проверенная версия Codex — `0.161.0`; далее стабильные версии выбирает еженедельный updater. Точная версия и immutable image ID хранятся отдельно для каждой среды. Отдельный процесс и `CODEX_HOME` для каждого workspace; история содержится только в Codex store. Control-plane хранит UUID-связи и метаданные, не дублирует transcript.

При каждом старте/turn проверяются реальная версия, effective config, enforced requirements и MCP registry. Broker проверяет разрешённые локальные tools и структуру каждого исходящего Responses запроса, затем подставляет единственный текущий OAuth access token. Неподдерживаемый инструмент блокирует запрос. Личная память, Apps, плагины, MCP, hooks и browser/computer tools отключены. Code Mode, локальные субагенты и веб-поиск разрешены; набор проверяется runtime-аудитом и broker.

Disconnect удаляет центральную запись и использует официальный revoke при доступности; файлы, Git и локальная история сохраняются. Терминальный `invalid_grant` требует повторного входа. Plan/rate-limit ошибки отображаются без удаления данных. Все профили расходуют одну квоту владельца.

## Измерения контекста сессий

Обновление от 9 октября 2026 развёрнуто в сервисах `workspace-manager` и `web`. Размер окна и использованные токены поступают из `thread/tokenUsage/updated`; bridge передаёт нормализованное `runtime/contextUsageUpdated` и включает `contextUsage` в `thread/read` и `runtime/connected`. Измерения хранятся в необязательном `threadContextUsage` существующего `manager/registry.json`, по native thread ID. Миграция БД и смена Codex не требуются. Старые сессии получают показатель после следующего события Codex.

Процент равен `last.totalTokens / modelContextWindow × 100`; накопительный `total` не используется. Сервер сохраняет номер ревизии, а браузер отклоняет устаревшие snapshots/replay. При архивировании или замене пустого native thread измерение удаляется. События субагентов не меняют показатель основной сессии. При разрыве соединения UI показывает последнее измерение; будущий запрос и черновик не оцениваются.

Резервная копия выпуска: `/srv/smaartex-code/backups/20261009T125602Z.tar.gpg`, контрольная сумма проверена. Прежние образы: `smaartex-platform:pre-context-window-20261009T125602Z` и `smaartex-web:pre-context-window-20261009T125602Z`. Состав выпуска, image IDs и путь изолированного build context сохранены в `/srv/smaartex-code/backups/context-window-20261009T125602Z/release.json`.

Порядок проверки и отката двух сервисов: [docs/context-usage.md](docs/context-usage.md). При следующем точечном обновлении сохраните текущие image IDs/rollback tags, убедитесь в отсутствии активных задач и выполните backup до пересоздания сервисов.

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

## Домен и HTTPS

С 2026-10-09 интерфейс доступен на **https://code.smaartex.com**, preview — на `https://<workspace-id>.preview.smaartex.com`. DNS-only A-записи Cloudflare указывают на `178.162.252.7`; Caddy принимает TCP 80/443 и перенаправляет HTTP на HTTPS.

Публичный overlay включается строкой `PUBLIC_HTTPS=1` в `infra/.env`. Caddy получает ограниченный DNS API Token из Docker secret и автоматически выпускает/продлевает сертификаты Let’s Encrypt через DNS-01. Постоянные каталоги `/srv/smaartex-code/caddy` включены в encrypted backup. Внутренние порты остаются закрыты; `127.0.0.1:8080/healthz` сохраняется для мониторинга.

Cookies приложения host-only, Secure, HttpOnly, с префиксом `__Host-`. После смены адреса требуется повторный вход. SIWC callback `127.0.0.1:1455` остаётся через SSH. Детали, временные pins образов и откат: [docs/public-https.md](docs/public-https.md).

## Проверка после подключения владельца

Приёмка завершена, служебные профили `acceptance-*` впоследствии удалены по просьбе владельца. Ни загрузка сервера, ни ежедневный backup, ни `scripts/update.sh` не создают их заново. Описанные ниже live-сценарии — инструменты повторной приёмки: перед их намеренным запуском требуется заново подготовить подходящие тестовые профили и проекты. Исторические evidence не означают, что использованные тестовые среды продолжают существовать.

После успешного SIWC входа запустите `/opt/smaartex-code/scripts/run-oauth-acceptance.sh`. Он проверяет настоящие turns двух тестовых identities, создание/запуск локального кода и commits, возобновление сессий и refresh, когда сервер разрешает его по `earliest_refresh_at`. Exit code 2 означает BLOCKED (нет авторизации, не наступило время refresh или заняты workspace-слоты). Скрипт не останавливает чужие проекты; созданные им запуски тестовых сред возвращаются в прежнее состояние. Его результат — `tests/chatgpt-live-evidence.json`; секреты не выводятся. Remote GitHub push/PR проверяются отдельно после подключения нужных аккаунтов и указания разрешённых репозиториев.

GitHub-авторизация общая для проектов одного внутреннего профиля. Для двух независимых аккаунтов используются два профиля; Shell и Agent получают Git-конфигурацию только своего владельца. В терминале проекта выполните `gh auth login --hostname github.com --git-protocol https --web`, затем `gh auth setup-git`. `gh api user --jq .login` показывает подключённый аккаунт. Имя и email автора коммитов задаются отдельно в панели «Git и GitHub».

Разрешённая владельцем приёмка для `github-one` / `sam-galaev` и `github-two` / `irina-galaeva` реализована в `tests/github-live.mjs`. Запускать её только при явном разрешении удалённых изменений: `node tests/github-live.mjs --allow-remote-writes`; для продолжения уже начатой проверки добавить `--resume`. Сценарий создаёт приватные тестовые репозитории и draft PR через настоящий Codex, проверяет отдельные аккаунты и запрет доступа к чужому приватному репозиторию, затем перезапускает выбранные workspace и проверяет сохранение GitHub, зависимостей и Codex-сессий. Не входит в автоматическое обновление или обычные unit tests. По отдельной просьбе владельца созданные в завершённой приёмке проекты, репозитории, PR и локальная история затем удалены; старый resume-state также удалён, поэтому `--resume` для прежней приёмки больше не применяется.

Для этих проверок root создаёт отдельные тестовые веб-сессии сроком до 60 минут и удаляет их при завершении. Пароли владельцев и их существующие сессии не меняются; это не повторная проверка password login. В `tests/github-live-evidence.json` сохраняются только результаты, идентификаторы и ссылки, без cookies, токенов или сырых ответов модели.

## Автоматический каталог и еженедельные обновления Codex

Сервер читает полный `model/list` и требует `gpt-6-astra` и `gpt-6-luna`, каждая с поддержкой `medium`. Astra закреплена за root; исполнительные и summary children получают Luna medium с `fork_turns=none`. При отсутствии любой модели или medium запрос останавливается без замены. Каталог не доказывает entitlement: отказ аккаунта показывается как ошибка запроса. UI постоянно показывает `GPT-6 Astra · medium`, без селекторов модели и reasoning.

Разрешены локальные инструменты, Code Mode, субагенты внутри собственной среды и документированный Responses web search через существующий SIWC broker. Запрещены личные Apps/Plugins/MCP, память ChatGPT, hooks и browser/computer use. Broker проверяет имена пространств инструментов и историю вызовов. Внутренние V2 `agent_message` преобразуются в обычные текстовые сообщения с сохранением автора, получателя и текста: SIWC отклоняет исходный внутренний формат. Для Code Mode моделей, не объявляющих hosted search самостоятельно, broker добавляет стандартный `web_search`; если аккаунт/модель его не поддерживает, ошибка возвращается явно.

Часовой пояс IANA хранится в профиле, первоначально определяется браузером и изменяется кнопкой в боковой панели. Неизвестный пояс не заменяется UTC. Автоматическое окно: понедельник 03:00–05:00 местного времени с учётом DST. Служба `smaartex-codex-update.timer` проверяет окна каждые 15 минут. При занятости среды попытка повторяется внутри окна, после его окончания — в следующий понедельник.

Проверка npm stable делится между пользователями (не чаще раза в час во время подходящих окон). Updater проверяет SHA-512 пакета, собирает образ точной версии, проверяет конфигурацию, все видимые модели и восстановление сессии в контейнере без credentials. Затем запускает lifecycle-тест. Применяется immutable image ID, а не изменяемый тег. Новые среды используют проверенный кандидат; существующие обновляются отдельно, shell-контейнер не пересоздаётся.

При смене агента новые запросы среды временно отклоняются с HTTP 503. Активный turn, субагенты, терминал, пользовательский процесс и выполняющийся запрос откладывают обновление. Состояние Codex сохраняется в `manager/rollback/<workspace>/<timestamp>`; журнал в `registry.json` позволяет восстановить старую версию после сбоя, включая перезапуск manager во время обновления. Остановленная среда остаётся остановленной. Snapshot-каталоги и прежние образы следует сохранять для отката; свободное место контролируется перед обновлением.

Статус кандидата и ошибки: `manager/codex-releases.json`, админка «Система» и `journalctl -u smaartex-codex-update.service`. При несовместимом релизе работающая версия сохраняется. Общий `scripts/update.sh` предназначен для отдельного обслуживания приложения и не вызывается планировщиком Codex.

Проверки:

```sh
npm test
npm run typecheck
CODEX_TEST_IMAGE=smaartex-workspace:0.161.0-browser-packages-v1 node --test tests/codex-runtime.test.mjs tests/privacy-codex.test.mjs
node --test tests/updater-runtime.test.mjs # изолированный rollout и восстановление
node tests/capabilities-live.mjs # временный профиль/среда, реальный ChatGPT-plan запрос
systemctl list-timers smaartex-codex-update.timer
```

Разовое первоначальное применение ко всем свободным средам: `node --import tsx scripts/codex-updater.mjs --bootstrap`. Флаг пропускает расписание, но никогда не проверку занятости или совместимости. Не запускать одновременно с обычным обслуживанием/backup.

Поддержка SIWC-субагентов использует обычные текстовые параметры `message`: broker публикует collaboration tools как обычные developer functions пространства `workspace_agents` без `encrypted:true`. История вызовов преобразуется в это пространство перед отправкой; streaming-ответ преобразуется обратно в нативные имена Codex. Это не меняет HTTPS/OAuth. Внутренние `agent_message` переводятся в текст без потери payload; старые сообщения с `encrypted_content` отклоняются с предложением новой сессии, а не превращаются в пустые задачи.

Проверка реального транспорта выявила SSE с заголовком `application/json`. Для успешных Responses-запросов с `stream:true` обработка событий, переименование инструментов и наблюдение лимитов теперь выполняются независимо от этого заголовка; регрессионный OAuth-fixture воспроизводит такой ответ. HTTP-ошибки продолжают передаваться отдельно.

Нативный runtime сохраняет plaintext-параметры адаптированных tools внутри оболочки `encrypted_content`; адаптер извлекает такой текст целиком. Настоящие старые opaque-значения с префиксом `gAAAA` не расшифровываются и отклоняются явно. Live-проверка проверяет именно собственный ответ дочернего агента, а не пересказ/вычисление родителя.

## Обновление рабочего интерфейса и preview

Текущий интерфейс: `https://code.smaartex.com`, корень preview: `https://preview.smaartex.com`; конечный адрес включает UUID workspace. Значения `APP_PUBLIC_URL` и `PREVIEW_PUBLIC_URL` в `infra/.env` согласованы с `infra/compose.public.yaml`. Старый loopback-интерфейс на 8080 перенаправляет на HTTPS; `/healthz` отвечает напрямую. Порт 8081 не публикуется. SSH forward 1455 нужен только для OAuth callback. При переходе с прежнего hostname нужен повторный вход.

Миграция `003_workflow.sql` историческая; текущая политика задаётся `004_fixed_roles_archive.sql`, `005_archive_transfers.sql` и `006_archive_transfer_diagnostics.sql`. Последняя добавляет только ограниченные внутренние stage/code ошибки transfer; публичная ошибка остаётся общей, тексты исключений и содержимое переписки не сохраняются. Старые Codex-сессии становятся read-only архивом, а native история, планы, черновики и метаданные сохраняются. Новые беседы работают только как Astra root и Luna child; `planning=true` удерживает project bind в `ro`, а следующий ход с `planning=false` переключает его в `rw`. Контекстные измерения сбрасываются при старте bridge и снова поступают из реальных runtime событий.

**Production rollout 2026-10-10 завершён.** Перед изменением были drained новые ходы, дождались завершения root/child turns, сохранили прежние image IDs и registry/config manifest, затем сделали зашифрованную pre-migration копию `20261010T101821Z.tar.gpg`; её checksum и восстановление БД в отдельную временную БД проверены. После развёртывания сделана отдельная post-release копия `20261010T112122Z.tar.gpg`, checksum `0f2dc48e1cb3dd9126d5c48e03f1f8939662f70944d6b842fbc797d4c6abedf6`, и повторно пройден `scripts/restore.sh --verify-only`. Release manifests и прежние image IDs находятся в root-only `/srv/smaartex-code/backups/`; проверенные результаты без пользовательских данных — в `tests/fixed-roles-production-evidence.json`.

Во время будущего выпуска прекратите новые ходы и archive-transfer jobs, дождитесь завершения root turns и всех Luna children, сохраните прежние image IDs/registry/config manifest, затем выполните `scripts/backup.sh` и проверьте восстановление через `scripts/restore.sh <backup> --verify-only`. Сохраните Codex HOME/истории, registry, конфигурацию и БД одним согласованным снимком. Обновляйте broker, workspace-manager, control-plane, web и agent image согласованно; после миграции проверьте health, Astra/Luna medium и live inference только в изолированном тестовом workspace. Не используйте рабочие проекты для model smoke.

### Archive-summary artifacts и operator retry

Summary artifacts создаются только под `agent-home/.cache/smaartex/archive-summary`, вне project bind. Менеджер проходит каждый из трёх каталогов через удерживаемые `O_NOFOLLOW` directory descriptors, проверяет тип, исправляет только владельца UID/GID 1000 и режим 0700, затем держит дескрипторы на протяжении создания, проверки доступа и удаления файла. Не выполняйте рекурсивный `chown`/`chmod` всего `agent-home` или `.cache`. Если доступ дочернего агента не подтверждён как UID 1000, transfer должен завершиться до inference.

В Codex 0.161 V2 child иначе наследует root developer instructions. Управляемый `subagent_developer_instructions` задаёт обычную роль проектного Luna и узкое исключение для внутреннего archive-context prep с private manifest: child читает только artifacts, не смотрит `/workspace`, возвращает один `<archive_summary>` и ждёт. Это ограничение задачи и read-only project mount; per-child broker read allowlist в native Codex не поддерживается.

Если владелец недоступен для штатной кнопки retry, оператор может один раз повторить только заранее известную failed transfer через локальный maintenance runner. Сначала зафиксируйте исходный request/workspace/source IDs в защищённом root-only файле и проверьте, что source остаётся archived, существует скрытое destination и нет другой active/completed заявки для source. Команда принимает только эти три UUID и обращается к loopback control-plane с manager service key:

```sh
docker exec -i smaartex-control node scripts/archive-transfer-operator-retry.mjs < /root-only/retry-target.json
```

`retry-target.json` содержит ровно `workspaceId`, `sourceThreadId` и `requestId`. Путь защищён raw socket `remoteAddress` loopback-проверкой и точным service key; `X-Forwarded-For` не учитывается. Backend повторно проверяет source/destination/job state, атомарно переводит только существующую строку `failed → queued` вместе с записью `actor=operator` audit, затем запускает тот же archive worker. Команда не создаёт чаты, не меняет пользователя/сессию/владельца, не обходит model/tool policy и не принимает произвольные owner API поля. Повторный вызов для `queued` восстанавливает работу после сбоя между claim и запуском; `preparing` не дублируется, `completed` возвращается без нового сообщения. После команды проверяйте только transfer status, stage/code, исходный archived flag, сохранение destination ID, summary-request status и operator audit event; не сохраняйте transcript или summary в журнале обслуживания.

Инцидент 2026-10-10: старые workspace cache ancestors были `root:root 0700`, поэтому UID 1000 не мог пройти к summary artifact. Обновлённый менеджер исправил только три указанные директории для существующих workspace. После подтверждения child-role contract same-request retry завершился: архивный source остался read-only, та же hidden destination стала видимой после tagged Luna summary и была переведена в `planning=false`. Проверка без текста переписки: [sanitized evidence](tests/archive-artifact-retry-production-evidence.json). Backup перед operator-поправкой: `/srv/smaartex-code/backups/20261010T132301Z.tar.gpg`; final post-release backup: `/srv/smaartex-code/backups/20261010T133130Z.tar.gpg`, SHA-256 `a9245c1aca85f733743918c8a21e20dd986cafba93674994851289b2183479b4`. Оба checksum-verified и прошли isolated restore verification.

Откат после миграций `004/005` требует восстановить согласованный **pre-migration** backup БД, manager registry/CODEX_HOME и прежние образы вместе: `004` архивирует старые беседы и удаляет устаревший `mode`, поэтому прежний бинарник нельзя подключать напрямую к новой схеме. Сначала остановите новые сессии и transfer jobs; восстановление вернёт данные на момент этого backup, новые диалоги после него будут потеряны. **Post-release** backup фиксирует уже мигрированное состояние и подходит для восстановления текущего релиза, но не для отката схемы к старому бинарнику. Временные summary artifacts удаляются при завершении/ошибке и очищаются по TTL в часовом sweep manager. Для отдельного отката HTTPS восстановите `PUBLIC_HTTPS`, Caddy/Compose, оба PUBLIC_URL и образы по [инструкции HTTPS](docs/public-https.md).

Образы до обновления рабочего цикла: `smaartex-platform:pre-workflow-20261008` и `smaartex-web:pre-workflow-20261008`. Предыдущие адреса/Caddy сохранены в `/srv/smaartex-code/backups/workflow-release/` с доступом только root.

## Проверка рабочего цикла

Локальные проверки без обращения к модели:

```sh
npm test
npm run test:workflow
npm run test:runtime
npm run test:rollout
npm run typecheck
npm run typecheck --workspace @smaartex/web
npm run build --workspace @smaartex/web
```

Runtime/preview/rollout тесты используют изолированные Docker fixtures. Браузерный контрактный тест `apps/web/tests/workbench.mjs` запускается против отдельно поднятого Next-сервера (по умолчанию `http://localhost:3100`, переопределение `WORKBENCH_TEST_URL`). API и WebSockets в нём подменены тестовыми ответами; он не является проверкой production inference. В текущем тестовом окружении Playwright установлен в `/tmp/smaartex-browser-compat`.

`node tests/workflow-live.mjs` — намеренная проверка действующей установки: создаёт временный профиль и проект, выполняет локальные Git-действия и проверяет настоящее preview/WS в Chromium. `WORKFLOW_LIVE_CODEX=1 node tests/workflow-live.mjs` дополнительно расходует квоту подключённого ChatGPT на три реальных хода. Эти команды не входят в обычное обновление. В `finally` проект помещается в карантин, профиль блокируется и его сессии отзываются; физическое удаление данных не выполняется самим тестом. Его IDs и временный пароль находятся только в root-only `/tmp/smaartex-workflow-live-state.json`, список fixtures — в `/tmp/smaartex-workflow-fixtures.json`. Полную очистку выполняйте только для записанных тестовых IDs, учитывая registry, БД, контейнеры, сети и каталоги. После последней приёмки все эти fixtures и временные credentials удалены.

### 2026-10-20: тайм-аут отправки сообщения у jumsheddin

Workspace `1043de14-52ff-489c-94a6-0229f1bb665f`: создание первой сессии ожидало общую очередь manager более 299 секунд при тайм-ауте control-plane 120 секунд. Каждый `ensureRunning` повторно искал производный runtime-образ через Docker `listImages`; подготовка образов занимала 1,2–1,4 секунды на запрос. Повторные запросы файлов и состояния накапливались в общей очереди.

`runtime-images.ts` теперь кэширует успешное разрешение пары неизменяемых ID образов отдельно для каждого Docker client. Перед повторным использованием проверяется наличие образа; удаление образа или изменение исходного тега приводит к новому разрешению. Тест покрывает повторное использование, удаление и смену исходного образа.

Оперативный кэш применён к работающему manager без прерывания задач. Очередь разгрузилась; сообщение принято в 19:56:03 UTC, ход завершился со статусом `completed`. После завершения активных ходов развёрнут постоянный образ `smaartex-manager:1.0.1-image-resolution-cache-v1`, указанный в `infra/compose.public.yaml`. Образ создан поверх точного ранее работающего образа с заменой только `runtime-images.ts`. Диагностические изменения памяти и локальный inspector удалены пересозданием manager.

После обновления: `model/list` — HTTP 200 за 613 и 614 мс; `thread/read` — HTTP 200 за 557 мс, ход `completed`. 10 тестов `tests/runtime-images.test.mjs`, TypeScript и `git diff --check` проходят. Откат: прежний образ помечен `smaartex-manager:message-queue-rollback-20261020`; исходный ID, прежний compose overlay и Dockerfile исправления сохранены в `/srv/smaartex-code/backups/message-queue-20261020/`. Для отката заменить image manager в overlay и выполнить `scripts/compose.sh up -d --no-deps --no-build workspace-manager` после завершения активных ходов.
