# Модель безопасности Smaartex Code

Платформа предназначена для одного владельца ChatGPT, использующего собственные внутренние профили. Общая подписка не создаёт независимые квоты и не даёт права обслуживать других реальных людей. Статус фактических приёмочных проверок приведён в `DEPLOYMENT_REPORT.md`; наличие этого документа не означает завершение реального ChatGPT OAuth/inference теста.

## Границы доверия

| Компонент | Доступ и ответственность |
|---|---|
| Control plane, UID 1001 | Сессии приложения, PostgreSQL, проверка владельца workspace до внутренних запросов. Не получает OAuth credentials. |
| Auth broker, UID 1002 | Единственное активное OAuth-хранилище и владелец refresh. Шифрование AES-256-GCM, подпись/claims JWT, ограниченный inference proxy. |
| Workspace manager | Единственный сервис с Docker socket; фиксированные image, mounts, сети и операции. Этот сервис и Docker daemon являются привилегированной границей. |
| Preview gateway, UID 1003 | Одноразовые preview tickets и отдельные зашифрованные grants, проверяемые против действующей сессии. |
| Shell контейнер | Терминал текущего workspace, собственный проект/HOME и Git identity владельца. Без ChatGPT credentials, CODEX_HOME агента и broker-сети. |
| Agent контейнер | Отдельный официальный app-server и CODEX_HOME, текущий проект и Git identity владельца. Только placeholder для закрытого broker. |

Shell и agent работают с UID/GID 1000 внутри своих контейнеров. Они получают только собственные bind mounts, read-only root filesystem, ограниченные RAM/CPU/PIDs, tmpfs, `cap_drop: ALL`, `no-new-privileges`, штатный seccomp Docker. Docker socket, host PID/network namespace, privileged mode и родительские каталоги `/srv` или host HOME не предоставляются. Равный числовой UID в разных контейнерах не означает общий mount namespace.

Контейнеры не защищают от всех возможных ошибок ядра. Для недоверенных сторонних пользователей потребуется отдельная модель авторизации/лицензирования и более сильная граница изоляции.

## Доступ к приложению

Интерфейс доступен на `https://code.smaartex.com`; preview использует отдельный origin `https://<workspace-uuid>.preview.smaartex.com`. DNS-only записи Cloudflare указывают на VPS. Caddy завершает TLS, а HTTP на порту 80 перенаправляет на HTTPS. Встроенная авторизация остаётся обязательной: публичная регистрация не добавлена.

SSH-туннель нужен только для OAuth callback `http://127.0.0.1:1455/auth/callback`:

```sh
ssh -N -L 127.0.0.1:1455:127.0.0.1:1455 USER@VPS
```

Пароли хешируются Argon2id. Browser session token случайный; БД хранит его SHA-256. Cookies приложения имеют `__Host-`, Secure, HttpOnly, host-only и SameSite=Strict. Изменяющие API проверяют Origin и CSRF token; WebSocket upgrade проверяет Origin, сессию и ownership. Login ограничен по частоте. Истечение/отключение сессии закрывает WebSocket; сервер повторно проверяет сессию периодически. Preview cookie — отдельная host-only Secure/HttpOnly cookie; приложению проекта не передаются cookies платформы.

UUID workspace не является credential. REST, терминал, Codex, файлы и preview разрешаются только после серверной проверки принадлежности. Браузер не выбирает Docker ID, image, host path или произвольные app-server RPC/config overrides.

Внешние входящие TCP-порты: SSH 22, HTTP redirect 80 и HTTPS 443. UFW дополняется ограничением Docker forwarding в `DOCKER-USER`; внутренние сервисы, OAuth callback и локальный healthcheck не публикуются. `/internal/*` закрыт на Caddy. CSP ограничивает iframe пространством HTTPS preview и разрешает WSS основного origin.

