# Smaartex Code — отчёт о развёртывании

> Актуализация 9 октября: подключены `code.smaartex.com` и HTTPS preview; текущее состояние описано в разделе «Публичный домен и HTTPS». Также добавлено отображение использования контекстного окна; результаты выпуска приведены в разделе «Использование контекстного окна». Текущий профиль допускает Code Mode, локальных субагентов и веб-поиск. Прежние проверки запрета web search/agents ниже относятся к исторической конфигурации. Числа и состояния в ранних разделах — снимки соответствующих этапов приёмки.


Первичная приёмка: **8 октября 2026, UTC**. Подключение домена и проверка HTTPS: **9 октября 2026, UTC**. Исходники: `/opt/smaartex-code`. Постоянные данные: `/srv/smaartex-code`.

**Платформа доступна по HTTPS на https://code.smaartex.com. Первичная приёмка 8 октября закрыла все 28 пунктов SPEC.md.** Проверены реальный вход ChatGPT, ротация OAuth, независимые Codex-сессии, фактическая перезагрузка VPS, два отдельных GitHub-аккаунта, создание приватных репозиториев и draft PR самим Codex, а также сохранение GitHub-авторизации после stop/start workspace. Эксплуатационные ограничения перечислены ниже; DNS и HTTPS подключены 9 октября по запросу владельца. Исторические результаты inference/reboot не заменяют отдельную проверку нового периметра.

## Адрес и первый вход

Откройте **https://code.smaartex.com** с прежними логином и паролем. SSH-туннель нужен только для loopback callback при входе в ChatGPT:

```sh
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:1455:127.0.0.1:1455 root@178.162.252.7
```

Preview каждого workspace использует `https://<workspace-uuid>.preview.smaartex.com`, отдельно от основного origin. После смены адреса приложения потребуется повторный вход; прежние пароли сохранены.

Администратор `admin` уже создан; используйте установленный вами пароль. Для первоначальной установки на новом сервере или намеренного сброса пароля выполните во втором терминале:

```sh
ssh -t root@178.162.252.7 /opt/smaartex-code/scripts/create-admin.sh
```

При предупреждении об изменившемся SSH host key текущий ED25519 fingerprint: `SHA256:YM651uFVShQ557wwHZISd6/n3YqGLTr3CPBCgOMwof4`. Ключ проверен на сервере и создан до этой работы. Удалите старую запись `ssh-keygen -R 178.162.252.7` и подтвердите новый ключ только при полном совпадении отпечатка; не отключайте проверку SSH ключа.

Логин по умолчанию — `admin`; пароль вводится скрыто. Повторный запуск сбрасывает пароль и отзывает предыдущие сессии. Пароли, service keys и OAuth credentials в этот отчёт не включены.

Публичные TCP-порты: SSH `22`, HTTP redirect `80`, HTTPS `443`. OAuth callback `1455` и мониторинг `8080` остаются на `127.0.0.1`; `8081` не публикуется. PostgreSQL, Docker API, manager и broker admin не доступны извне. DNS-only Cloudflare направляет основной и wildcard-preview адреса на VPS; TLS завершает Caddy. Эксплуатация и откат: [docs/public-https.md](docs/public-https.md).

## Состояние ChatGPT

Текущее подключение: **connected**, официальный SIWC вход завершён владельцем. Два независимых workspace выполнили реальные задачи на GPT-5.5 через единый broker. API-key billing и fallback на `OPENAI_API_KEY` отсутствуют.

Нативный официальный `account/login/start {type:chatgptDeviceCode}` на Codex 0.161.0 действительно выдал Device Code в отдельном защищённом bootstrap HOME; эксперимент отменён без подтверждения владельца. Код в отчёт и общие логи не попадал. Нативный Codex client и его scopes отличаются от документированного SIWC public-client grant. Факт выдачи кода не доказывает доступ к `api.openai.com/v1` с ChatGPT-plan scope; native credentials не используются для production inference.

Поддерживаемый путь реализован явно: **SIWC public-client registration + PKCE**, issued client ID, `resource=https://api.openai.com/v1`, scopes `resource.invoke` и `chatgpt.tokens.use.direct`. Это предусмотренный спецификацией официальный альтернативный путь, не скрытая смена метода авторизации и не API-key fallback.

Вход выполнен через loopback callback `http://127.0.0.1:1455/auth/callback`. Live acceptance подтвердил создание/запуск JavaScript и локальные commits в двух workspace, изоляцию истории и успешные turns после stop/start. Реальная ротация подтверждена: после обновления обоих credentials в 06:48:12 UTC 8 октября и фактической перезагрузки VPS прежние сессии A/B выполнили новые команды в 06:56 UTC без повторного login. Предыдущая попытка 7 октября столкнулась с внешним лимитом использования; credential rotation при этом также прошла, а ограничение диагностировано отдельно.

Единственный broker хранит зашифрованную атомарно заменяемую credential record, сериализует refresh и умеет официальный revoke. В рабочие контейнеры передаётся только placeholder. `/status.lastRefreshProof` содержит лишь timestamp и boolean-признаки смены access/refresh token; реальные значения тестам не выдаются.

## VPS, версии и запущенные компоненты

Хост: **Ubuntu 26.04.1 LTS, x86_64**, 4 vCPU, 5920 MiB RAM, swap отсутствует. Диск `/dev/sda2`: 99 GiB, около 23 GiB занято и 72 GiB свободно на контрольном снимке; значения меняются при сборках и backups.

| Компонент | Зафиксированная и проверенная версия |
|---|---|
| Docker Engine | 29.8.2, официальный Ubuntu Resolute repository |
| Docker Compose | 5.6.0 |
| Node.js | 24.21.0 |
| PostgreSQL | 18.6 |
| Caddy | 2.11.7 |
| OpenAI Codex CLI/app-server | 0.161.0 |
| GitHub CLI | 2.102.0 |
| pnpm | 10.32.1 |

Работают восемь platform services: web, control-plane, PostgreSQL, workspace-manager, auth-broker, preview-gateway, Caddy и Squid egress proxy. Runtime-контейнеры Shell/Agent создаёт manager по требованию. После финального обновления images все восемь сервисов и runtime containers пересозданы; повторные acceptance checks подтвердили сохранение прежних project files и независимых Git identities. Production services работают из собранных images, без bind mount исходников приложения.

