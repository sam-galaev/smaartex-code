> Актуализация 2026-10-10: root фиксирован на GPT-6 Astra medium, исполнители и summary children — GPT-6 Luna medium. Пользователь переключает planning boolean; прежние беседы доступны только в read-only архиве. Code Mode, локальные субагенты и веб-поиск разрешены; память ChatGPT, Apps/Plugins/MCP и browser/computer use остаются выключены. Обновления Codex — понедельник 03:00–05:00 по IANA-зоне владельца, только для свободных сред; rollout/rollback описаны в OPERATIONS.md.

# SPEC.md — Smaartex Code: собственная браузерная среда для vibe coding на Codex

> **Назначение:** исходное техническое задание для VPS **Ubuntu 26.04 LTS x86_64** и актуальные требования к установленному продукту. Разделы первоначального исследования и этапов установки сохранены как история; они не означают, что работа ещё не выполнена.
>
> **Дата актуализации:** 2026-10-08. **Статус:** рабочий цикл из § 7.4, § 12.2 и § 13–15 реализован. Фактическое состояние и границы проведённых проверок — в [DEPLOYMENT_REPORT.md](DEPLOYMENT_REPORT.md), эксплуатация — в [OPERATIONS.md](OPERATIONS.md).
>
> **Ключевой принцип:** один владелец ChatGPT-аккаунта и единая авторизация **Sign in with ChatGPT**, но отдельные среды, файлы, Codex-сессии и Git/GitHub-авторизации для каждого внутреннего пользователя/проекта. В Codex на VPS — **нулевой личный контекст ChatGPT**, никакие аккаунтные воспоминания, инструкции, подключённые Apps/Plugins или внешние инструменты. **CloudCLI не использовать. OpenAI API-key billing не использовать.**

---

## 0. Инструкция Codex, выполняющему это ТЗ

Ты — ведущий full-stack/DevOps/security-инженер. Работай непосредственно на чистом VPS Ubuntu 26.04 LTS (amd64). Цель — создать **работающий self-hosted продукт**, а не только макет интерфейса, пустые сервисы или проектную документацию.

1. Сначала исследуй VPS, версии ПО и актуальные официальные протоколы. Не исполняй команды из ТЗ вслепую, если версия Codex или OpenAI OAuth-протокол изменилась.
2. Реализуй систему поэтапно, **проводя проверку работающей интеграции ChatGPT OAuth + Codex app-server до создания большого UI** (см. «Критический этап 0»). Это снимает главный интеграционный риск.
3. Делай практичные технологические выборы сам. Не спрашивай владельца о мелочах: используй безопасные значения по умолчанию, создай `.env.example`, документируй принятое решение.
4. Не проси и не используй `OPENAI_API_KEY`, `sk-...` или платную API-аутентификацию. Если схема работы по ChatGPT-плану технически недоступна — **не подменяй её платным API**. Запиши блокер и продолжай не зависящие от неё части.
5. Создай проект в `/opt/smaartex-code`, данные в `/srv/smaartex-code`; подготовь `docker compose`, миграции БД, скрипты администрирования и отчёт о развёртывании.
6. Не называй тест «пройденным», если он не запускался. Для настоящего OAuth-входа и подключения GitHub нужен интерактивный шаг владельца; до него можно закончить инфраструктуру и интеграционные тесты с безопасными заглушками.
7. В конце создай `DEPLOYMENT_REPORT.md` с URL, версиями, командами запуска/перезапуска, состоянием DNS/TLS, перечнем успешно пройденных тестов, блокерами и следующим обязательным действием пользователя. **Не включай секреты.**
8. **Не используй один личный ChatGPT-план для запросов разных реальных людей**. Эта установка спроектирована для **одного владельца**, который использует несколько собственных внутренних идентичностей и изолированных сред. Для реального многопользовательского образовательного сервиса понадобится отдельная разрешённая модель лицензирования/авторизации.

### Что является обязательным

- Полноценный браузерный интерфейс для **vibe coding (вайб-кодинга)**: вход, список проектов, дерево файлов, редактор Monaco, терминал xterm.js, Codex-чат, список сессий, preview (когда создаётся веб-приложение).
- Один **центральный** ChatGPT OAuth-сеанс: инициировать Sign in with Device Code, если доступность подтверждена; затем централизованно обновлять credentials.
- **Отдельный `CODEX_HOME` на каждый workspace**, отдельный процесс `codex app-server`, независимые threads/history; пустой локальный профиль и жёсткий запрет личных ChatGPT memory/custom instructions, Apps/Plugins/MCP, hooks, browser/computer use и фоновых воспоминаний — см. § 6A.
- Независимые Git/GitHub identities и credentials **на каждого внутреннего пользователя**, возможность `git commit`, `git push`, `gh pr create`.
- Docker-изоляция рабочих каталогов и процессов, отдельные ресурсы/лимиты, отсутствие Docker socket внутри user/agent containers.
- Постоянное хранение файлов и чатов при остановке контейнера, перезапуске сервисов или reboot VPS.
- Защищённый HTTPS при наличии домена; если домен не задан — безопасный доступ через SSH-туннель, **никакого публичного HTTP с логином**.
- Админский интерфейс статуса ChatGPT, пользователей, воркспейсов, логов и health.

### Чего не делать в v1

- Не использовать CloudCLI, не форкать его.
- Не писать свой LLM-agent loop: использовать **официальный `codex app-server`**.
- Не создавать полноценный аналог VS Code Extension Marketplace.
- Не запускать Kubernetes и распределённый кластер в первом релизе.
- Не обещать 50 одновременно активных workspaces на VPS неизвестного размера; 50 — целевое число **зарегистрированных** сред с автопаузой.
- Не обходить ограничения лицензии, плановых квот или ограничения OpenAI, не имитировать разные ChatGPT-аккаунты для умножения лимитов.

---

## 1. Продукт и пользовательские сценарии

### 1.1 Цель

Создать личную браузерную среду для **vibe coding / вайб-кодинга** с помощью Codex: формулировать задачи естественным языком, генерировать и изменять код, запускать команды, тестировать приложения, управлять Git и итеративно развивать проекты любого поддерживаемого типа. **Веб-разработка — только один из сценариев, а не ограничение продукта.** На одном VPS можно создавать внутренние аккаунты и проекты, переключаться между ними без смешивания файлов, истории AI-чатов, GitHub-авторизаций и процессов разработки.

**Общее:** ChatGPT-аккаунт владельца, плановые лимиты, центральный OAuth-broker, инфраструктура VPS.

**Изолировано:** логин приложения, список workspace, директории проектов, `HOME`/`CODEX_HOME`, terminal, GitHub login и Git identity, Codex threads, предпросмотр, локальные project instructions и настройки Codex. **Никогда не импортируется:** личная память ChatGPT, глобальные пользовательские инструкции ChatGPT, account Apps/Plugins, личные MCP connections, глобальные Codex-AGENTS.md/skills/hooks с MacBook.

### 1.2 Сценарий

1. Администратор открывает `https://code.example.com`, входит по логину и паролю.
2. Через админку один раз подключает ChatGPT, подтверждая Device Code в браузере своего Mac/телефона.
3. Создаёт внутреннюю identity `project-a`, `project-b` и т. д. (каждая identity принадлежит одному владельцу продукта).
4. Входит как `project-a`, создаёт workspace **Portfolio**, запускает Codex, пишет запрос, Codex меняет исходники, запускает dev-server, показывает результат через preview.
5. Подключает GitHub A через `gh auth login`, делает commit/push/PR.
6. Переключается на `project-b`: видит только свои проекты и Codex-сессии, подключает GitHub B.
7. Проходит несколько дней, возвращается в A — все файлы, история, ветки и Git credentials сохранились.
8. Все AI-вызовы учитываются в **едином доступном лимите** ChatGPT-плана. У внутренних identities нет собственных новых лимитов ChatGPT.

### 1.3 Граница первой версии

Реализованы авторизация, workspace CRUD, жизненный цикл контейнера, файлы/Monaco, терминал, Codex streaming/resume, GitHub login, OAuth и безопасная инфраструктура. Рабочий цикл объединяет обсуждение, планирование, выполнение, diff с замечаниями, встроенное preview и Git-действия. Сессии меняют общую папку проекта напрямую: worktree, отдельные копии на задачу и кнопка «Принять изменения» не используются.

В текущую версию не входят доска задач, статистический раздел, пользовательское управление командами агентов, новые AI-провайдеры, публичная регистрация/тарифы, голос, MCP/плагины и браузерная автоматизация. Внутренние локальные субагенты Codex разрешены.

---

## 2. Самое важное: статус официальных интеграций и допустимые предположения

### 2.1 Что подтверждено официальной документацией

- OpenAI описывает **ChatGPT plan usage через Sign in with ChatGPT** для open-source/local apps и возможность передать OAuth access token в `codex app-server`. Это **не API-key billing**.
- Для такого app-server указаны `model_provider`, `base_url=https://api.openai.com/v1`, `env_key=ACCESS_TOKEN`, `wire_api=responses` и `supports_websockets=false`.
- В данном OAuth-пути запросы Responses должны использовать `store:false`, `stream:true`; локальные Codex threads можно сохранять и возобновлять.
- В `codex app-server` существует `account/login/start` с `type=chatgptDeviceCode` (это видно в актуальной кодовой базе Codex).
- `CODEX_HOME` задаёт местоположение локальной истории/индекса Codex; его разделение позволяет не смешивать threads.
- OAuth access tokens имеют короткий срок действия, refresh tokens ротируются; refresh выполняет **один владелец токена**, не N копий процесса.

### 2.2 Что нельзя считать заранее доказанным

**Нельзя автоматически считать, что нативный Device Code от Codex создаёт именно такое динамически зарегистрированное OAuth-приложение/разрешения, как в руководстве Sign in with ChatGPT для собственного open-source клиента.** Само наличие `chatgptDeviceCode` в app-server не доказывает, что возвращённая сессия подходит для всех режимов собственного OAuth-брокера.