Caddy получает отдельный Cloudflare DNS API Token с `Zone:Read` и `DNS:Edit` для `smaartex.com` через Docker secret. Файл токена имеет `root:root`, `0600`; workspace и пользовательский frontend доступа к нему не имеют. Каталоги сертификатов/ACME постоянные и входят в encrypted backup. Конфигурация и откат: [public-https.md](public-https.md).

Режим без домена сохранён как вариант начальной установки: базовый Compose с `PUBLIC_HTTPS=0` публикует только loopback 8080/8081/1455 и требует SSH-туннель. Он не является текущим production-режимом.

## Полностью чистый Codex

Начальная проверенная версия Codex — 0.161.0; еженедельный updater допускает новые версии только после runtime/privacy-проверок. Версия и immutable image ID фиксируются на workspace. Root-owned `/etc/codex/requirements.toml` и исходная конфигурация находятся в read-only image и принудительно задают broker provider и ограничения. CODEX_HOME — отдельный writable volume для истории и состояния; при старте доверенный config копируется из `/etc/codex/config.toml`, затем выполняется аудит effective policy. Отдельные рабочие каталоги не наследуют личный `/root/.codex` или профиль с другого компьютера.

Разрешены Code Mode, локальные субагенты (до четырёх потоков на сессию, глубина 1) и веб-поиск. Запрещены Apps, plugins/remote plugins, MCP, hooks, memories, persisted goals, browser/computer use, image generation и автоматическая загрузка skills. `mcp_servers={}` в managed requirements запрещает все MCP registrations. Помимо feature memories отключены use/generate memories. Thread history сохраняется отдельно в каждом CODEX_HOME и доступна для resume.

Новый workspace не загружает AGENTS автоматически: `project_doc_max_bytes=0`. Project instructions сначала требуют review по digest; конфигурации `.codex`, `.agents`, hooks/MCP блокируются. Проверка выполняется до новых запусков/turns. При наличии неподдерживаемой или запрещённой конфигурации агент отказывает в запуске.

Runtime проверяет managed requirements, наблюдаемые feature flags и список MCP; broker дополнительно проверяет реальный исходящий Responses payload. Разрешён проверяемый набор локальных инструментов, Code Mode, делегации и веб-поиска. Неизвестные и запрещённые hosted/remote tool definitions и неизвестные виды контекста отклоняются. `config/read` сам по себе не доказывает effective policy: он может показывать отклонённые пользовательские настройки. Для проверки используются `configRequirements/read`, `experimentalFeature/list`, `mcpServerStatus/list`, `skills/list` и wire audit.

Одного `skip_host_skill_discovery=true` недостаточно из-за расширения официального app-server. Дополнительно принудительно заданы `agents.enabled=true` с ограничениями потоков/глубины, `skills.include_instructions=false`, `skills.bundled.enabled=false`; перед turn проверяются effective значения и отсутствие активных skills. Ранее созданные официальным бинарём `.system` файлы не включаются в контекст: это проверено отдельным sentinel-тестом. Broker независимо отвергает автоматический каталог skills в privileged instructions. Личные настройки ChatGPT на других устройствах не менялись; после подтверждения владельца реальный live-аудит двух workspace прошёл.

## Режимы беседы и изменения проекта

Клиент передаёт только `discuss`, `plan` или `execute`; права и инструкции выбирает сервер. «Обсудить» и «План» монтируют `/workspace` и Git identity каталоги agent-контейнера только для чтения. «Делать» возвращает запись. При смене доступа manager пересоздаёт только agent-контейнер и проверяет фактический mount перед ходом. Native Codex получает `externalSandbox`: ограничение записи обеспечивает Docker, а не обещание в prompt. Штатные seccomp/AppArmor и `no-new-privileges` не ослабляются.

Дочерние процессы и локальные субагенты наследуют тот же mount. Собственный HOME/CODEX_HOME остаётся writable для истории. Read-only проекта не является запретом любых сетевых действий; действуют прежние сетевые ограничения и инструкции режима. Shell-контейнер остаётся доступен пользователю для ручных правок и превью. Сессии используют одну папку проекта: изменения режима «Делать» применяются сразу, worktree и отдельного этапа принятия нет.

