# Размещение Smaartex Code

Платформа работает на `unihost-vps`. Исходники и конфигурация Compose находятся в `/opt/smaartex-code`, постоянные данные — в `/srv/smaartex-code`. Пользовательский интерфейс доступен на [code.smaartex.com](https://code.smaartex.com), у каждой рабочей среды свой HTTPS-хост preview.

## Состав установки

| Сервис Compose | Контейнер | Назначение |
| --- | --- | --- |
| `caddy` | `smaartex-caddy` | TLS и маршрутизация приложения, API, WebSocket и preview |
| `web` | `smaartex-web` | Интерфейс Next.js |
| `control-plane` | `smaartex-control` | Вход, права владельца workspace, API и координация автосна |
| `postgres` | `smaartex-postgres` | PostgreSQL, данные профилей, рабочих сред, сессий и операций |
| `workspace-manager` | `smaartex-manager` | Контейнеры Shell/Agent, запуск Codex, хранение состояния, Git и управление пакетами |
| `auth-broker` | `smaartex-broker` | OAuth владельца и проксирование запросов модели |
| `preview-gateway` | `smaartex-preview` | Авторизованные HTTP/WebSocket-подключения к preview проекта |
| `egress` | `smaartex-egress` | Исходящий прокси Squid |
| `browser-controller` | `smaartex-browser-controller` | Очередь браузерных заданий, ролевые relay и временные Chromium workers |

Shell, Agent, relay, браузерные workers и сборщики пакетов менеджер или контроллер создают по требованию. Сервис `smaartex.service` запускает Compose. В публичном режиме применяются `infra/compose.yaml` и `infra/compose.public.yaml`. Файл `/etc/smaartex/browser-gateway-enabled` подключает профиль `browser-gateway`.

## Проверка работающей версии

```sh
ssh unihost-vps
cd /opt/smaartex-code
git rev-parse HEAD
git status --short
scripts/compose.sh config --images
docker inspect --format '{{.Name}} {{.Config.Image}} {{.Image}} {{.State.Status}}' $(scripts/compose.sh ps -q)
scripts/healthcheck.sh
```

Compose показывает выбранные теги с учётом настроек VPS. Поле `.Image` у работающего контейнера содержит точный ID запущенного образа. При оценке релиза сверяйте и исходники, и эти ID.

## Эксплуатационные ограничения

На VPS включены общий сетевой фильтр и таймер очистки браузерных результатов. Таймер автоматического обновления Codex отключён. Браузерный контроллер отвечает на проверку готовности, но у `smaartex-browser-firewall.service` systemd сохраняет состояние `failed` и код выхода 1. Для установления причины нужна проверка порядка старта и готовности egress при загрузке отдельной тестовой машины.

Порядок диагностики, применения обновлений и отката приведён в [руководстве по эксплуатации](OPERATIONS.md).