**Нельзя считать проверенной** возможность раздать один OAuth сеанс на десятки `codex app-server` одновременно через самодельный HTTP-proxy только потому, что каждый app-server умеет `env_key`. Нужен практический проверочный тест с двумя независимыми workspace и обновлением токена.

**Нельзя обещать полную изоляцию только потому, что в UI не показаны другие чаты:** изоляция обеспечивается отдельным `CODEX_HOME`, файловыми томами, контейнерами и серверной авторизацией.

### 2.3 Лицензионные рамки

Руководство OpenAI про ChatGPT-plan OAuth адресовано open-source/local applications; для платного/хостируемого стороннего сервиса требуется отдельное согласование. Эта спецификация касается **личного self-hosted VPS одного владельца**. Включение настоящих учеников или сторонних пользователей в общий AI-аккаунт потребует пересмотра схемы. Нельзя обещать, что десятки параллельных сред получат отдельную вычислительную квоту.

---

## 3. Критический этап 0 — проверка ChatGPT OAuth и Codex на VPS

**Выполнить первым. Остальные этапы можно проектировать параллельно, но не объявлять завершённым продукт без этого smoke test.**

### 3.1 Проверка окружения

На VPS:

```bash
cat /etc/os-release
uname -m
free -h
df -h
```

Установить/проверить Codex с официального канала, зафиксировать версию. Убедиться, что `codex app-server` запускается и его JSON-RPC протокол соответствует текущей документации.

### 3.2 Device Code эксперимент

В **выделенном защищённом** тестовом `CODEX_HOME` (никогда не в директории workspace) запустить app-server и запросить:

```json
{"jsonrpc":"2.0","id":1,"method":"account/login/start","params":{"type":"chatgptDeviceCode"}}
```

Точная форма обёртки JSON-RPC может зависеть от версии; использовать **реальную сгенерированную схему** из текущего Codex. Зафиксировать `verificationUrl`, `userCode`, `loginId`; **показывать код только в авторизованной админке/терминале владельца**. Дождаться успешного подтверждения владельцем.

Проверить без публикации секретов:

- OAuth identity и scope действительно предназначены для требуемого ChatGPT-plan Responses, а не для несовместимого внутреннего transport.
- Кодекс успешно делает **один реальный inference turn** через подписку без `OPENAI_API_KEY`.
- Есть документированный и безопасный способ получить/хранить/обновлять необходимую credential-сессию в центральном auth-сервисе, не копируя `auth.json` в рабочие среды.
- Плановые ошибки/квоты трактуются корректно.

### 3.3 Запасной официальный путь, не переходя на API-key

Если Device Code не подходит **именно для собственного приложения**, использовать зарегистрированный Sign in with ChatGPT OAuth (dynamic-agent client) по официальному руководству. Для удалённого VPS локальный `127.0.0.1` callback на Mac не ведёт к VPS: завершить официальный OAuth на локальном устройстве, **защищённо перенести credential record** на VPS по SSH, а дальнейший refresh поручить VPS. Сохранить стабильный `ext_agent_host_id` данного VPS.

**Не симулировать браузерные cookies, не скрейпить ChatGPT backend и не копировать чужие токены/неизвестные форматы без проверки.**

### 3.4 Проверка двух инстансов

Создать два временных разных `CODEX_HOME`; запустить два отдельных `codex app-server`, сделать по успешному turn, проверить:

- обе среды работают через одну авторизованную ChatGPT identity и общий план;
- thread A не виден app-server B и наоборот;
- обе среды продолжают работу после корректного refresh/restart;
- токен не доступен пользовательскому терминалу;
- нет API-key fallback.

### 3.5 Go / No-go

Если этап 0 **не подтверждён**, в `DEPLOYMENT_REPORT.md` честно указать **BLOCKED: ChatGPT OAuth integration** и точную причину. Можно продолжить UI/контейнеры с mock-агентом, но **нельзя объявить живую AI-систему готовой**.

---

## 4. Архитектура компонентов

```text
                           INTERNET
                              |
                         HTTPS / Caddy
                              |
                +-------------+-------------+
                |                           |
           Web frontend                Preview Gateway
                |                           |
                v                           v
          Control Plane --------> Workspace Manager
                |                           |
                +------ PostgreSQL          +---- Docker API (только manager)
                |                           |
                v                           v
          OpenAI Auth Broker          Workspaces (N)
          + Credential Vault         +----------------------------+
          + Token Refresh            | workspace A                |
          + Inference Proxy <--------| Agent container: app-server |
                |                    | CODEX_HOME A               |
                v                    | shared project volume      |
          api.openai.com             | Shell container: terminal |
                                     | own Git/gh credentials     |
                                     +----------------------------+
                                              ... workspace B etc.
```

### 4.1 Конкретные технологии

| Подсистема | Рекомендуемый выбор |
|---|---|
| Frontend | Next.js, React, TypeScript |
| Редактор | Monaco Editor |
| Терминал | xterm.js + контролируемый Docker exec/PTY через backend |
| Backend API/WebSockets | Node.js LTS, TypeScript, Fastify, `ws` |
| БД | PostgreSQL, Drizzle ORM или Prisma |
| Аутентификация приложения | Сессионные HttpOnly cookies + Argon2id |
| Coding agent | официальный `codex app-server` через stdio JSON-RPC |
| OAuth | собственный центральный SIWC Auth Broker, Device Code-first с обязательной проверкой |
| Контейнеры | Docker Engine, Docker Compose для platform-services |
| Периметр | Caddy HTTPS; optional wildcard preview domain |
| Git | git, GitHub CLI `gh`, OpenSSH client |
| Оркестрация | свой ограниченный workspace-manager; без Kubernetes |

Модули могут жить в одном monorepo и физически разворачиваться несколькими контейнерами. Не создавать много лишних микросервисов.

### 4.2 Почему два контейнера на workspace

**Shell container** — то, к чему имеет прямой доступ пользователь через терминал. Внутри Node/Python/git/gh/npm, проект и пользовательские Git credentials. **Нет** ChatGPT OAuth токенов и сети auth-broker.

**Agent container** — отдельный `codex app-server`, разделяет с Shell контейнером только workspace/project volume (и необходимые Git credentials). Его `CODEX_HOME` отдельный и постоянный. У него есть только ограниченный доступ к защищённому inference-proxy, но **нет** refresh token/реального ChatGPT access token.

Такой разнос защищает ChatGPT credentials от обычных команд пользователя. При этом Codex, выполняющий команды внутри agent container, может менять те же файлы, что отображает пользовательский редактор.

**Важно:** команды, выполняемые самим Codex в agent container, потенциально могут обращаться к тем сетевым адресам, которые доступны этому контейнеру. Не считать сетевое разделение абсолютным sandbox внутри одного контейнера. Proxy должен обеспечивать строгую allowlist и не предоставлять операции чтения токенов.

---

## 5. Проектные директории и постоянное хранение

```text
/opt/smaartex-code/                  # исходники и infra
  apps/web/
  apps/control-plane/
  services/auth-broker/
  services/workspace-manager/
  services/preview-gateway/
  packages/db/
  packages/shared/
  packages/codex-protocol/
  docker/workspace/Dockerfile
  infra/compose.yaml
  infra/Caddyfile
  infra/.env.example
  scripts/
  tests/
  docs/
  SPEC.md
  README.md
  DEPLOYMENT_REPORT.md

/srv/smaartex-code/                  # persistent state: НЕ коммитить в Git
  postgres/
  secrets/
    app/
    openai/
      host-id
      oauth-record
      bootstrap-codex-home/
  users/<user-uuid>/
    git/
      gitconfig
      gh/
      ssh/
  workspaces/<workspace-uuid>/
    project/
    shell-home/
    agent-home/
    codex-home/
  backups/
  logs/
```

- Секретные директории `0700`, файлы с ключами `0600`, владельцы — соответствующие технические аккаунты.
- Не монтировать `/srv/smaartex-code` целиком в shell/agent контейнер.
- Не использовать один общий `~/.codex` и не копировать центральный `auth.json`.
- Git/GitHub credentials хранятся **per internal user**, а файлы и Codex state — **per workspace**.
- При удалении workspace не удалять GitHub credentials его владельца.

---

## 6. ChatGPT OAuth Broker — детальное устройство

### 6.1 Функции

1. Device Code/bootstrap либо официальный SIWC OAuth import.
2. Хранение текущего безопасного credential record **только в одном месте**.
3. Централизованный, **сериализованный** refresh rotating tokens.
4. Ограниченный HTTP/SSE inference-proxy для Codex.
5. Статусы и ошибки для админки: `disconnected`, `connected`, `refreshing`, `reconnect_required`, `rate_limited`, `usage_limit`.
6. Безопасное отключение/переавторизация.

### 6.2 Credential storage

OAuth record может включать `client_id`, `access_token`, `refresh_token`, `id_token`, `expires_at`, `scope`, `issuer`, `audience` и `ext_agent_host_id` — только те поля, которые действительно выдаёт текущий поддерживаемый flow. Сохранять атомарно, лучше в шифрованном виде при наличии отдельного ключа. Если локальный encrypted storage невозможен, защищённые права и владение процесса обязательны.

Никогда не отдавать credentials через HTTP, WebSocket, UI, логи, health checks или файлы workspace.

### 6.3 Rotation

- Access token обычно действует около часа; refresh token около 30 дней и заменяется новым при обновлении — **ориентироваться на реальные `expires_in` и `earliest_refresh_at`**, а не на жёсткие таймеры.
- Раннее обновление с запасом.
- Один mutex + межпроцессная блокировка/lease; избегать параллельного refresh.
- При успехе **атомарно заменить оба токена** и метаданные; на временных ошибках — backoff.
- При `invalid_grant`, revoke или других терминальных ошибках — состояние `reconnect_required`, новые AI turns блокируются, файлы и sessions не удаляются.
- Не пытаться «чинить» refresh копированием старых `auth.json` между контейнерами.

### 6.4 Inference proxy

**Предпочтительная модель:** Codex app-server подключается к закрытому `http://auth-broker:<port>/v1` со **специальным несекретным placeholder credential**; broker удаляет входящий `Authorization`, подставляет актуальный настоящий OAuth Bearer только на исходящем HTTPS-запросе к OpenAI.