Запуск основного хода, смена доступа и Git-действия согласованы блокировками. Во время активного хода Git-операции интерфейса недоступны; терминальные команды пользователя не превращаются в управляемые Git-операции. Вопросы агента привязаны к сессии, ходу и эпохе процесса; ответ из другой сессии или после перезапуска отклоняется.

## OAuth и отсутствие API billing

Production route использует официальный SIWC public-client PKCE с `resource=https://api.openai.com/v1` и разрешением `chatgpt.tokens.use.direct`. Нативный Codex Device Code реализован как проверяемый bootstrap; его grant не считается совместимым с SIWC только по факту выдачи кода. Internal-only `chatgptAuthTokens` RPC не используется. `OPENAI_API_KEY` не требуется, API-key fallback отсутствует.

Broker хранит access/refresh/ID tokens только в `/srv/smaartex-code/secrets/openai/oauth-record`, зашифрованном отдельным vault key. Directories 0700, credential/key files 0600, отдельный UID. Замена атомарная; refresh сериализован promise и файловым lock. Ротационная пара записывается вместе, временные ошибки используют backoff, invalid grant требует переподключения. Cancel/disconnect не позволяют завершившемуся позже callback повторно активировать credentials.

Agent получает только несекретный placeholder. Broker игнорирует входящий Authorization и подставляет настоящий token только в фиксированный HTTPS upstream. Разрешены исключительно GET `/v1/models` и POST `/v1/responses`; redirect и произвольное проксирование запрещены. Store=false/stream=true обязательны; SSE сохраняется и отменяется при отключении клиента. Native ChatGPT backend endpoint не используется.

Одноразовый device code и URL согласия доступны только авторизованной админке. Токены не возвращаются браузеру. Логи не содержат prompts, credential records, cookies или Authorization. Централизованные OAuth credentials и GitHub credentials хранятся отдельно.

## Сети и preview

На каждый workspace создаются отдельные internal Docker сети shell и agent. Shell получает доступ к ограниченному egress proxy; agent дополнительно видит broker. Контейнеры рабочих сред не получают прямой внешний маршрут. Squid разрешает package registries, GitHub и указанные в `infra/squid.conf` домены; запрещает private/link-local destinations, произвольные hosts и CONNECT вне 443. Package/Git internet access не включает browser tools или ChatGPT connectors.

Firewall запрещает workspace subnet доступ к VPS-хосту и новые соединения кроме разрешённых proxy/inference портов. Docker-публикация ограничена loopback; PostgreSQL, Docker API, manager и broker admin не публикуются в интернет. UFW сам по себе не является защитой Docker NAT; применяются также DOCKER-USER правила.

Интерфейс и preview имеют общий site `smaartex.localhost`, но отдельные host-only cookies и разные origins. Это позволяет встроенному iframe использовать SameSite=Lax preview cookie без передачи cookie приложения. Каждый preview получает свой origin, чтобы JavaScript проекта A не мог читать B при открытии нескольких вкладок. Ticket одноразовый и короткоживущий. Grant привязан к workspace и действующей сессии. Gateway проверяет hostname/workspace, Origin для HTTP/WS, очищает cookies/Authorization перед пересылкой проекту, удаляет Set-Cookie и CORS headers dev-server. Cookie приложения не отправляется preview. WebSocket/HMR разрешён только для собственного preview origin и порта 3000.

## Файлы, Git и резервные копии

Файловый API выполняется внутри shell контейнера и открывает project path через directory file descriptors и `O_NOFOLLOW`; запрещены absolute paths, `..`, symlink traversal и чтение бинарных/слишком больших файлов. Сохранение атомарное. Rename использует Linux `renameat2(RENAME_NOREPLACE)`; удаление каталогов через редактор ограничено пустыми каталогами.