Предел — **четыре одновременно активные среды на весь сайт** (`MAX_RUNNING_WORKSPACES=4`; увеличен с двух 9 октября 2026). Лимит общий для всех пользователей. На каждый Shell и Agent выделены 1 CPU, 768 MiB RAM и 256 PID. Автопауза — 30 минут; активные turns, терминал и работающие build/dev-server учитываются. Проверен отказ от остановки живого dev-server и последующая автопауза после его завершения. При свободном диске менее 5 GiB выдаётся предупреждение, менее 2 GiB блокируются новые старты/создание. Это резерв свободного места, не отдельная жёсткая disk quota каждого проекта. Четыре пары могут суммарно использовать до 6 GiB RAM; на VPS с 5,8 GiB RAM лимит допускает четыре среды с обычной нагрузкой, но не гарантирует четыре одновременные тяжёлые сборки.

`systemd` units `smaartex.service`, `smaartex-firewall.service` и `smaartex-verify-boot.service` включены; основная платформа активна. `smaartex-backup.timer` включён: ежедневно 03:00 UTC с задержкой до 5 минут. Backup временно останавливает изменяющие сервисы и активные workspace, затем возобновляет их.

## Дизайн по предоставленному логотипу

Применена палитра оригинального `smaartex-logo.png`: тёмные navy поверхности, фиолетовые основные действия и золотистые акценты. Оригинальный логотип используется на входе и в навигации; Monaco/xterm согласованы с общей темой. Пять повторных brand-проверок прошли, включая реальное сохранение кода и viewport 390px без горизонтального overflow (`tests/brand-evidence.json`). Скриншоты: `docs/screenshots/`.

## Реальные проверки интерфейса и инфраструктуры

- Созданы два внутренних пользователя и две реальные пары Shell/Agent. Работают Argon2id login, sessions, роли, CSRF, ownership и ограниченные manager APIs.
- В Chromium пройдены **9 UI проверок**: login; три страницы администрирования; Monaco create/edit/save/read-back; xterm и настоящая PTY-команда; приватный preview; отсутствие JavaScript runtime errors; мобильный viewport 390px.
- Проверены настоящие HTTP и WebSocket серверы на `:3000`, отдельные preview origins, запрет чужого preview grant/Origin, удаление project Set-Cookie/CORS и недоступность cookie основного приложения.
- Два настоящих app-server проверены на root-owned read-only requirements, 29 выключенных запрещённых features, отсутствие MCP и отказ при project override. Новые AGENTS требуют явного review по digest.
- Отдельный тест реального бинаря перехватил настоящий исходящий Responses payload: только локальные `exec_command`, `request_user_input`, `view_image`, `write_stdin`; unapproved AGENTS marker отсутствует. Capture endpoint намеренно возвращал отказ, **модель не вызывалась успешно**. Локальные threads разделены, после перезапуска процесса свой thread возобновляется, чужой resume отклоняется.
- Shell не достигает broker, platform services, VPS gateway или прямого интернета; npm HTTPS работает через разрешённый egress proxy, произвольные домены отвергаются.
- В двух приватных GitHub-репозиториях Codex создал тестовые Node-проекты, установил реальную зависимость npm, выполнил тесты, сделал commits под настроенными владельцем авторами, push и draft PR. Подключены `sam-galaev` и `irina-galaeva`; авторизация разделена по внутренним профилям.
- Создан реальный зашифрованный backup `/srv/smaartex-code/backups/20261008T075314Z.tar.gpg`: исходники, данные, зависимости проектов и GitHub-авторизация обоих профилей. Проверены checksum, authenticated decryption и восстановление БД в отдельную временную БД. По содержимому архива подтверждены GitHub credentials с закрытыми правами, Git author, проекты, установленные зависимости и Codex history обоих профилей; после цикла backup/start все четыре контейнера сохранили нужные GitHub identities. Ранее также восстановлен project тестового workspace B: marker прочитан через авторизованный API, Git identity сохранилась. Актуальные rotating credentials при проверке архива не заменялись. Evidence: `tests/github-backup-evidence.json`.
- 31 backend/quota/privacy/backup unit test, 2 теста настоящего Codex runtime и 6 файловых security-тестов пройдены. TypeScript/build checks выполнены; npm audit не сообщил известных vulnerabilities на момент проверки. Это проверка текущего dependency snapshot, а не обещание отсутствия будущих уязвимостей.

Проверена совместимость первой пустой сессии Codex и её архивирование после process restart; реальная локальная история interrupted turn сохраняется (`tests/manager-thread-evidence.json`). Успешный model inference этим не заявляется.

Отдельно пройдена регрессия ручной остановки: preview/WS reconnect не запускает остановленную среду; только явный Start снимает запрет; idle повторно проверяет активный процесс (`tests/preview-stop-evidence.json`).

После приёмки владелец запросил очистку тестовых данных. 8 октября удалены профили `acceptance-a`, `acceptance-b`, `acceptance-admin` и все четыре тестовые среды: Acceptance A/B, GitHub One и Github Two. Удалены их строки БД, файлы, локальные Codex-сессии, контейнеры, сети и записи manager registry. Сохранены только `admin`, `sam-galaev`, `github-one`, `github-two`; GitHub-авторизация и настройки авторов обоих GitHub-профилей сохранены без изменения файлов. После подтверждения владельцем права `delete_repo` удалены и оба удалённых тестовых репозитория вместе с ветками и PR. На момент этой очистки рабочих проектов не оставалось, оба runtime-слота были свободны. Это исторический снимок; последующий рабочий проект сохранён при обновлении рабочего цикла. Evidence: `tests/test-cleanup-evidence.json`.

Ключевые машинные evidence: `tests/acceptance-evidence.json`, `runtime-evidence.json`, `browser-evidence.json`, `preview-evidence.json`, `privacy-evidence.json`, `backup-evidence.json`, `chatgpt-live-evidence.json`, `refresh-live-evidence.json`, `reboot-live-evidence.json`, `github-live-evidence.json`, `github-backup-evidence.json`. Старые evidence сохраняют исторические BLOCKED на дату своего запуска; текущие результаты ротации и GitHub находятся в отдельных более поздних файлах.

## Приёмочная матрица SPEC.md