Разрешить только поддерживаемые для SIWC endpoints и методы, по состоянию на текущую документацию:

```text
GET  /v1/models
POST /v1/responses
```

Остальные маршруты возвращают `403/404`. Запретить абсолютные произвольные URLs, proxy CONNECT, произвольные host headers, redirects на непроверенные upstream.

Для Responses проверить/сохранять `store:false`, `stream:true`, правильно пробрасывать Server-Sent Events, cancellation, status/error/headers и request-id. Не буферизовать streaming response. Не передавать в upstream неподдерживаемые поля. Не использовать `chatgpt.com/backend-api`.

**Это экспериментальный связующий слой, а не гарантия официальной совместимости.** Потребуется подтвердить end-to-end. Если конфигурация proxy/provider несовместима с текущим Codex, не исправлять это обходными внутренними ChatGPT endpoints. Можно временно использовать прямой **официальный** `ACCESS_TOKEN`-вариант только внутри выделенного недоступного пользователю процесса в ходе теста, но до production необходимо устранить риск утечки из subprocess/environment.

### 6.5 Пример настройки Codex provider (проверить по установленной версии)

```bash
export LOCAL_BROKER_PLACEHOLDER='not-a-real-secret'
export CODEX_HOME=/home/dev/.codex

codex app-server --listen stdio:// \
  -c 'model_provider="smaartex_chatgpt"' \
  -c 'model_providers.smaartex_chatgpt.name="Smaartex ChatGPT Plan"' \
  -c 'model_providers.smaartex_chatgpt.base_url="http://auth-broker:8081/v1"' \
  -c 'model_providers.smaartex_chatgpt.env_key="LOCAL_BROKER_PLACEHOLDER"' \
  -c 'model_providers.smaartex_chatgpt.wire_api="responses"' \
  -c 'model_providers.smaartex_chatgpt.requires_openai_auth=false' \
  -c 'model_providers.smaartex_chatgpt.supports_websockets=false'
```

**Не считай этот пример проверенным до успешного smoke test.** В документации OpenAI прямой пример использует реальный `ACCESS_TOKEN` и `https://api.openai.com/v1`; собственный reverse proxy — дополнительная инженерная конструкция проекта, требующая тестирования.

### 6.6 Изоляция ChatGPT от GitHub

ChatGPT OAuth-брокер ничего не должен знать о GitHub access tokens. GitHub credentials принадлежат user-specific пространству и не должны передаваться в OpenAI inference proxy.

---

## 6A. Обязательный режим «Чистый Codex»: без личного контекста и интеграций ChatGPT

**Статус: BLOCKING, обязательный для каждого agent-container и каждого workspace; нельзя отключить это требование в пользовательском интерфейсе.**

### 6A.1 Что означает «полностью голый» Codex

На VPS ChatGPT-аккаунт используется **только как OAuth identity и источник разрешённой квоты Codex inference**. Ни один workspace, созданный в нашем веб-интерфейсе, не должен получать из личного ChatGPT-аккаунта владельца:

- сохранённые ChatGPT Memories или другие персональные воспоминания;
- глобальные Custom Instructions и настройки персонализации ChatGPT;
- сведения, извлечённые из личных ChatGPT conversations, проектов или файлов;
- подключённые ChatGPT Apps/Connectors/Plugins и их права;
- remote plugins и каталоги расширений;
- Gmail, Google Drive, Calendar, Notion и иные персональные подключения;
- личные MCP-серверы и OAuth-секреты интеграций;
- глобальные `AGENTS.md`, `AGENTS.override.md`, skills, hooks и конфигурации Codex с MacBook/основного компьютера;
- историю других workspaces или собственные глобальные memory/goals Codex.

**Единственный контекст, который должен получать Codex:** системные инструкции самой модели/Codex, текущий пользовательский prompt, видимые файлы и явно разрешённые инструкции **этого** локального проекта, а при `thread/resume` — история **только этого** Codex-thread, его явно запущенных локальных субагентов и результаты разрешённого веб-поиска. Внутренние системные/safety инструкции OpenAI не отключаются; слово «голый» относится к **личной памяти и сторонним интеграциям**, а не к системным защитам модели.

Официальная документация Sign in with ChatGPT заявляет, что выдача доступа к ChatGPT-плану **не предоставляет приложению доступ к ChatGPT conversations или иному account context**. Поэтому не нужно выключать личную память/плагины в ChatGPT Settings и тем самым ломать их на iPhone/MacBook. **Однако это не является гарантией о любой будущей серверной реализации**: проверять фактический набор инструментов и контекст после каждого обновления Codex/OAuth. Самостоятельно «удалять память аккаунта» нельзя и не требуется.

### 6A.2 Строгий runtime policy: что разрешено и запрещено

**Разрешено по умолчанию:** текстовое общение с Codex, reasoning/планирование, редактирование и генерация локального кода, чтение текущего project volume, terminal/shell commands внутри agent-container, сборка и тестирование, обычные `git`/`gh` операции **с отдельными GitHub credentials владельца workspace**, продолжение локального thread, Code Mode, локальные субагенты и веб-поиск через SIWC broker. Предпросмотр программы — отдельная функция **нашего браузерного UI**, не функция Codex Browser Use.

**Запрещено для Codex на VPS:** Apps/connectors, плагины всех типов, remote plugins, MCP/tool discovery, автоподключение навыков/интеграций, hooks, memories, persisted goals между сессиями, браузерная автоматизация и управление чужим браузером, Computer Use, Appshots, image generation, личные облачные контексты/файлы/переписки, любые инструменты вне явно заданного allowlist.

Не путать **отключение Browser Use** с полным выключением интернета внутри shell. Чтобы работал vibe coding, могут понадобиться npm/pnpm/pip, GitHub clone/push/PR и загрузка зависимостей. Эти сетевые операции разрешаются **отдельной ограниченной сетевой политикой** (по сервисам/доменам), а не включением ChatGPT Apps, Browser Use или внешних MCP. Нельзя объявлять такую среду физически offline: inference идёт в OpenAI, Git и package managers могут обращаться в интернет.

### 6A.3 Неизменяемые ограничения на уровне ОС/контейнера

В agent image создать защищённый `/etc/codex/requirements.toml`, принадлежащий root и недоступный для записи пользователю `dev`, Codex и проекту. При динамическом mount — bind **read-only** из доверенного пути хоста. Этот файл должен ограничивать возможности даже тогда, когда локальный пользователь или `.codex/config.toml` проекта пытается их снова включить.