Git author и GitHub credential различаются. Git/gh/SSH хранятся на внутреннего пользователя и могут использоваться его несколькими workspace; другие users не получают эти mounts. `GIT_CONFIG_GLOBAL` указывает на файл внутри смонтированного каталога, чтобы git мог атомарно менять конфигурацию.

Git-действия используют фиксированный набор операций и аргументы процесса без shell-подстановки путей. Перед действием сверяется revision, учитывающий файлы, индекс, HEAD, ветку и remote. Commit сохраняет только индекс; force push и автоматическое слияние через этот API отсутствуют.

Backups шифруются GPG AES256. Временные plaintext staging/recovery каталоги root-only 0700. Архивы извлекаются без следования symlinks; symbolic links создаются последними, traversal и device nodes запрещены. Владение восстанавливается без dereference. Старые rotating OAuth credentials из архива не активируются автоматически. Полный порядок действий — в `RECOVERY.md`.

## Проверки и обновления

```sh
node --test tests/broker.test.mjs tests/broker-http.test.mjs tests/broker-oauth-fixture.test.mjs tests/privacy-codex.test.mjs tests/backup-extract.test.mjs
python3 -m unittest discover -s docker/workspace/tests
npm run test:workflow
npm run test:runtime
```

Privacy test требует доступ к Docker и проверяемый workspace image (`CODEX_TEST_IMAGE` позволяет выбрать его явно). Он запускает настоящий app-server в изолированном контейнере и перехватывает payload на локальном endpoint, который намеренно отклоняет inference. OAuth fixture test проверяет гонки/шифрование/streaming на синтетических тестовых credentials. Ни один из этих тестов не является PASS реального ChatGPT login, inference или refresh. После обновления pinned Codex необходимо повторить effective-policy и outbound-tool проверки до допуска новых turns.

## Передача Git credentials в контекст модели

Agent по §9.2 имеет доступ к Git/gh/SSH credentials только своего владельца. Выполняемый проектный код или явно запрошенная shell-команда может прочитать эти локальные файлы; это не граница между владельцем и его собственным Git аккаунтом. Граница между разными владельцами обеспечивается раздельными mounts, а настоящих ChatGPT credentials в agent нет вообще.

Перед отправкой каждого inference request broker отклоняет весь payload, содержащий распознаваемый GitHub credential (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_` с token-подобным продолжением) или PEM/OpenSSH private-key header. Проверяются также tool outputs и история. Совпадения не логируются; код и сообщения не переписываются автоматически. Такая строка в демонстрационном коде тоже потребует убрать её из передаваемого контекста. Если credential уже попал в историю, продолжите с новым чистым thread после исправления источника.

Эта проверка не определяет произвольные, закодированные или сознательно вставленные пользователем секреты. Она не является гарантией, что любой возможный секрет будет обнаружен. Используйте Git credentials с минимально необходимыми правами и не выводите их содержимое в tool output.

## Проверенные модели

Каталог моделей и уровни reasoning загружаются из установленного Codex; фиксированного ограничения GPT-5.4/GPT-5.5 больше нет. В текущем проверенном каталоге доступны GPT-6.1 Sol и другие модели; outbound payload каждой задачи проходит политику broker. Наличие модели в каталоге не доказывает успешный inference: фактические проверки и их границы указаны в `DEPLOYMENT_REPORT.md`. Недоступная выбранная модель требует явной замены; история сохраняется, тихая подмена модели не выполняется.

## Лимиты внутри SSE

HTTP200 не считается доказательством успешного inference: broker распознаёт явные error/response.failed события внутри SSE. Ограниченный 64 KiB наблюдатель передаёт исходные байты без изменений и не сохраняет содержимое сообщений. Ошибки quota переводят inference в usage_limit/rate_limited с retryAt, отдельно от connected OAuth. GET models и refresh не отменяют cooldown; новые inference запросы временно получают429, файлы и Git доступны. Обычный текст модели не меняет состояние лимитов.