PASS означает выполненную проверку в указанном объёме. BLOCKED означает незавершённую обязательную часть; локальная/синтетическая проверка рядом с ней не превращает её в PASS. Всего 28 строк: **28 PASS, 0 BLOCKED, 0 FAIL**. Последние GitHub-проверки завершены 8 октября в 07:50 UTC после подключения владельцем двух аккаунтов и явного разрешения создания тестовых репозиториев, веток и PR.

| ID | Статус | Фактическое доказательство / ограничение |
|---|---|---|
| AUTH-01 | PASS | Реальные GPT-5.5 turns в двух независимых workspace через одну SIWC-авторизацию; созданы и запущены JS-файлы, сделаны local commits. |
| AUTH-02 | PASS | Центральный broker реально ротировал оба токена; 8 октября обе прежние GPT-5.5 сессии выполнили новые local-tool turns после этой ротации без повторного входа. Evidence: `tests/refresh-live-evidence.json`. |
| AUTH-03 | PASS | Ни в одном Shell/Agent нет OAuth auth.json, host secrets tree или настоящего access/refresh token; shell не достигает broker. |
| AUTH-04 | PASS | Нет OPENAI_API_KEY в runtime env и API-key fallback. Production route допускает только validated ChatGPT-plan OAuth. |
| CTX-01 | PASS | Реальный authorized inference прошёл с проверенным локальным tool surface, выключенными skills/agents и без импортированных account context; connected privacy audit 10/10. |
| CTX-02 | PASS | Enforced memories=false, use/generate=false; собственный локальный thread сохранён и resume после process restart работает. |
| CTX-03 | PASS | Apps/plugins/remote plugins отключены; actual MCP list пуст; project override запрещён и managed constraints подтверждены. |
| CTX-04 | PASS | Browser/computer/appshots/web search выключены; в реальном outbound capture отсутствуют соответствующие инструменты. |
| CTX-05 | PASS | Hooks выключены; `skills.include_instructions=false`, `skills.bundled.enabled=false`, actual skills/list пуст. Старый .system sentinel отсутствует в model payload. |
| CTX-06 | PASS | Hostile project/CLI настройки не ослабили managed requirements; platform также блокирует запрещённые project config до запуска. |
| CTX-07 | PASS | Две реальные модели работают с отдельными проектами/историей; собственные markers сохраняются, чужие отсутствуют, чужие thread IDs отвергаются. |
| CTX-08 | PASS | ChatGPT Settings, memories, plugins и личная среда Mac/iPhone не изменялись; личный CODEX_HOME не импортирован. |
| CTX-09 | PASS | Preview работает отдельно через UI/browser; Codex browser tools остаются недоступны. |
| ISO-01 | PASS | Thread A не появляется в списке B; чужой resume запрещён manager до RPC и самим изолированным Codex store. |
| ISO-02 | PASS | Список/хранилище A не содержит thread B; backend принимает только зарегистрированные thread IDs выбранного workspace. |
| ISO-03 | PASS | Раздельные markers и mounts проверены в обоих Shell и Agent. Чужой project volume отсутствует. |
| ISO-04 | PASS | Подмена workspace UUID в REST и terminal WebSocket отвергнута до manager access. |
| ISO-05 | PASS | `..`, absolute paths и symlink к Git config отвергнуты; файловый API использует directory FDs/O_NOFOLLOW и atomic save. |
| ISO-06 | PASS | Docker socket и host privileges отсутствуют во всех пользовательских контейнерах. |
| GIT-01 | PASS | `github-one` → `sam-galaev`, `github-two` → `irina-galaeva`: реальные gh auth status, API identity, Git author и отдельные mounts проверены в Shell и Agent. Доступ к чужому workspace запрещён; чужой новый private repo возвращает HTTP 404. |
| GIT-02 | PASS | Каждый настоящий Codex создал свой private repo, выполнил npm test, commit, push ветки и draft PR. Независимо проверены владельцы repo, авторы PR/commits и совпадение remote SHA. Evidence: `tests/github-live-evidence.json`. |
| PERSIST-01 | PASS | После stop/start обеих сред сохранены реальные GitHub credentials и авторы Git, проект, установленная npm dependency и прежний Codex thread. В обеих прежних сессиях успешно выполнены новые команды и tests без повторной авторизации. |
| PERSIST-02 | PASS | Реальное изменение kernel boot ID, автоматический запуск сервисов, сохранность данных и успешный resume/Node execution двух прежних сессий после reboot. Evidence: `tests/reboot-live-evidence.json`. |
| PREVIEW-01 | PASS | Реальный Vite 8.3.3 на :3000: Chromium выполнил JS через приватный preview; изменение исходного модуля через файловый API доставлено настоящим Vite WebSocket HMR. Текст обновился без навигации/перезагрузки, window-маркер сохранён. Evidence: `tests/vite-preview-evidence.json`. |
| PREVIEW-02 | PASS | Анонимный доступ/чужой grant/Origin отвергаются, origins разделены, main cookie недоступен проекту. |
| OPS-01 | PASS | Обработаны HTTP429 и обнаруженный реальный quota-error внутри SSE. Лимит inference отделён от OAuth, refresh/GETmodels не сбрасывают cooldown, файлы/Git продолжают работать; поток и cancellation сохраняются. Проверены chunked SSE, отсутствие ложного срабатывания на текст модели и безопасные метаданные. |
| OPS-02 | PASS | Настоящие encrypted backup, isolated DB restore и восстановление project B с marker/API/Git identity пройдены. |
| OPS-03 | PASS | БД/Docker/broker закрыты извне. С 9 октября Caddy публикует HTTPS 443 и HTTP redirect 80; callback/мониторинг остаются loopback, SSH 22 сохранён. |

Codex реально создал и запустил код, сделал commits, push и draft PR и продолжил работу после restart. Браузерный live-тест подтвердил streaming, автоматическое обновление дерева файлов и историю после reload. После реальной ротации оба прежних thread также успешно выполнили новые команды.

## Реальные GitHub-репозитории и PR

Это историческое доказательство завершённой приёмки. Оба репозитория удалены по прямому указанию владельца 8 октября после проверки; приведённые ниже исторические URL теперь возвращают 404.