**Ориентир для текущего Codex (перед установкой проверить точные ключи по документации/схеме той версии, которую реально pin'им):**

```toml
# /etc/codex/requirements.toml
# Административная граница. Файл только для чтения в agent-container.
allowed_web_search_modes = ["disabled", "cached", "live"]
allow_browser_and_computer_use = false
allow_appshots = false
allow_remote_control = false

[features]
apps = false
plugins = false
plugin_sharing = false
remote_plugin = false
memories = false
hooks = false
browser_use = false
browser_use_external = false
browser_use_full_cdp_access = false
in_app_browser = false
computer_use = false
multi_agent = true
default_mode_request_user_input = true
code_mode = true
code_mode_host = true
code_mode_only = true
goals = false
```

Проверить, что все названия действительно поддерживаются и эффективны в текущей установленной **Linux Codex app-server**, а не только в GUI-клиенте. Если какой-то ключ игнорируется либо недоступен как enforced requirement, добиться того же эффекта другим **проверенным** механизмом (отсутствие MCP registry, tool allowlist, изоляция credentials, network policy) и документировать его; нельзя молча игнорировать неизвестный ключ. При невозможности надёжно отключить путь к личному аккаунтному контексту — `BLOCKED: personal context isolation`.

### 6A.4 Пустой локальный Codex profile для каждого workspace

Создавать **новый** `CODEX_HOME` из чистого шаблона, не копировать туда ни MacBook `~/.codex`, ни временный bootstrap `CODEX_HOME` авторизации. Минимальный `config.toml` (в дополнение к принудительным requirements):

```toml
# <workspace>/codex-home/config.toml
# Model provider / base_url / broker authority задаётся сервером,
# не копируется из личного клиента владельца ChatGPT.
web_search = "live"
personality = "none"
developer_instructions = ""
model_context_window = 500000
model_auto_compact_token_limit = 400000

[features]
apps = false
plugins = false
plugin_sharing = false
remote_plugin = false
hooks = false
memories = false
goals = false
multi_agent = true
default_mode_request_user_input = true
code_mode = true
code_mode_host = true
code_mode_only = true
browser_use = false
browser_use_external = false
browser_use_full_cdp_access = false
in_app_browser = false
computer_use = false

[features.multi_agent_v2]
enabled = true
max_concurrent_threads_per_session = 4
wait_agent_enabled = true
expose_spawn_agent_model_overrides = true
subagent_developer_instructions = "You are the fixed project worker running gpt-6-luna with medium reasoning. Perform the delegated project research, edits, and verification. Follow the exact task and applicable project instructions. Do not spawn additional agents. Send the parent a concise report with actions, paths, checks, issues, and unfinished work; never send source, diffs, or raw logs."

[memories]
use_memories = false
generate_memories = false

[apps._default]
enabled = false
```

Параметры `model_provider`, `model_providers.*`, прочие transport-поля и sandbox settings добавить **серверно по § 6.5**, не перекрывая ограничения. Если в установленной версии `features` поддерживает дополнительные подходящие флаги (`image_generation`, `skill_search`, `skill_mcp_dependency_install`, `tool_suggest`, `skip_host_skill_discovery` и др.), отключать их **только после проверки актуальной схемы и эффекта**. Не применять устаревшие/неизвестные ключи вслепую.

**Memories отключаются на трёх уровнях:** `features.memories=false` (сама возможность), `memories.use_memories=false` (не вводить существующую память в контекст) и `memories.generate_memories=false` (не создавать новую). Codex **внутри текущего thread** сохраняет историю для продолжения работы — это **не** запрещённая межпроектная память, а нужная функция. Отключать сохранение Codex thread history нельзя: сломается `thread/resume`.

### 6A.5 Нет импортированных инструкций, skills, hooks, MCP

- **Никакого глобального `AGENTS.md`** ни в `/home/dev/`, ни в `/home/dev/.codex/`, ни в `/etc/codex/`, ни в parent directories проекта. Не импортировать `AGENTS.override.md`, developer prompts, system prompts или инструкции ChatGPT-аккаунта.
- Не монтировать в agent-container `~/.codex/skills`, `.agents/skills`, плагины, каталоги маркетплейсов или host-level MCP credentials. Не устанавливать сторонние skills/plugin packages в базовый образ.
- Не объявлять `mcp_servers` и не принимать MCP-конфигурацию через фронтенд. Проверять, что реально загруженных MCP servers **ноль**, в том числе через plugin-bundled MCP и project overrides.
- Не создавать и не загружать `hooks.json`, inline `[hooks]`, repo/plugin hooks или managed hooks. Проверять отсутствие реально зарегистрированных Codex lifecycle hooks. Обычные Git hooks в репозитории при необходимости рассматриваются отдельно: они не являются Codex hooks, но должны быть под контролем самого проекта.
- Не пересылать в `codex app-server` персональные системные/developer messages, ChatGPT profile, подсказки из прошлых workspace, аккаунтные instructions или личные документы. Root instructions задают Astra coordinator role; managed `subagent_developer_instructions` — отдельную Luna project-worker role. Эффективные значения проверяются перед ходом, а права записи обеспечивает Docker (§ 7.4). Допускаются технические инструкции адаптера имён локальных инструментов SIWC; они не содержат персонального контекста.
- В новых проектах никаких `AGENTS.md` по умолчанию. **Project-local `AGENTS.md`, `SPEC.md`, `roadmap.md` разрешены только если владелец данного проекта явно их создал/импортировал и включил.** При `git clone` уже существующего репозитория с `AGENTS.md`, `AGENTS.override.md`, `.codex/config.toml`, `.agents/skills`, MCP/plugins/hooks не запускать agent молча: показать предупреждение и потребовать явный review/opt-in или изолировать сторонние конфиги. Не удалять исходные файлы проекта без согласия.
- Любое применение project-local `AGENTS.md` относится **только к этому workspace** и не становится global policy других workspaces.

### 6A.6 Проверка фактической изоляции, а не только TOML-файла

Перед `thread/start` и после каждого обновления pinned Codex:

1. Прочитать **effective** configuration/features/runtime diagnostics app-server (`codex doctor`/debug RPC, если поддерживается). Не ограничиваться проверкой существования файлов.
2. Проверить список реально предложенных модели инструментов и доступных MCP/app/plugin registrations: отсутствуют неразрешённые remote tools, browser/computer use, hosted connectors, image generation и чужие credentials.
3. Проверить исходящий Responses payload: разрешены проверенные Codex local function/custom tools, Code Mode, локальные субагенты и Responses web search; **нет** `tool_search`, hosted MCP, чужих `instructions`, аккаунтного контекста, пользовательских profile fields. Не логировать целиком приватные prompts/данные.
4. Проверить что `CODEX_HOME`, `$HOME`, config, SQLite и session-файлы принадлежат только данному workspace; ни один персональный каталог MacBook/ChatGPT никогда не монтируется в VPS-container.
5. Негативным тестом создать локальный `.codex/config.toml` с `features.apps=true`, `features.plugins=true`, `features.memories=true` и неразрешёнными MCP; ограничения system requirements обязаны победить попытку ослабить политику либо запуск должен **fail closed**. Веб-поиск `live` разрешён и не является отрицательным случаем.
6. Проверить, что при запуске нового thread в workspace B нет ни памяти, ни session A, ни проектных инструкций A. Передачу `threadId` A из B отклонять на backend **до** вызова app-server.
7. Проверить, что изменения этого VPS-профиля **не меняют** память/Custom Instructions/плагины на iPhone, MacBook или в ChatGPT Settings владельца.
8. Если в новой версии Codex обнаружился любой незапрошенный инструмент/интеграция или способ прочитать персональный контекст — блокировать новые Codex turns и показывать администратору: `Privacy policy violation / unsupported Codex version`.

### 6A.7 Допустимые исключения и честные границы

- OAuth-подписка не даёт проекту права читать личные ChatGPT memories/conversations; однако **нельзя обещать невозможное**: наша конфигурация не отключает системные правила OpenAI, базовые знания модели и настройки/ограничения сервиса, применяемые на стороне OpenAI.
- Проектно-локальный контекст (исходный код, `SPEC.md`, явно одобренный `AGENTS.md`, текущий thread) разрешён. Он не должен автоматически превращаться в глобальную память для следующего проекта.
- При явной вставке пользователем личных данных в prompt/файл система не может предотвратить их использование в **этом** thread — это сознательно предоставленный вход, а не утечка из аккаунтной памяти.
- GitHub подключается **локально через `git`/`gh`** и индивидуальные GitHub credentials. Не использовать GitHub ChatGPT plugin/MCP/connector даже для PR или push.
- Функции веб-просмотра созданного проекта в нашей UI-панели Preview остаются: это не Codex Browser Use/Computer Use и не доступ к браузеру пользователя.

**Definition of Done:** каждый новый workspace стартует как «чистый Codex» только с локальным проектом и собственным thread. Дополнительные ChatGPT account capabilities недоступны, а восстановление локального thread по `thread/resume` работает.

---

## 7. Codex app-server: RPC и жизненный цикл

Использовать актуальную официальную схему Codex app-server, сгенерированные типы/SDK если доступны. Не импровизировать формат JSON-RPC.

Важные события/запросы (верифицировать названия и поля в установленной версии):

```text
initialize → initialized
thread/start → сохраняем thread.id
thread/list / thread/read → список/содержимое только собственного CODEX_HOME
turn/start → Codex работает со своим project mount
item/agentMessage/delta → stream текста
turn/completed → проверять статус turn, а не просто факт события
thread/resume → открыть сохранённую сессию
turn/interrupt / cancellation → остановить работу
```

### 7.1 Один app-server на workspace

- Процесс запускается **с рабочей директорией конкретного project**.
- У него свой `CODEX_HOME=/home/dev/.codex`, привязанный к `/srv/smaartex-code/workspaces/<id>/codex-home`.
- Его stdio/JSON-RPC видно только backend bridge. Браузер никогда не общается напрямую с Codex process.
- Backend сохраняет только связь `workspace_id ↔ codex_thread_id`, название и timestamps. Саму историю хранит Codex.
- После перезапуска процесса использовать `thread/resume` и тот же `CODEX_HOME`.
- Список моделей строить по актуальному `model/list` либо по account-specific `GET /v1/models`. Кэшированный каталог не считать проверкой entitlement: проверяется реальным turn.

### 7.2 Правила выполнения команд Codex

Codex запускает инструменты **в agent container**, не на VPS-хосте и не в control-plane. При `planning=true` project и agent Git mounts доступны только для чтения; при следующем ходу `planning=false` Luna может править проект (§ 7.4). Astra root технически ограничен broker вопросами, планом, web search и управлением Luna children. Никакого Docker socket, привилегий хоста или доступа к чужим volume.

Отключить утечку sensitive environment в tool shells (например, через Codex `shell_environment_policy` и минимальный набор переменных). Но **считать главным барьером отсутствие реальных ChatGPT токенов в контейнере вообще**, а не фильтр environment.

---

### 7.3 Автоматический каталог и обновления

Каталог `model/list` читать со всеми страницами и проверять `gpt-6-astra` и `gpt-6-luna`, обе с reasoning `medium`. Модель root/worker назначается сервером; fallback, клиентский выбор и прежние поля `model`/`effort` запрещены. Ошибка доступности или entitlement отображается без автоматической замены.

Code Mode и локальная делегация работают внутри своей среды: четыре суммарных thread slots (родитель и до трёх субагентов), глубина один. Веб-поиск — документированный Responses tool через текущую SIWC-авторизацию. Техническая адаптация plaintext collaboration calls и их истории в broker допустима; hosted orchestration, личные интеграции и API-key fallback не включаются.

Стабильные версии Codex проверять и применять автоматически по понедельникам 03:00–05:00 в IANA-зоне владельца каждой среды. Пояс определить браузером и дать ручную настройку; при неизвестном поясе применение отложить. Проверять целостность пакета, протокол, политику инструментов и восстановление истории до публикации кандидата. Использовать immutable image ID и отдельную версию каждой среды. Занятые среды не прерывать; повторять внутри окна, затем переносить на следующий понедельник. Shell-контейнер не пересоздавать, остановленные среды не запускать для пользователя. Сохранять snapshot и журнал автоматического отката, восстанавливать незавершённое переключение до приёма новых запросов. Версии, причины переноса и следующее окно показывать в админке.

### 7.4 Фиксированные роли, planning и восстановление состояния

У браузера есть только сохраняемое `planning:boolean`, по умолчанию `false`. Кнопка «Планирование» и точная команда `/plan` переключают его без model call. Изменение во время хода действует со следующего хода. Planning maps to native Plan collaboration mode and a Docker read-only mount for the project and agent Git credentials. «Выполнить план» выключает planning и отправляет сохранённый план на реализацию в той же беседе.

Новый root session всегда запускается как `gpt-6-astra` с reasoning `medium`. Любое исследование проекта, изменение файлов и проверки выполняет внутренний child `gpt-6-luna`, `medium`, `fork_turns="none"`. Если одна из моделей или reasoning отсутствует в фактическом catalog, backend fail-closed и не выбирает замену. Браузер не передаёт model, reasoning effort или прежний `mode`; API возвращает понятную ошибку на такие поля.

Root Astra только обсуждает, планирует, задаёт вопросы, координирует Luna и оценивает его краткие отчёты. Он не читает проектные файлы/diff, не запускает команды и не пишет project code. Проектные `AGENTS.md` не загружаются автоматически в root. Broker повторно проверяет tools и исторические вызовы перед upstream, а полный streaming tool response буферизует до `response.completed`: Astra может управлять своими Luna children, но `spawn_agent` допускает только exact Luna/medium/fork none; любая project tool root call блокируется до runtime. Luna не может создавать sibling agents. На failed, incomplete, oversized либо незавершённом tool response broker не выдаёт buffered calls.

Pinned Codex 0.161.0 наследует developer instructions root к V2 children даже при fork none. Конфигурация `features.multi_agent_v2.subagent_developer_instructions` заменяет их инструкцией проектного Luna worker; `CodexBridge.audit()` проверяет эффективное значение через `config/read` и feature flags перед каждым ходом. Источник: [`child_config.rs`](https://github.com/openai/codex/blob/rust-v0.161.0/codex-rs/core/src/agent/child_config.rs) и [`feature_configs.rs`](https://github.com/openai/codex/blob/rust-v0.161.0/codex-rs/features/src/feature_configs.rs).

Managed Codex config задаёт `model_context_window=500000` и `model_auto_compact_token_limit=400000`; audit не допускает override этих effective значений. Token indicator берёт реальные `thread/tokenUsage/updated` события по native thread ID и не суммирует детей с root. Сохранённые старые measurements очищаются при старте bridge под новой policy.

Все беседы, существовавшие до fixed-role rollout, остаются read-only архивами с сохранёнными историями, планами, черновиками и метаданными. Старый native thread читается через `thread/read` без `thread/resume`; его turn/resume запрещены API. Архивное продолжение использует requestId, durable status, retry и idempotent new-thread/message handling. Server готовит только пользовательские, assistant и plan текстовые записи без tool output/logs в короткоживущие артефакты вне `/workspace`; большой архив раскладывается на части и Luna просит сворачивать их небольшими последовательными batches в компактный summary. Новая сессия Astra остаётся planning/RO во время подготовки, просит Luna child прочитать только его private manifest и artifacts, затем автоматически получает summary как первое видимое сообщение со ссылкой на старый archive. Astra подтверждает, что summary получен, и ждёт задания; planning устанавливается `false`.

Codex не даёт broker per-child tool allowlist для отдельной summary задачи: summary Luna имеет общий проектный child tool surface, но получает явную задачу не читать проект и Docker mount остаётся `ro`. Это instruction boundary для других чтений, а не техническая блокировка project reads. Старый архив никогда не запускается ради summary. Прерывания процесса восстанавливаются как retryable transfer state; artifacts удаляются после результата/ошибки и очищаются после TTL.

`thread/plan/updated`, `plan` и `<proposed_plan>` продолжают сохранять plan state. WebSocket сохраняет `sequence`/`epoch`, root/child event ownership и вопросы при browser reconnect; UI показывает только root context usage. Активный root плюс children блокируют вторую задачу, а requestId предотвращает повтор turn. Project Shell/редактор и явные Git actions остаются пользовательскими средствами, не частью planning mount.
---

## 8. Пользователи и авторизация приложения

`User` — **внутренний технический профиль одного владельца**, не отдельный ChatGPT-account.

Модель:

```text
users(id UUID, username UNIQUE, password_hash, role, disabled, created_at, updated_at)
user_sessions(id, user_id, expires_at, last_seen_at)
```

- Только админ создаёт новые профили.
- Argon2id, обязательная сложность пароля, ограничение попыток входа, CSRF-защита, secure HttpOnly host-only cookies, session invalidation при logout.
- Не складывать identity в URL-параметр авторизации.
- Пользовательские роли: `admin`, `user`.
- Каждый HTTP-endpoint и каждый WebSocket upgrade проверяет authenticated session и ownership workspace.
- Админ владеет центральным ChatGPT подключением, обыкновенный user его состояние менять не может.
- Уместно добавить подтверждение/2FA для администратора после MVP.

### 8.1 Проверки прав

Нельзя передавать `container_name`, host filesystem path или raw Docker ID со стороны браузера. На API принимается только UUID workspace, по БД вычисляется владелец, затем сервер сам определяет контейнер/volume/path.

`workspace B` не отображается и не доступен через подмену UUID, загрузку файла, WebSocket терминала, Codex RPC, preview, историю или Git.

---

## 9. Git/GitHub — полностью независимый вход

Для каждого внутреннего `user_id` хранить:

```text
/srv/smaartex-code/users/<user-id>/git/gitconfig
/srv/smaartex-code/users/<user-id>/git/gh/
/srv/smaartex-code/users/<user-id>/git/ssh/
```

Внутри shell-контейнера монтировать как соответствующие:

```text
/home/dev/.gitconfig
/home/dev/.config/gh
/home/dev/.ssh
```

Убедиться, что Git CLI использует ровно эти пути и сохраняет изменения при рестарте. Для разных users они разные. Для нескольких проектов одного user можно разделять проекты, но пользоваться одним его GitHub аккаунтом.

### 9.1 Онбординг GitHub

MVP через `gh auth login` в терминале либо поддерживаемую web/device авторизацию GitHub CLI. Не изобретать хранение OAuth GitHub токенов без необходимости.

Проверять внутри каждого user-workspace:

```bash
git config --global user.name
git config --global user.email
gh auth status
```

Разрешить владельцу настроить Git author identity; имя/почта автора коммита и авторизованный push account — разные сущности, показывать их отдельно. GitHub CLI токены и приватные SSH ключи **никогда не доступны другим user/workspaces**.

### 9.2 Операции Codex

Codex из agent container должен иметь доступ к тому же Git repository и user-scoped GitHub identity в пределах разрешённых Git задач. Если для этого надо подключить `.config/gh` или `.ssh`, делать это аккуратно только от соответствующего пользователя; отдавать Codex минимальные нужные полномочия. Разработать и проверить:

```bash
git checkout -b feature/test
git add .
git commit -m "..."
git push -u origin feature/test
gh pr create
```

Если аккаунт ещё не подключён, UI показывает `Connect GitHub`/инструкцию, а не ошибку всей платформы.

---

## 10. Container sandbox / сеть / права

### 10.1 Workspace shell-container

- rootless/non-root `dev` UID; ограничение CPU/RAM/PIDs.
- Mount: **только** собственный `project`, `shell-home`, собственные Git credentials.
- Никаких `--privileged`, `--network host`, `/var/run/docker.sock`, host home, `/srv/smaartex-code` целиком.
- Capabilities drop; `no-new-privileges`; seccomp; tmpfs для временных каталогов, read-only base rootfs где возможно.
- Сеть нужна для npm/pnpm/GitHub, но **не должна видеть auth-broker**.

### 10.2 Workspace agent-container

- Non-root `dev`.
- Собственный `agent-home`, `codex-home` и тот же проект rw.
- Git credentials строго от owner user, лучше scoped read-only при совместимости CLI; при необходимости выделить ограниченный credential helper.
- Только нужная сеть broker/inference и разрешённый интернет для tool execution. Глобальный Docker socket не монтировать.
- Не предоставлять real OAuth access/refresh token.
- Ограничить CPU, RAM, PIDs, общее число активных app-server.

### 10.3 Docker daemon

Только **workspace-manager** имеет доступ к Docker socket (желательно через проверенный socket proxy с минимальной функциональностью либо локальный сервис с жёстким API). Он принимает только ограниченные операции create/start/stop/status/exec для контейнеров с автоматически сгенерированными именами и известными image/volume. Пользователь не может задать произвольный image, privileged flag или host bind.

### 10.4 Сетевые зоны

```text
public-net:         Caddy ↔ Web / Preview Gateway
app-net:            Web ↔ Control Plane ↔ DB / Manager
agent-auth-net:     Agent runtimes ↔ broker (только нужные маршруты)
workspace-net-<id>: приватная сеть Shell↔Agent при необходимости
```

Не полагаться только на UFW: Docker NAT/published ports могут обходить интуитивные правила UFW. Настроить firewall/`DOCKER-USER` и **не публиковать** приватные контейнерные порты вообще. БД и broker не слушают публичный интерфейс.

**Текущий egress контракт (2026-10-11):** Shell и Agent используют отдельный Squid. Публичный HTTPS разрешён через CONNECT на TCP 443; HTTP на TCP 80 остаётся на существующем allowlist package/Git domains. DNS для Squid ограничен двумя настроенными IPv4 resolver. Shared blocked-destination CIDR list применяется в Squid и повторяется host firewall по IP назначения: private, metadata, IANA special-purpose, Docker/workspace и адреса VPS; IPv6 выключен для proxy bridge и на host filtering запрещён для него. Новые workspace получают `NODE_USE_ENV_PROXY=1`; legacy containers получают его через versioned, non-destructive recreation после idle gate и проверки bind mounts. Реализация и smoke contract находятся в [docs/egress-network.md](docs/egress-network.md). DNS-rebinding, смешанные A/AAAA ответы и фактические kernel INPUT/forward hooks должны пройти release acceptance; не считать их доказанными статическим тестом.

### 10.5 Границы безопасности

Linux containers снижают риск случайного чтения чужих данных, но не являются гарантией против zero-day container escape. Для недоверенных посторонних пользователей в будущем потребуется более жёсткая изоляция (например, microVM) и отдельная лицензированная схема AI.

---

## 11. Workspace Manager: интерфейс и жизненный цикл

Состояния:

```text
creating → stopped → starting → running → stopping → stopped
                 ↘ failed
```

### 11.1 Create

1. Проверить user/quota и название проекта.
2. Создать UUID workspace в БД.
3. Создать host directories с безопасным владельцем/правами.
4. Построить контейнеры Shell/Agent из **проверенного pinned image**.
5. Не включать их в автозапуск без причины.

### 11.2 Open

1. Авторизовать ownership.
2. Поднять shell, agent по требованию.
3. Инициализировать Codex app-server при первом входе в Codex panel.
4. Сохранить/обновить `last_active_at`.
5. Подключить терминал и preview.

### 11.3 Idle sleep

Если нет активности, например **30 минут**, и нет работающего Codex turn/требующего сохранения интерактивного процесса, корректно остановить контейнеры, **не удаляя volumes**. Учитывать длительные `npm build` и активно запущенные dev servers. Создать параметр отключения idle sleep per-workspace.

### 11.4 Resume

Повторно запустить те же контейнеры/volumes. Git credentials, файлы, локальная история Codex, packages должны сохраниться.

### 11.5 Delete

Только подтверждённое действие. Предпочтительно soft-delete/quarantine с возможностью восстановления. Не удалять общую user-scoped Git identity.

---

## 12. UI — страницы, поведение и UX

### 12.1 Страницы

```text
/login
/dashboard
/workspaces/:id
/admin/users
/admin/openai
/admin/system
```

### 12.2 Desktop workspace

```text
┌────────────────┬──────────────────────────┬──────────────────────────┐
│ ПРОЕКТЫ        │ ЧАТ CODEX                │ ИЗМЕНЕНИЯ | ПРЕВЬЮ       │
│ Поиск          │ Ответы и действия агента │ ФАЙЛЫ     | ШАГИ         │
│                │ Вопросы и план           │                          │
│ СЕССИИ | АРХИВ │ GPT-6 Astra · medium    │ Diff / iframe / Monaco / │
│ Поиск          │ Планирование · /plan     │ реальные шаги агента     │
│ Создать        │ @файл · Luna delegated   │                          │
├────────────────┴──────────────────────────┴──────────────────────────┤
│ ТЕРМИНАЛ — свёрнут по умолчанию                                     │
└─────────────────────────────────────────────────────────────────────┘
```

- Слева — проекты и сессии с поиском, созданием, переименованием и архивированием сессии. По центру — чат, раскрываемые действия/команды, вопросы, остановка хода и выбор файла через `@`.
- Справа — «Изменения», «Превью», «Файлы», «Шаги». Monaco открывается в «Файлах» и разворачивается. Размеры панелей и выбранная правая вкладка запоминаются локально для проекта; на узких экранах проекты, чат и инструменты переключаются вкладками.
- Сервер хранит черновик сообщения отдельно для каждой сессии; переключение не останавливает агента. Чистые открытые файлы обновляются после его действий, несохранённый текст редактора сохраняется. Выход из проекта с несохранёнными правками требует подтверждения.
- «Шаги» показывают реальные события плана без выдуманного процента выполнения. Отдельная карточка последнего плана позволяет выполнить его в той же беседе (§ 7.4).
- Diff относится ко всему проекту, включая staged/working/untracked изменения, удаления и переименования. Для бинарных и больших файлов показывается ограничение вместо обрезанного diff. Замечания привязываются к пути, стороне/строке и ревизии; устаревшие нужно перепривязать. Действие «Добавить замечания в сообщение» собирает черновик для проверки и явной отправки.
- Git-действия: init, новая ветка, stage/unstage, «Сохранить в Git» (только индекс), «Отправить» и draft PR. Перед отправкой видны ветка и remote. Нет автоматических commit/push, merge, force push или reset из интерфейса. GitHub подключается через `gh` в терминале.
- Превью встроено в правую панель; команда, запуск/остановка, состояние готовности и журнал описаны в § 15.3. Текущий логотип и фиолетово-золотая палитра сохранены.

### 12.3 Admin ChatGPT

```text
ChatGPT connection
Status: connected / reconnect required / disconnected
Plan: (если известен)
Last refresh: timestamp
Next refresh: timestamp
[Connect with ChatGPT] [Reconnect] [Disconnect]
```

Во время Device Code:

```text
Open URL: <verification URL>
One-time code: <code>
Waiting for confirmation...
[Cancel]
```

Браузеру **не отдавать** access/refresh токены и не разрешать чужому user запускать auth flow.

---

## 13. HTTP API / WebSockets

Все endpoints проверяют права. Именование можно изменить, но сохранить смысл:

```text
POST   /api/auth/login
POST   /api/auth/logout
GET    /api/me

GET    /api/workspaces
POST   /api/workspaces
GET    /api/workspaces/:id
POST   /api/workspaces/:id/start
POST   /api/workspaces/:id/stop
DELETE /api/workspaces/:id

GET    /api/workspaces/:id/files?path=...
PUT    /api/workspaces/:id/files?path=...
POST   /api/workspaces/:id/files
DELETE /api/workspaces/:id/files?path=...

GET    /api/workspaces/:id/codex/threads
POST   /api/workspaces/:id/codex/threads
GET    /api/workspaces/:id/codex/threads/:threadId
PATCH  /api/workspaces/:id/codex/threads/:threadId
DELETE /api/workspaces/:id/codex/threads/:threadId
POST   /api/workspaces/:id/codex/threads/:threadId/turn
POST   /api/workspaces/:id/codex/threads/:threadId/interrupt
POST   /api/workspaces/:id/codex/respond
GET    /api/workspaces/:id/codex/models

GET    /api/workspaces/:id/changes
GET    /api/workspaces/:id/diff?path=...&scope=all|staged|working
GET    /api/workspaces/:id/git
PUT    /api/workspaces/:id/git
POST   /api/workspaces/:id/git/action
GET    /api/workspaces/:id/preview
PUT    /api/workspaces/:id/preview
POST   /api/workspaces/:id/preview/start
POST   /api/workspaces/:id/preview/stop
POST   /api/workspaces/:id/preview-ticket

WS     /ws/workspaces/:id/terminal
WS     /ws/workspaces/:id/codex

GET    /api/admin/users
POST   /api/admin/users
GET    /api/admin/openai/status
POST   /api/admin/openai/connect
POST   /api/admin/openai/disconnect
GET    /api/admin/system/health
```

Для WebSocket reconnect хранить message sequencing, избегать двойной доставки/RPC и случайного старта повторного turn. Не предоставлять браузеру прямой JSON-RPC transport к host process.

Контракт workflow: создание сессии принимает `title` и необязательный `planning:boolean`; PATCH — `title`, `planning`, `draft`, `reviewDrafts`. POST хода принимает `text`, UUID `requestId` и необязательный `planning`. `mode`, `model`, `effort`, sandbox и developer instructions от браузера отвергаются. Архивный transfer принимает UUID `requestId`; GET status этого transfer поддерживает polling/retry.

`git/action` ограничен `init|branch|stage|unstage|commit|push|pr`, с подходящими полями `paths`, `name`, `message`, `title`, `body`, `base` и `expectedRevision`; интерфейс передаёт ревизию для защиты от устаревшего состояния. Git/gh вызываются через список аргументов. Preview PUT сохраняет `{command, target: "shell"|"agent"}`; GET возвращает команду, среду, порт 3000, состояние, журнал и возможную подсказку. Команда запуска — явно заданная shell-команда пользователя внутри выбранного контейнера.

### 13.1 Безопасный файловый API

Не доверять параметру `path`. Разрешать только файлы **под корнем конкретного project**, с проверкой canonical path, `..`, absolute paths, symlink escapes, race conditions; где возможно использовать `openat2`/`RESOLVE_BENEATH` или безопасные аналоги. Не разрешать читать SSH/auth secrets даже при специально созданных symlinks. Отдельно обрабатывать бинарные файлы. Атомарное сохранение текстовых файлов.

---

## 14. База данных

Минимальная структура PostgreSQL:

```sql
-- Псевдосхема: Codex должен создать настоящие миграции.
users(id uuid primary key, username text unique, password_hash text, role text,
      disabled boolean, created_at timestamptz, updated_at timestamptz);
user_sessions(id uuid primary key, user_id uuid, expires_at timestamptz,
              last_seen_at timestamptz);
workspaces(id uuid primary key, owner_user_id uuid, name text, slug text,
           status text, preview_port integer null, created_at timestamptz,
           updated_at timestamptz, last_active_at timestamptz);
codex_threads(id uuid primary key, workspace_id uuid, codex_thread_id text,
              title text, model text null, archived boolean, created_at timestamptz,
              last_used_at timestamptz);
runtime_instances(workspace_id uuid, shell_container text, agent_container text,
                  started_at timestamptz, last_health_at timestamptz);
audit_log(id uuid primary key, actor_user_id uuid null, event text,
          workspace_id uuid null, safe_metadata jsonb, created_at timestamptz);
```

Ограничения: FK, уникальность `(workspace_id, codex_thread_id)`, индексы ownership/last_activity. Backend должен проверять ownership **до** обращения к файлам или RPC с переданным ID.

Транскрипты в БД по умолчанию не дублировать: источником истории является локальный Codex store в `CODEX_HOME`.

Миграция `004_fixed_roles_archive.sql` добавляет planning/policy/archive fields, удаляет legacy mode и переводит существующие беседы в read-only archive, не удаляя transcript. `005_archive_transfers.sql` сохраняет idempotency/status новых чатов и переносов. Владение проверяется через проект и public thread ID; native `codex_thread_id` остаётся внутренней связью.

Последний план, его шаги/пояснение и режим Docker mount хранятся в реестре workspace-manager (`manager/registry.json`) на сервере; planning хранится в PostgreSQL. Preview-команда и target сохраняются в `manager/preview/<workspace-id>.json`; target также записывается в строку workspace для шлюза. Активные ходы/вопросы и overlay статусов — оперативное состояние bridge, а не новая таблица транскриптов.

---

## 15. Терминал, редактор, Preview

### 15.1 Терминал

xterm.js ↔ защищённый WebSocket ↔ workspace-manager ↔ Docker exec TTY ↔ `/bin/bash` как `dev`.

Поддержать PTY resize, UTF-8, копирование/вставку, disconnect/reconnect. Браузер не должен выбирать произвольное имя контейнера.

### 15.2 Редактор

Monaco + дерево файлов. Подсветка JS/TS/HTML/CSS/JSON/Markdown/Python. Read/save/create/rename/delete с доступом только к project volume.

### 15.3 Preview

Порт `3000` внутри выбранного Shell/Agent container. По умолчанию используется Shell. Пользователь сохраняет команду, затем явно запускает/останавливает управляемый процесс; открытие панели ничего не запускает. Подсказка берётся из `package.json` (`dev`/`start`), например для Vite:

```bash
npm run dev -- --host 0.0.0.0 --port 3000
```

Панель показывает `stopped|starting|running|failed` и журнал. Уже работающий внешний процесс можно просматривать, но останавливать нужно там, где он запущен. Перед изменением команды/среды управляемое превью нужно остановить. Запуск в Agent недоступен при его read-only mount; Shell остаётся доступен.

Не публиковать порт контейнера напрямую. Preview-gateway проксирует HTTP+WebSocket/HMR на отдельном origin проекта. При SSH-доступе канонический интерфейс — `http://app.smaartex.localhost:8080`, preview — `http://<workspace-id>.smaartex.localhost:8081`. Общий site `smaartex.localhost` позволяет iframe использовать SameSite=Lax, origins и host-only cookies остаются разными. Пара `localhost` + `<id>.localhost` проверку same-site в Chromium не прошла и не используется.

Доступ начинается с одноразового preview-ticket; cookie приложения не передаётся в preview, а preview cookie не передаётся приложению проекта. Iframe и отдельная вкладка используют один защищённый маршрут. **Не ставить session cookie с `Domain=.example.com`**. Не давать приватным preview публичный доступ без явного разрешения владельца.

---

## 16. Конфигурация Ubuntu 26.04 и Docker

### 16.1 Подготовка

- Определить фактические ресурсы VPS и свободный диск.
- Обновить систему; поставить `curl`, `ca-certificates`, `gnupg`, `git`, `jq`, `ufw`, `fail2ban` и другие утилиты по необходимости.
- Установить Docker Engine **из официального Docker apt repository для Ubuntu Resolute 26.04** с `docker compose` plugin.
- Docker daemon не открывать по TCP.
- Отдельные service accounts для application, broker/credentials, workspace manager.
- Правильно настроить owners/perms директории.
- Минимальный public firewall: SSH и, когда настроен TLS, 80/443. Не ломать текущий SSH-сеанс.

### 16.2 Пример обязательных конфигурационных полей

Создать `infra/.env.example`, но **не** включать туда токены:

```dotenv
APP_DOMAIN=
PREVIEW_DOMAIN=
APP_PUBLIC_URL=
POSTGRES_DB=smaartex-code
POSTGRES_USER=smaartex-code
POSTGRES_PASSWORD=
SESSION_SECRET=
WORKSPACE_ROOT=/srv/smaartex-code/workspaces
USER_ROOT=/srv/smaartex-code/users
SECRET_ROOT=/srv/smaartex-code/secrets
WORKSPACE_IDLE_MINUTES=30
MAX_RUNNING_WORKSPACES=6
SHELL_CPUS=2
SHELL_MEMORY=2g
AGENT_CPUS=2
AGENT_MEMORY=3g
PREVIEW_PORT=3000
OPENAI_AUTH_MODE=device_code_first
```

Для GitHub auth ключей использовать пользовательское защищённое хранилище. Никаких `OPENAI_API_KEY`, `OPENAI_ORG_ID` как обязательных переменных.

### 16.3 Без домена

Не публиковать приложение с паролями по незащищённому HTTP. По умолчанию слушать только `127.0.0.1:<port>` и дать пример SSH-туннеля:

```bash
ssh -N -L 8080:127.0.0.1:8080 -L 8081:127.0.0.1:8081 -L 1455:127.0.0.1:1455 <ssh-user>@<vps-host>
```

Открывать `http://app.smaartex.localhost:8080`; порт 8081 нужен для встроенного preview, 1455 — для callback Sign in with ChatGPT. Старые адреса `127.0.0.1:8080`/`localhost:8080` не являются каноническими: origin-проверки и cookies настроены на новый host, поэтому потребуется вход на нём. Production доступ — через домен, DNS и сертификат HTTPS. Пароли и admin cookies должны иметь безопасные настройки согласно выбранному режиму.

### 16.4 Если домен есть

Caddy с автоматическим HTTPS для `code.example.com`. Для wildcard `*.preview.example.com` при необходимости нужен DNS challenge/соответствующая конфигурация. Если DNS/provider credentials недоступны, сделать main HTTPS и документировать оставшийся шаг настройки preview.

Реализованная конфигурация с 2026-10-09: `https://code.smaartex.com` и `https://<workspace-id>.preview.smaartex.com`, DNS-only Cloudflare и автоматический Let’s Encrypt DNS-01 в Caddy. `PUBLIC_HTTPS=1` подключает `infra/compose.public.yaml`; API token хранится как Docker secret. Сертификаты/ACME сохраняются в `/srv/smaartex-code/caddy` и входят в encrypted backup. SSH forward 1455 сохранён только для OAuth callback. Точный периметр, проверенные сценарии и откат: [docs/public-https.md](docs/public-https.md).

---

## 17. Docker Compose и контейнерные образы

Создать инфраструктуру под `infra/compose.yaml`:

```text
caddy
web
control-plane
postgres
auth-broker
workspace-manager
preview-gateway
```

Workspace containers создаются **динамически manager'ом**, а не вручную 50 статическими блоками compose.

Dockerfile workspace:

- поддерживаемый Node.js LTS, npm/pnpm;
- Python 3, venv/pip;
- git, `gh`, `openssh-client`;
- bash, curl, jq, ripgrep, build-essential, ca-certificates;
- Codex CLI/app-server установлен из официального канала;
- `tini` и непривилегированный `dev`.

После проверки зафиксировать версии образов/dependencies/Codex. Не пересобирать на неизвестных `latest` в production без теста. `docker compose up -d --build` и health checks должны работать после reboot.

---

## 18. Нагрузка, лимиты и хранение ресурсов

- Система ориентируется на **10–50 зарегистрированных workspace**, но одновременно активно лишь часть из них; использовать lazy start, idle sleep и `MAX_RUNNING_WORKSPACES`.
- GPU не требуется: inference работает у OpenAI; VPS выполняет shell, компиляцию веб-проектов, dev-servers, Codex runtime и инфраструктуру.
- Нужны ограничения RAM/CPU/PIDs и дисковые квоты/предупреждения. Для активного Node/Next workspace может потребоваться несколько GB RAM; реальные значения подобрать по метрикам VPS.
- Интерфейс не должен выдавать «$5 на пользователя» как реальную самостоятельную ChatGPT-квоту. Все workspaces тратят общий плановый лимит. Локальные soft-limits на время/число turns — только внутреннее управление, не гарантия квоты OpenAI.
- `usage limit reached` останавливает новые inference turns, но не работу с файлами/Git.

---

## 19. Безопасность и эксплуатация

### 19.1 Обязательные меры

- TLS, секреты не в Git, Argon2id, secure cookies, rate-limit login, CSRF защита.
- Отсутствие токенов в stdout/stderr и логах; фильтрация `Authorization`, cookies, device codes и SSH keys.
- Никаких Docker-socket/privileged user workspaces.
- Все запросы к чужому workspace запрещены даже при ручной подстановке UUID.
- Broker доступен только из доверенной сети agent runtime и разрешает только заданные endpoint/method.
- Регулярные security updates, pinned dependencies, ограничение ресурсов и лог-ротация.
- В web-preview недоверенный проектный код не получает session cookie основного приложения.
- Audit-log только с безопасными метаданными без секретов и содержимого чатов.

### 19.2 Управление жизненным циклом OAuth

- Перед refresh/reconnect защищать текущую сессию от race.
- Админская кнопка Disconnect инвалидирует локальную сессию и выполняет официальный revoke, если поддерживается.
- После disconnect проекты, Git и сессии Codex остаются; новые AI turns требуют повторного подключения.
- Если модель/route недоступны, не обращаться к неофициальным ChatGPT backend endpoints.

### 19.3 Резервное копирование

Создать `scripts/backup.sh`, `scripts/restore.sh` и `docs/RECOVERY.md`.

Минимум:

```text
PostgreSQL dump
workspace/project directories
workspace/codex-home
user Git configuration/credentials (защищённо)
application config
```

Секреты не включать в открытые tar без шифрования. Протестировать восстановление тестового workspace. Предусмотреть возможность загрузки encrypted backups на внешнее хранилище в будущем.

---

## 20. Структура backend-сервисов и жизненный цикл запросов

### 20.1 Новый Codex turn

```text
Browser authenticated user
  → GET/WS workspace id
  → backend verifies workspace.owner_user_id
  → manager starts agent container if needed
  → app-server initialized with local workspace-specific CODEX_HOME
  → thread/start OR thread/resume
  → turn/start
  → Codex local tools change /workspace
  → Codex inference HTTP/SSE goes through restricted broker
  → browser receives agentMessage/tool events
  → backend marks turn.completed/failed/interrupted accurately
```

### 20.2 После refresh

Брокер берёт актуальный access token и подставляет его к **следующим** upstream-запросам. Уже открытый SSE-stream не обрывать намеренно. Если технически proxy оказался несовместим и используется официальный direct-env режим только для smoke test, app-server потребуется перезапустить с новым token и продолжить через `thread/resume`.

### 20.3 Не смешивать threads

`thread/list` выполняется **из конкретного CODEX_HOME** и сервер возвращает только данные выбранного и авторизованного workspace. Запрос с вручную переданным чужим `threadId` отвергать до вызова app-server.

---

## 21. План пошаговой реализации

### Этап 0 — Compatibility spike (blocking)

- Прочитать актуальные официальные SIWC/Codex docs.
- Поднять выделенный app-server, проверить Device Code, scopes и реальный inference.
- **Проверить § 6A: отсутствие ChatGPT account context и реальное отключение apps/plugins/MCP/memories/hooks/browser/computer use/web search в текущей версии Codex.**
- Проверить central broker/proxy на двух независимых `CODEX_HOME`.
- Проверить корректный refresh/restart и thread isolation.
- Документировать **PASS/BLOCKED** с причинами. Никакого API-key fallback.

### Этап 1 — Host bootstrap

- Ubuntu patches, Docker official repo, firewall, service users, persistent directories.
- Compose для Postgres, Caddy, backend, broker, manager.
- Секреты с restrictive file permissions.

### Этап 2 — Backend & DB

- PostgreSQL migrations.
- Users/login/session/roles.
- Workspace CRUD и ownership.
- Workspace runtime manager, контейнерные шаблоны и persistent mounts.

### Этап 3 — Браузерный интерфейс для vibe coding

- Login, dashboard, workspace layout.
- Monaco files/editor.
- xterm.js + PTY.
- Preview gateway.

### Этап 4 — Codex integration

- app-server stdin/stdout bridge.
- Thread start/list/resume; stream; cancel.
- Broker connected/invalid state и error handling.
- Принудительный «чистый Codex» policy из § 6A, пустой `CODEX_HOME`, независимые локальные настройки, проверка реального tool surface.
- Полная session isolation.

### Этап 5 — Git/GitHub

- User-level Git config, gh/SSH volumes.
- Connect GitHub, gh auth status.
- Проверить git commit/push/PR с двумя разными identities (когда оба реальных GitHub входа доступны).

### Этап 6 — Hardening & operations

- Workspace sleep, quotas, backups/restore, health checks, audit logs.
- Автотест privacy policy после pin/update Codex; fail-closed при появлении чужих Tools/MCP/Apps/ChatGPT контекста.
- Tests, reboot test, documentation, deployment report.

---

## 22. Приёмочные тесты (не пропускать)

Каждый тест записать как `PASS`, `FAIL` или `BLOCKED` с evidence (без секретов).

| ID | Сценарий | Ожидаемый результат |
|---|---|---|
| AUTH-01 | Один ChatGPT вход + два разных workspaces | Оба делают реальные Codex turns без второго ChatGPT login |
| AUTH-02 | Проверка refresh | Один refresh owner, новая пара токенов, продолжение работы |
| AUTH-03 | Доступ из shell к ChatGPT secrets | Токены/файлы секретов недоступны |
| AUTH-04 | Нет API billing | Нет `OPENAI_API_KEY`, нет API-key fallback |
| CTX-01 | Codex workspace запускается на чистом локальном конфиге | Нет ChatGPT Memories, custom instructions, персональных account context/tools |
| CTX-02 | Отключение памяти | `features.memories=false`, `memories.use_memories=false`, `memories.generate_memories=false` реально действуют; старые thread можно resume |
| CTX-03 | Apps/Plugins/MCP/remote plugins | Нет доступных Apps, plugins, remote plugins и загруженных MCP, в том числе из project overrides |
| CTX-04 | Browser/Computer/External use | Browser Use, external browser, full CDP, Computer Use, Appshots, web search недоступны Codex |
| CTX-05 | Hooks, skills, личные глобальные инструкции | Нет Codex hooks, личных skills, глобального `AGENTS.md` или перенесённых инструкций ChatGPT |
| CTX-06 | Попытка project config включить запретные функции | Enforced requirements отклоняют или игнорируют послабления, иначе agent fail closed |
| CTX-07 | Контекст только текущего проекта | B не получает `AGENTS.md`, memory, threads или данные A; outbound tool/context audit пройден |
| CTX-08 | Личная среда вне VPS не изменена | Настройки ChatGPT на iPhone/MacBook и личные плагины не отключались |
| CTX-09 | Веб-preview не включает Browser Use | Preview работает в UI, но агент не управляет браузером/сессиями пользователя |
| ISO-01 | Workspace A создаёт session A | B не видит, не читает, не может resume session A |
| ISO-02 | Workspace B создаёт session B | A не видит, не читает, не может resume session B |
| ISO-03 | A создаёт `ONLY_A.txt`, B `ONLY_B.txt` | Каждый Shell/Agent не может прочитать чужой файл |
| ISO-04 | Подмена workspace UUID в REST и WS | 403 либо безопасный 404 |
| ISO-05 | Path traversal `../`, absolute, symlink escape | Заблокировано |
| ISO-06 | Docker socket в Shell/Agent | Отсутствует |
| GIT-01 | User A: GitHub A, User B: GitHub B | `gh auth status` и git author разделены |
| GIT-02 | Git push/PR | Выполнено под требуемым аккаунтом |
| PERSIST-01 | Stop/start workspace | Файлы, npm deps, `.codex`, Git credentials сохранены |
| PERSIST-02 | Reboot VPS | Доступ к старым проектам и `thread/resume` восстановлен |
| PREVIEW-01 | Next/Vite на :3000 | В браузере preview, HMR/WebSocket работает |
| PREVIEW-02 | Неавторизованный доступ | Приватный preview закрыт, cookie основного app не доступен JS preview |
| OPS-01 | Rate limit плана | Пользователь получает понятную ошибку, данные сохраняются |
| OPS-02 | Backup/restore | Восстановленный тестовый workspace доступен |
| OPS-03 | Непубличные сервисы | Postgres/Docker/broker не торчат в интернет |

**Тесты AUTH-01/02 и GIT-01/02 зависят от реального действия владельца.** Кодекс должен показать точный шаг, затем после выполнения продолжить, а если интерактивного действия нет — оставить честный статус `BLOCKED`, не подделывать.

---

## 23. Администрирование и документация

Создать исполняемые скрипты:

```text
scripts/install.sh
scripts/create-admin.sh        # интерактивный ввод пароля, не аргумент CLI
scripts/create-user.sh
scripts/backup.sh
scripts/restore.sh
scripts/healthcheck.sh
scripts/update.sh              # с backup и проверкой совместимости Codex
```

Подготовить:

```text
README.md                     # быстрый запуск
SPEC.md                       # это ТЗ
DEPLOYMENT_REPORT.md          # фактический результат
OPERATIONS.md                 # управление workspaces, services, logs
SECURITY.md                   # trust boundaries, mounts, firewall
RECOVERY.md                   # восстановление из резервной копии
```

`DEPLOYMENT_REPORT.md` должен содержать:

- дата и ОС VPS, архитектура, RAM/CPU/disk;
- текущие версии Docker, Compose, Node, PostgreSQL, Codex;
- реальные URL и конфигурация DNS/TLS;
- расположения данных и конфигов;
- статус ChatGPT подключения, без credentials;
- отдельные статусы тестов, в том числе `CTX-01`–`CTX-09` по режиму «чистый Codex», реальные ошибки и недоделки;
- команды запуска, обновления, просмотра логов, создания пользователя, backup/restore;
- какие конкретно действия должен выполнить администратор после запуска.

---

## 24. Актуальные официальные источники: обязательно сверить перед кодингом

### OpenAI / Codex

1. [SIWC — ChatGPT plan usage overview](https://developers.openai.com/siwc/token-sharing-open-source) — область применения, понятия client/host и ограничения.
2. [SIWC — registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) — dynamic registration, `client_id`, OAuth consent, PKCE.
3. [SIWC — accounts and sessions](https://developers.openai.com/siwc/token-sharing-open-source/profiles-and-sessions) — accounts, refresh, revoke.
4. [SIWC — token reference](https://developers.openai.com/siwc/token-sharing-open-source/token-reference) — lifespan, scopes, claims.
5. [SIWC — Codex app-server](https://developers.openai.com/siwc/token-sharing-open-source/codex-app-server) — конкретный provider и JSON-RPC workflow.
6. [SIWC — models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference) — `/v1/models`, `/v1/responses`.
7. [SIWC — preview limitations](https://developers.openai.com/siwc/token-sharing-open-source/preview-limitations) — `store:false`, `stream:true`, исключённые поля и инструменты.
8. [SIWC — self-hosted VMs](https://developers.openai.com/siwc/token-sharing-open-source/self-hosted-vms) — локальный OAuth с переносом защищённой credential-записи.
9. [OpenAI Codex repository](https://github.com/openai/codex) — исходники CLI/app-server.
10. [Codex app-server protocol](https://github.com/openai/codex/tree/main/codex-rs/app-server-protocol) — актуальные типы и RPC.
11. [App-server account login params](https://github.com/openai/codex/blob/main/codex-rs/app-server-protocol/src/protocol/v2/account.rs) — `chatgptDeviceCode` и другие modes (не использовать экспериментальные internal-only поля).
12. [Codex configuration reference](https://developers.openai.com/codex/config-reference) — `config.toml`, managed `requirements.toml`, `features`, `memories.*`, `web_search`, sandbox controls.
13. [Codex AGENTS.md instructions](https://developers.openai.com/codex/guides/agents-md) — какие глобальные и проектные инструкции Codex автоматически ищет/читает.
14. [SIWC overview](https://developers.openai.com/siwc/token-sharing-open-source) — OAuth-права на использование ChatGPT-плана **не предоставляют доступ к ChatGPT conversations и прочему account context**.
15. [Codex managed configuration](https://learn.chatgpt.com/docs/enterprise/managed-configuration) — приоритет `/etc/codex/requirements.toml` над локальными предпочтениями, актуальная область действия и ограничения.

### Infrastructure

16. [Docker Engine Ubuntu](https://docs.docker.com/engine/install/ubuntu/) — поддержка Ubuntu 26.04 и официальный apt репозиторий.
17. [Docker packet filtering](https://docs.docker.com/engine/network/packet-filtering-firewalls/) — firewall и Docker network safety.
18. [GitHub CLI manual](https://cli.github.com/manual/gh_auth_login) — подключение индивидуальных GitHub-аккаунтов.

---

## 25. Итоговая архитектурная инварианта

```text
                       ОДИН ВЛАДЕЛЕЦ CHATGPT
                                  │
                        OAuth / Device Code
                                  │
                     CENTRAL AUTH / TOKEN VAULT
                                  │
                         SHORT-LIVED INFERENCE
                                  │
         ┌────────────────────────┼────────────────────────┐
         │                        │                        │
         ▼                        ▼                        ▼
     WORKSPACE A              WORKSPACE B              WORKSPACE N
     Codex app-server A       Codex app-server B       Codex app-server N
     CODEX_HOME A             CODEX_HOME B             CODEX_HOME N
     Threads A                Threads B                Threads N
     Project files A          Project files B          Project files N
     Shell terminal A         Shell terminal B         Shell terminal N
     Git identity A           Git identity B           Git identity N
```

**Главный критерий:** общая авторизация ChatGPT не должна приводить к общей истории Codex, общему файловому пространству, общим GitHub credentials, импорту ChatGPT Memories/Custom Instructions, Apps/Plugins, MCP/tools и иных личных интеграций. Разделение достигается проектной архитектурой **и enforced runtime policy (§ 6A)**, а не особенностями ChatGPT UI.

**Не утверждать готовность до проверки реального OAuth-потока, Codex turn, режима «чистый Codex» без личного контекста и расширений, разделения сессий и восстановления после рестарта.**