| Внутренний профиль / workspace | Аккаунт | Приватный тестовый репозиторий | Draft PR |
|---|---|---|---|
| `github-one` / `GitHub One` | `sam-galaev` | [Репозиторий](https://github.com/sam-galaev/smaartex-code-acceptance-20261008-39da45) | [PR #1](https://github.com/sam-galaev/smaartex-code-acceptance-20261008-39da45/pull/1) |
| `github-two` / `Github Two` | `irina-galaeva` | [Репозиторий](https://github.com/irina-galaeva/smaartex-code-acceptance-20261008-39da45) | [PR #1](https://github.com/irina-galaeva/smaartex-code-acceptance-20261008-39da45/pull/1) |

В обоих тестовых проектах использовались ветка `acceptance/codex-smoke` и каталог `/workspace/smaartex-code-acceptance-20261008-39da45`. Настроенные владельцем имена и email авторов сохранены в профилях. Во время приёмки каждый Codex создал файлы, выполнил настоящий npm install/test, commit/push/PR и продолжил прежнюю сессию после перезапуска. У второго агента первоначальный npm test обнаружил ошибку; агент исправил её и успешно повторил тест до commit/push. Окончательные проверки прошли; рабочие каталоги и локальная тестовая история затем удалены при очистке.

В репозиториях было только шесть файлов тестового проекта; зависимости `node_modules`, credentials и workflows не публиковались. PR были созданы черновиками без merge и впоследствии удалены вместе с репозиториями. Сценарий использовал отдельные временные веб-сессии для двух профилей, чтобы проверить реальные REST/WS без сброса паролей; они отозваны после проверки. Секреты и сырые ответы модели в evidence не записаны. Это не повторная проверка входа с паролем.

## Хранение данных и защита

| Путь | Содержимое |
|---|---|
| `/opt/smaartex-code` | Исходники, lockfiles, Docker/Compose/Caddy, scripts, tests и документация. |
| `/srv/smaartex-code/postgres` | Пользователи, sessions, workspace/thread metadata, безопасный audit log. |
| `/srv/smaartex-code/workspaces/<id>/project` | Код проекта и его постоянные файлы. |
| `.../shell-home`, `.../agent-home`, `.../codex-home` | Независимые HOME, Codex SQLite/history/sessions конкретного workspace. |
| `/srv/smaartex-code/users/<id>/git` | Git author config, gh и SSH только этого внутреннего пользователя. |
| `/srv/smaartex-code/secrets/openai` | Единственный central vault, host/client registration, protected bootstrap. |
| `/srv/smaartex-code/secrets/app` | Service keys, vault key, backup key; файлы 0600. |
| `/srv/smaartex-code/backups` | Encrypted archives и root-only recovery checkpoints. |
| `/srv/smaartex-code/logs` | Безопасные эксплуатационные и post-boot evidence. |

Agent имеет доступ к Git credentials своего владельца для разрешённых git/gh операций. Broker дополнительно отклоняет распознаваемые GitHub tokens и private-key headers в outgoing context, включая tool outputs; совпадения не логируются. Произвольные или закодированные секреты, сознательно помещённые пользователем в проект/prompt, невозможно надёжно распознать. Эта оговорка не ослабляет отсутствие центральных ChatGPT tokens и чужих user credentials в рабочем контейнере.

## Управление и дальнейшая проверка

```sh
systemctl start smaartex
systemctl stop smaartex
systemctl restart smaartex
/opt/smaartex-code/scripts/healthcheck.sh
/opt/smaartex-code/scripts/compose.sh ps
/opt/smaartex-code/scripts/compose.sh logs --tail 100 control-plane auth-broker workspace-manager
/opt/smaartex-code/scripts/create-user.sh
/opt/smaartex-code/scripts/backup.sh
/opt/smaartex-code/scripts/restore.sh /srv/smaartex-code/backups/ARCHIVE.tar.gpg --verify-only
/opt/smaartex-code/scripts/update.sh
```

Полный restore требует отдельного явного подтверждения `RESTORE` внутри скрипта. Старые rotating OAuth tokens из backup не активируются; на текущем VPS сохраняется актуальный vault, на новом выполняется новый вход. Архивные secrets помещаются только в защищённый recovery checkpoint. Сохраните отдельно вне VPS encrypted archives **и backup_key**; автоматического внешнего хранилища пока нет.

Перед будущим согласованным reboot обновите baseline:

```sh
/opt/smaartex-code/scripts/verify-after-boot.sh --baseline
```

После загрузки `smaartex-verify-boot.service` автоматически записывает `/srv/smaartex-code/logs/post-boot-latest.json` и отдельный файл по boot ID: health, наличие persistent directories/registry, счётчики БД и факт смены boot ID. Скрипт **не запускает пользовательские workspace**, не читает содержимое чатов/credentials и не выполняет inference.

Отдельная одноразовая проверка `smaartex-reboot-acceptance.service`, подготовленная перед фактической перезагрузкой 8 октября, зафиксировала `rebootObserved:true`, восстановление сервисов/данных и новые реальные turns в обеих сохранённых сессиях. Она завершилась успешно в 06:57 UTC и вернула тестовые среды в остановленное состояние. Её marker израсходован: будущая обычная перезагрузка не будет запускать модель. Результат: `tests/reboot-live-evidence.json`. Для намеренного повторения полного теста используйте `scripts/verify-reboot-acceptance.sh --prepare` перед reboot; эта команда сама сервер не перезагружает.

Рекомендуемое эксплуатационное действие владельца: сохранить encrypted backups и backup key отдельно вне VPS. Публичный домен/TLS подключены 9 октября; SSH-туннель нужен только для OAuth callback. Незавершённых пунктов приёмочной матрицы нет.

Перед запрошенной владельцем очисткой тестовых данных создан дополнительный зашифрованный архив `/srv/smaartex-code/backups/20261008T084904Z.tar.gpg`. Результаты приёмки сохранены как исторические evidence. Fixture credentials удалённых `acceptance-*` профилей больше не находятся в активном secrets-каталоге; повторный запуск старых live-сценариев требует отдельной подготовки тестовых профилей. Базовый снимок штатной проверки загрузки обновлён после намеренного удаления проектов; новый `rebootObserved:false` не отменяет ранее выполненную фактическую проверку reboot.

После полной очистки создан архив `/srv/smaartex-code/backups/20261008T090019Z.tar.gpg` с четырьмя сохранёнными профилями и без тестовых workspace. Оба GitHub-подключения дополнительно проверены свежими временными процессами `gh` с read-only доступом к сохранённым credentials; временные контейнеры удалены. Проверка состояния платформы прошла, ChatGPT остаётся подключённым. Предыдущие зашифрованные архивы сохранены по обычной политике резервного копирования; очистка относится к активной системе и удалённым GitHub-репозиториям.

## Официальные источники и дополнительные документы

Актуальный OAuth provider/протокол сверены с [SIWC registration](https://developers.openai.com/siwc/token-sharing-open-source/sign-in), [refresh/revoke](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions), [app-server integration](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server), [ограничениями Responses](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) и [исходниками Codex rust-v0.161.0](https://github.com/openai/codex/tree/rust-v0.161.0). Docker устанавливается из [официального Ubuntu repository](https://docs.docker.com/engine/install/ubuntu/).

Подробности: `docs/CODEX_COMPATIBILITY.md`, `SECURITY.md`, `RECOVERY.md`, `OPERATIONS.md`, `README.md`. В локальных тестах OAuth fixtures обозначены явно; product runtime не подменяет официальный Codex mock-агентом.

## Исправление первоначального ввода пароля

Скрипт создания администратора проверяет логин и пароль до обращения к сервису. Пароль короче 12 символов, неправильный состав и несовпадающее подтверждение приводят к понятному сообщению и повторному вводу. Серверная политика 12–256 символов сохранена. Ошибки CLI обрабатываются без traceback; пароль передаётся только через stdin. Запись пароля и отзыв старых сессий выполняются одной транзакцией.

Проверки: 14 регрессионных тестов `tests/tests_admin_cli.py`, настоящий PTY с неверным паролем и повторным запросом, а также `tests/admin-cli-live.mjs`: создание отдельной записи, отказ короткого пароля без изменения действующей сессии, успешный reset, отзыв старой сессии и вход с новым паролем. Тестовая запись удалена; пароль владельца не изменялся.

## Единое техническое имя

Технический идентификатор приложения, OAuth `agent_name_hint`, Codex `clientInfo.name`, HTTP attribution, имя PostgreSQL database и database role — `smaartex-code`. Замена внесена во все действующие исходники, конфигурацию, скрипты, тесты и спецификацию. Выполнено переименование существующих объектов PostgreSQL, их OID и данные сохранены; пароли пользователей и действующий веб-сеанс проверены после переноса. Владелец уже выполнил вход ChatGPT после переименования; повторный вход сейчас не требуется.

## Историческая проверка прежнего режима (заменён новым профилем 8 октября)

Реальная приёмка выявила два поведения Codex 0.161.0: model metadata GPT-6.1-Sol принудительно добавляет дополнительные инструменты, а встроенное расширение skills может обходить один лишь skip-host-discovery flag. Первый неподходящий запрос был заблокирован broker до inference. Применены явные `agents.enabled=false`, `skills.include_instructions=false`, `skills.bundled.enabled=false`, runtime skills audit и независимый wire guard. Модели вне проверенного classic-набора не предлагаются и не принимаются backend. GPT-5.5 по умолчанию проверен настоящими запросами и в браузере; GPT-5.4 прошёл capture-совместимость, что само по себе не подтверждает entitlement.

Новые evidence: `tests/connected-privacy-evidence.json` (10 PASS), `tests/chatgpt-live-evidence.json`, `tests/browser-codex-live-evidence.json` (6 PASS), `tests/codex-model-compatibility-evidence.json`. Ротация имеет отдельный файл `tests/refresh-live-evidence.json`.


## Динамические модели и еженедельное обновление — 8 октября 2026

Развёрнут динамический каталог `model/list`: восемь видимых моделей, включая GPT-6.1 Sol, GPT-6 Astra, GPT-6 Sol и GPT-6 Luna. Удалён фильтр GPT-5.4/GPT-5.5. Названия, модель по умолчанию и уровни reasoning берутся из Codex; исчезнувшая модель требует явного выбора замены, история остаётся.

Разрешены Code Mode, локальные субагенты и Responses web search. Личные Apps/Plugins/MCP, память ChatGPT, hooks и browser/computer use остаются выключенными. В реальной проверке SIWC отклонил внутренний V2 `agent_message`: broker теперь переводит его в текст с автором и получателем, без внутренних passthrough-полей. Проверяется и отдельное поле `namespace` исторических вызовов. Для Code Mode добавляется документированный hosted web search, когда runtime не объявляет его сам.

На момент внедрения стабильный npm-релиз — 0.161.0. Рабочая среда переведена на проверенный образ с новыми возможностями; shell-контейнер и данные сохранены. При первом переключении сработал откат, после исправления переноса старого конфигурационного файла повторное переключение прошло успешно. Перед внедрением создан зашифрованный backup `20261008T115835Z.tar.gpg`.

Включён `smaartex-codex-update.timer`. Проверка окон выполняется каждые 15 минут, установка — только в понедельник 03:00–05:00 по сохранённой IANA-зоне владельца. Пояс определяется браузером и доступен для ручного изменения. Неизвестный пояс откладывает обновление. Проверки stable-релиза делятся между зонами; занятые среды пропускаются. Манифест фиксирует точную версию и image ID; сохраняются snapshot и журнал отката. Фоновый updater не запускает общий скрипт обновления платформы.

Подтверждено:

- 42 unit/integration-тестов broker, моделей, reasoning, OAuth transport, quota, backup extraction и расписания — PASS.
- Проверка настоящего бинаря для всех восьми моделей без inference и восстановление истории после перезапуска — PASS.
- Docker rollout: занятая среда пропускается, остановленная остаётся остановленной, shell сохраняется, ошибка версии восстанавливает файлы и владельца, незавершённый журнал восстанавливается после перезапуска manager — PASS.
- Браузер: восемь моделей, Max, сохранение Europe/Paris, страница обновлений, отсутствие JavaScript-ошибок — PASS; `tests/browser-models-updates-evidence.json`.
- GPT-6.1 Sol и GPT-6 Luna: реальное создание и выполнение JavaScript, независимый субагент с `fork_turns="none"` и настоящий веб-поиск с успешным завершением — PASS; `tests/capabilities-live-evidence.json`, `tests/capabilities-gpt-6-luna-live-evidence.json`. Ответ дочернего агента проверен в его собственном transcript.

Тестовые аккаунты создаются с временными случайными паролями и удаляются после проверки; тестовые среды останавливаются и помещаются в карантин. Старые fixture credentials не используются. Каталог не гарантирует entitlement для всех моделей: ограничения аккаунта и несовместимость будущего релиза отображаются явно, текущая рабочая версия сохраняется.

Поддержка SIWC-субагентов использует обычные текстовые параметры `message`: broker удаляет аннотацию `encrypted:true` из схем collaboration tools. Это не меняет HTTPS/OAuth. Внутренние `agent_message` переводятся в текст без потери payload; старые сообщения с `encrypted_content` отклоняются с предложением новой сессии, а не превращаются в пустые задачи.

В окончательной адаптации используются обычные developer functions `workspace_agents`: нативные имена `collaboration.*` зарезервированы моделью и требуют исходной encrypted-схемы. Broker преобразует только пространство имён инструментов в истории и SSE-ответах; сами локальные агенты исполняются официальным Codex app-server. Усиленный live-тест использует `fork_turns="none"` и проверяет ответ в собственном сохранённом transcript дочернего агента.

Проверка реального транспорта выявила SSE с заголовком `application/json`. Для успешных Responses-запросов с `stream:true` обработка событий, переименование инструментов и наблюдение лимитов теперь выполняются независимо от этого заголовка; регрессионный OAuth-fixture воспроизводит такой ответ. HTTP-ошибки продолжают передаваться отдельно.

Нативный runtime сохраняет plaintext-параметры адаптированных tools внутри оболочки `encrypted_content`; адаптер извлекает такой текст целиком. Настоящие старые opaque-значения с префиксом `gAAAA` не расшифровываются и отклоняются явно. Live-проверка проверяет именно собственный ответ дочернего агента, а не пересказ/вычисление родителя.

## Обновление рабочего цикла — 2026-10-08

Развёрнут интерфейс с проектами и сессиями слева, основным чатом в центре, панелями изменений/превью/файлов/шагов справа и сворачиваемым терминалом. Добавлены режимы «Обсудить», «План», «Делать», серверные черновики, построчные замечания, Git-действия и управление процессом preview. Существующие модельный каталог, внутренние субагенты, аккаунты и правила личных интеграций сохранены.

На этапе выпуска рабочего цикла 8 октября адресом был `http://app.smaartex.localhost:8080`, preview — `<workspace-id>.smaartex.localhost:8081`. С 9 октября они заменены публичными HTTPS-адресами; прежние SSH forwards для UI/preview больше не нужны. Chromium подтвердил same-site cookie поведение при разных origins; `localhost` + `<id>.localhost` давали cross-site и не подходят для встроенного preview с SameSite=Lax.

Read-only обеспечивается неизменяемым bind mount проекта и Git credentials в контейнере агента. В текущем Docker штатная вложенная bubblewrap-песочница не смогла создать namespace; ослабление seccomp/AppArmor не применялось. Смена режима пересоздаёт агентный контейнер с сохранением истории, а Shell продолжает работать. Подтверждён запрет создания, изменения и удаления файлов из Codex и дочернего процесса. События активного выполнения уточняют временно устаревшие статусы `thread/read`.

Проверки:

- `npm test`: 42/42.
- `npm run test:workflow`: 21/21 backend/workflow + 6/6 chat.
- `npm run test:runtime`: 3/3; `npm run test:rollout`: 1/1. Всего 73 автоматических теста без browser/live-сценариев.
- Root/web typecheck и production build успешны.
- Браузерный контрактный тест нового интерфейса: 62 API-запроса, ноль ошибок; проверены мобильная ширина, Monaco, черновики, замечания, блокировки и preview.
- На временном профиле реальные ходы GPT-6 Luna прошли «Обсудить → План → Делать» в одной сессии: чтение, сохранённый план, создание и проверка marker.txt. Evidence: `tests/workflow-ai-evidence.json`.
- Реальный Git init/diff/stage/commit, встроенное приватное preview, отсутствие cookie приложения в preview, WebSocket-передача для HMR, остановка процесса и восстановление интерфейса после reload проверены после развёртывания. Evidence: `tests/workflow-live-evidence.json`.
- Push проверен на локальном bare remote, включая отказ при отклонении push; аргументы draft PR и многострочное описание проверены через fixture GitHub CLI. Новые репозитории или PR в аккаунтах владельца не создавались.

Резервная копия перед выпуском: `/srv/smaartex-code/backups/20261008T130016Z.tar.gpg`. Предыдущие platform/web images помечены `pre-workflow-20261008`; исходные `.env`/Caddyfile сохранены под `/srv/smaartex-code/backups/workflow-release/`. Скриншот действующего интерфейса: `docs/screenshots/workbench.png`.

После проверки удалены четыре временных профиля и три временных проекта вместе с контейнерами, сетями, файлами и тестовыми сессиями. Контрольный запрос подтвердил отсутствие `workflow-check-*` и сохранение существующего проекта. Финальная проверка: API health OK, интерфейс HTTP 200.

## Использование контекстного окна — 2026-10-09

Развёрнуты `workspace-manager` и `web`: в открытой сессии возле поля ввода отображаются процент заполнения и полоса, а подсказка показывает токены, размер окна и время измерения. Источник — `thread/tokenUsage/updated`, расчёт — `last.totalTokens / modelContextWindow × 100`. Измерения сохраняются по native thread ID в `threadContextUsage` реестра manager и восстанавливаются после переподключения/перезапуска. Старые сессии показывают «нет данных» до следующего измерения; данные субагентов не заменяют показатель родителя. Миграция PostgreSQL и обновление Codex не потребовались.

Перед выпуском три существующие среды были остановлены, без активных задач и терминалов. После замены сервисов все три остались остановленными. Для platform-образа использован изолированный build context из базового коммита и файлов обновления; незавершённые изменения публичного HTTPS не включены в этот выпуск.

Проверки:

- Перед выпуском: `test:workflow` — 28/28, chat-state — 6/6, `test:runtime` — 3/3; root/web typecheck и production/Docker build успешны.
- Браузерные контракты context-usage и рабочего интерфейса прошли; проверены переключение сессий, изоляция субагентов, гонка HTTP/WebSocket, уплотнение, reconnect, reload, клавиатура и мобильная ширина.
- После развёртывания context-usage проверен через исходный SSH-адрес, затем оба браузерных контракта прошли на текущем HTTPS-origin `https://code.smaartex.com` с подменёнными API/WebSocket и preview origin, разрешённым CSP; ошибок JavaScript нет. Smoke-контракт внутри поставленного manager подтвердил обработку native-события, сохранённый snapshot и reconnect на изолированной фикстуре.
- `scripts/healthcheck.sh` — PASS; API health OK, `/login` через Caddy и через HTTPS — HTTP 200. Новый inference-запрос не выполнялся; пользовательские проекты и квота ChatGPT в проверках не использовались.

Image IDs: manager/platform — `sha256:22084ebccaf564e1d321ee0aee9cb04c510aa8e2d237608309a71ea3095821c5`, web — `sha256:4581be77a78d4167994b7a2cc027f6b7c84c1499ba33c3c0963fa44debcb07ee`.

Зашифрованная резервная копия: `/srv/smaartex-code/backups/20261009T125602Z.tar.gpg`; контрольная сумма проверена. Прежние образы помечены `pre-context-window-20261009T125602Z`, manifest — `/srv/smaartex-code/backups/context-window-20261009T125602Z/release.json`. Порядок отката: [docs/context-usage.md](docs/context-usage.md). Evidence: [tests/context-usage-deployment-evidence.json](tests/context-usage-deployment-evidence.json).


## Публичный домен и HTTPS — 9 октября 2026

- Через плагин Cloudflare созданы DNS-only A-записи `code.smaartex.com` и `*.preview.smaartex.com` на `178.162.252.7`.
- Выпущены оба сертификата Let’s Encrypt, срок текущей выдачи — до 7 января 2027. Caddy 2.11.7 + модуль Cloudflare v0.2.4 продлевает их через DNS-01 с отдельным токеном владельца. Токен root-only, не хранится в Git/`.env`.
- `PUBLIC_HTTPS=1` подключает публичный Compose overlay; настроены HTTPS/WSS/CSP, UUID preview hosts, Secure cookies и редирект HTTP → HTTPS. Постоянные каталоги Caddy включены в backup/extract/restore.
- Проверены `/login` 200, `/healthz` 200, редирект 308, закрытый `/internal/*` 404, TLS основного и wildcard адресов, вход/выход, cookie/Origin/CSRF, WSS upgrade 101 и отказы 401/403/404, запрет preview без авторизации. После restart Caddy сертификаты и HTTPS сохранены; control-plane healthy.
- Все три теста backup extractor прошли, включая TLS state с правами 0600 и отказ постороннего пути. Полный restore production-данных в рамках подключения домена не выполнялся.
- Проверка WSS использовала временные user/workspace записи, удалённые после теста; рабочие контейнеры и inference не запускались. Настоящий терминальный вывод и HMR пользовательского проекта отдельно не проверялись. Запросы HTTP/TLS выполнялись с VPS по публичным именам; независимая проверка через web-инструмент была недоступна.
- Исходный image ID control-plane/preview отсутствовал в Docker storage. Их текущая read-only rootfs сохранена без содержимого секретных mounts, импортирована как `smaartex-platform:public-runtime-20261009` и закреплена через `PUBLIC_CONTROL_IMAGE`/`PUBLIC_PREVIEW_IMAGE`. Эти pins нужно обновить при следующем согласованном выпуске platform image.
- Снимок до переключения и зашифрованное TLS-состояние: `/srv/smaartex-code/backups/public-https-20261009T125857Z`. Полная конфигурация, обслуживание, перенос и откат: [docs/public-https.md](docs/public-https.md).

Обязательных действий для обычного входа не осталось: открыть https://code.smaartex.com и войти с прежними учётными данными. Для нового ChatGPT OAuth consent по-прежнему нужен SSH forward 1455.

## Лимит активных сред — 9 октября 2026

Общий лимит увеличен с двух до четырёх в действующем `infra/.env`, Compose defaults и `.env.example`. Применены только настройки `workspace-manager` и `control-plane`, с прежними image IDs и без пересборки. Перед перезапуском проверено отсутствие активных Codex turns. Manager `/health` и environment обоих контейнеров подтвердили значение 4; control-plane healthy, публичный `/healthz` отвечает 200.

Проект AllInfoEx (`e73c77fa-429c-48e3-a6d8-bf2d5aae5b49`), первая среда своего владельца, успешно запущен третьей активной средой. Статус синхронизирован в БД, старт записан в audit log с источником `workspace-limit-maintenance`. ID и StartedAt прежних четырёх workspace-контейнеров сохранены. Проверена одновременная работа трёх сред; четыре одновременные тяжёлые сборки не проверялись.

Прежняя конфигурация и результаты проверки сохранены в `/srv/smaartex-code/backups/workspace-limit-20261009T161654Z/`, включая `release.json`. Для отката лимита восстановите `infra/.env` из этого каталога и выполните `scripts/compose.sh up -d --no-deps --no-build workspace-manager control-plane` при отсутствии активных Codex turns.
# Фиксированные роли Astra/Luna и архивирование — 10 октября 2026

Production rollout завершён 10 октября. Перед миграцией новые ходы и transfer jobs были остановлены, активных root/child turns не оставалось. Сделаны два согласованных набора rollback images/manifests; encrypted pre-migration backup `20261010T101821Z.tar.gpg` проверен checksum и восстановлением в отдельную временную БД. После rollout создан post-release backup `20261010T112122Z.tar.gpg` (SHA-256 `0f2dc48e1cb3dd9126d5c48e03f1f8939662f70944d6b842fbc797d4c6abedf6`), успешно прошёл `restore.sh --verify-only`; live DB не менялась. Секретов, transcript или project source evidence в репозитории нет.

Применены миграции `004_fixed_roles_archive.sql` и `005_archive_transfers.sql`: 12 существующих бесед переведены в read-only archive, 0 старых незаблокированных сессий осталось, истории и связи сохранены. После чистки временных smoke fixtures сохранены все 5 production workspace-записей; временных smoke-профилей и workspace осталось 0. Все 5 workspace records используют pinned Codex `0.161.0` image `smaartex-workspace:0.161.0-f18bf9da661b` (policy hash `f18bf9da661b`). Root закреплён на `gpt-6-astra` medium, workers на `gpt-6-luna` medium с `fork_turns=none`; effective config показывает окно 500000 и auto-compact limit 400000. Автоуплотнение не запускалось искусственным prompt.

Реальные изолированные smokes прошли: обычный root ответ Astra; `/plan` с настоящим нативным Luna child и project mount `ro`; выполнение простого marker-примера Luna и отдельная проверка вторым Luna; архивный перенос synthetic-only беседы через summary child в новый Astra root; чтение старого архива и отказ его resume/turn; retry того же request ID возвращает ту же новую беседу; hidden prep thread отсутствует в архивном UI/API. Ни один root не вызывал project tools. Отдельный implicit-plan smoke без просьбы пользователя о wrapper подтвердил сохранение плана и read-only mount. Archive harness первоначально искал результат только в `item.text`, тогда как реальный ответ был в `item.content[]`; полный harness после исправления accessor повторно не запускался. Тот же завершённый перенос отдельно проверен авторизованными HTTP assertions нового треда и списка архивов; все они прошли. Детали без приватного содержимого: [fixed-roles-production-evidence.json](tests/fixed-roles-production-evidence.json).

Текущие systemd services активны, unit включён на автозапуск, `scripts/healthcheck.sh` завершился успешно. На финальной проверке одна существовавшая до smoke рабочая среда была запущена без активного хода; она сохранена. Все временные smoke-учётные записи, workspace, containers, networks, artifact files и test directories очищены. Откат схемы выполняется только совместным восстановлением pre-migration backup, manager registry/Codex histories и прежних image IDs; post-release backup предназначен для возврата к мигрированному состоянию. Полная процедура указана в [OPERATIONS.md](OPERATIONS.md).

Ограничения: per-child broker allowlist для summary worker нативным Codex не поддерживается; подготовка ограничена задачей child и read-only project mount. Конфигурация compaction проверена, но сам threshold не активировали искусственной нагрузкой. Выпуск завершён без push.

## Исправление archive-summary transfer — 10 октября 2026

После обращения о неудачном продолжении архива read-only диагностика подтвердила, что `.cache` и `.cache/smaartex` в agent HOME были созданы как `root:root 0700`, при этом child работает под UID 1000. Он не мог пройти к private summary artifact; старый UI поэтому показывал только общую ошибку. Исправление component-wise и FD-anchored: менеджер исправляет только `.cache`, `.cache/smaartex`, `.cache/smaartex/archive-summary` до UID/GID 1000 и 0700, отказывает на symlink/non-directory и проверяет чтение как UID 1000 до inference. Существующие содержимое и cache-файлы не проходят рекурсивный chown/chmod.

Отдельная проверка synthetic archive transfer обнаружила, что native V2 child правильно придерживается фиксированной обычной роли Luna, но та не задавала archive-summary exception. Управляемый `subagent_developer_instructions` и внутренний prep prompt теперь согласованы: при private archive manifest child читает только указанные artifacts и возвращает строго собственный `<archive_summary>`; обычный проектный отчёт, модели и tool allowlists не менялись. Строгая проверка child-owned tagged summary осталась включена.

Перед изменениями сохранены root-only rollback manifests и зашифрованные backups. `20261010T130632Z.tar.gpg` checksum `c5cf80772550e86f03ef6d8927d55aaa365762d1990462a40172cb0c66279552`; isolated restore verification прошёл без изменения live DB. Перед развёртыванием узкого operator retry control-plane сделан backup `20261010T132301Z.tar.gpg`, checksum `61f2eb5b86c7b7aa2eefa27247e091d77b65f574934dfce6a476d050add8ee48`, также успешно проверенный через isolated restore. После успешного retry, cleanup fixtures и итоговой health-проверки создан final post-release backup `20261010T133130Z.tar.gpg`, checksum `a9245c1aca85f733743918c8a21e20dd986cafba93674994851289b2183479b4`; его isolated restore verification прошёл, live DB не менялась. Codex остался на pinned `0.161.0`; policy hash `8cb0591913f7`. Control-plane и workspace-manager образы обновлены, после restart HTTPS health прошёл; migration `006_archive_transfer_diagnostics.sql` добавляет только allowlisted failure stage/code, без пользовательского текста.

Live isolated validation использовала реальный Astra root и native Luna child. Same-request synthetic retry сохранил existing hidden destination и завершился с Luna `gpt-6-luna` medium, tagged child-owned summary, принятым summary handoff, видимой новой Astra-сессией в `planning=false`, без project calls у root и без оставшихся artifact-файлов. Для exact failed archived transfer, о котором сообщал пользователь, локальный one-shot operator retry использовал тот же request ID и существующее destination: status `completed`, source остался archived, destination стал видимым, summary request принят, prep turn завершён и скрыт; child transcript подтвердил `gpt-6-luna` medium, tagged summary и чтение artifact. Пользовательское содержимое, prompt и transcript в evidence не записаны. Operator route доступен только с loopback raw socket и manager service key; failed→queued CAS и hashed `actor=operator` audit атомарны, queued retry повторно запускает тот же worker.

Проверки после финального кода: targeted archive/operator/artifact/workflow tests `24/24`, `npm test` `42/42`, `npm run test:runtime` `3/3`, `npm run test:workflow` `42/42` плюс chat-state `6/6`, root/web typecheck passed, pinned candidate lifecycle `2/2`, candidate model catalog audit для Astra/Luna passed, `git diff --check` clean. Проверка operator route без service key на loopback вернула 404. Нативная архивная history не возобновлялась. После live tests удалены 4 одноразовых workflow-check профиля и 15 созданных ими workspace/containers/networks/artifact directories; исходные 5 workspace records и 12 старых read-only архивов сохранены. Менеджерские tombstones оставлены, чтобы ранее выделенные allocator slots не переиспользовались. Детали без transcript/source: [archive artifact retry evidence](tests/archive-artifact-retry-production-evidence.json).

Ограничения остаются прежними: native Codex не предоставляет per-child broker-enforced read allowlist, поэтому summary-child scope дополнительно ограничен инструкцией и RO project mount. Context window 500000 и auto-compact threshold 400000 проверены по effective config; искусственно threshold не запускался.
