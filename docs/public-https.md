# Публичный HTTPS Smaartex Code

## Рабочие адреса

HTTPS включён 2026-10-09. Интерфейс: **https://code.smaartex.com**. Preview: `https://<workspace-id>.preview.smaartex.com`.

Через плагин Cloudflare созданы DNS-only A-записи:

| Имя | Адрес | ID записи |
| --- | --- | --- |
| `code.smaartex.com` | `178.162.252.7` | `7c4e25f91041c4baa161e0ca00e6aec1` |
| `*.preview.smaartex.com` | `178.162.252.7` | `d28ec98e42224814a80ac2b4dee6436f` |

Зона: `cd5c048a0c30d8a702652a3740a237c4`, аккаунт: `8b224a37c5663a8d3af339ebfa92e183`.
Оба сертификата Let’s Encrypt действуют до 2027-01-07; Caddy автоматически продлевает их через DNS-01. Cloudflare Proxy не включён.

## Конфигурация и секреты

- `PUBLIC_HTTPS=1` в `infra/.env` подключает `infra/compose.public.yaml` через `scripts/compose.sh`, включая systemd/startup и обновления.
- `APP_PUBLIC_URL=https://code.smaartex.com`, `PREVIEW_PUBLIC_URL=https://preview.smaartex.com` согласованы в `.env` и публичном overlay.
- Caddy 2.11.7 с закреплённым `caddy-dns/cloudflare` v0.2.4 получает DNS API Token через Docker secret `/srv/smaartex-code/secrets/app/cloudflare_api_token`, `root:root`, `0600`. Entrypoint проверяет формат без вывода значения и передаёт токен процессу Caddy. Токен не хранится в Git или `.env`.
- `/srv/smaartex-code/caddy/data` и `/srv/smaartex-code/caddy/config` — постоянные каталоги сертификатов/ACME; они включены в encrypted backup и поддерживаются extractor/restore. При ротации токена перезапустить Caddy после безопасной замены файла.
- Опубликованы `178.162.252.7:80/tcp` и `178.162.252.7:443/tcp`. HTTP перенаправляется на HTTPS. HTTP/3 отключён; UDP-порт не публикуется.
- `127.0.0.1:8080/healthz` сохранён для мониторинга; старый локальный интерфейс перенаправляется на HTTPS. Порт 8081 больше не публикуется.
- `scripts/firewall.sh` сохраняет SSH и изоляцию workspace; цепочка `SMAARTEX-PUBLIC` ограничивает входящий Docker forwarding с `ens3` портами 80/443 этого VPS. Остальные сервисы остаются внутренними.
- Внешний `/internal/*` закрыт. Preview принимает UUID hostname и проверяет авторизацию через существующий gateway. CSP разрешает HTTPS preview и WSS интерфейса.
- Схема API/БД не менялась. Cookies приложения host-only, `__Host-`, Secure, HttpOnly. После смены hostname нужен повторный вход. OAuth loopback callback остаётся через SSH на 1455.

## Образы и восстановление

Во время переключения Docker не смог найти исходный образ действующих control-plane/preview (`a96f40…`); commit также завершился ошибкой отсутствующего content digest. Чтобы не выпускать параллельные изменения исходников, сохранена файловая система работающего control-plane через export/import. У обоих сервисов был один исходный image ID; файловая система read-only. Проверено, что экспорт не содержит непустых файлов Docker secrets.

Образ `smaartex-platform:public-runtime-20261009` закреплён для этих двух сервисов через `PUBLIC_CONTROL_IMAGE` и `PUBLIC_PREVIEW_IMAGE`. Рабочий каталог `/app`, `NODE_ENV=production` и entrypoint `tini` восстановлены; UID, команды и секреты задаются Compose. Manager, web, broker и PostgreSQL не обновлялись в рамках подключения домена.

Перед следующим согласованным обновлением платформы заменить или удалить оба `PUBLIC_*_IMAGE` pin: иначе сборка нового `smaartex-platform:1.0.0` не обновит control-plane/preview.

Снимок конфигурации до переключения, исходная rootfs и зашифрованное состояние TLS находятся в `/srv/smaartex-code/backups/public-https-20261009T125857Z` (каталог `0700`). Это дополнительный снимок к обычным полным backup; `tls-state.tar.gpg` не предназначен для прямого вызова `scripts/restore.sh`.

## Выполненные проверки

- Публичный DNS, доверенные цепочки HTTPS для основного и wildcard-адресов, HTTP → HTTPS 308, `/login` 200 и `/healthz` 200.
- Caddy validate с настоящим секретом; Compose config; shell syntax; healthcheck всех сервисов. Control-plane healthy.
- Временный тестовый пользователь: вход/выход, host-only Secure/HttpOnly/SameSite=Strict cookie, отказ неправильного Origin/CSRF, отзыв сессии после выхода.
- WSS: успешный HTTP 101 upgrade с авторизацией и проверкой владельца; 401 без cookie, 403 с чужим Origin, 404 для недоступной рабочей среды.
- Preview: TLS доверен; 403 без авторизации и для hostname без UUID; внешний `/internal/*` возвращает 404.
- После перезапуска Caddy сертификаты сохранены, HTTPS и healthcheck работают.
- Три теста backup extractor проходят, включая TLS state с правами 0600 и отказ пути вне разрешённого каталога.

Тестовый пользователь и запись workspace удалены. Рабочие контейнеры тестового проекта не запускались, inference не выполнялся. Это проверка HTTPS/авторизации/транспорта; полноценный preview iframe/HMR и вывод настоящего терминала на пользовательском проекте отдельно не прогонялись. Независимая внешняя проверка через web-инструмент недоступна; HTTP/TLS-запросы выполнены с VPS по публичным DNS-именам.

## Откат

Восстановить сохранённый `.env` без `PUBLIC_HTTPS=1` и прежнюю конфигурацию Caddy/Compose. Для control-plane/preview использовать сохранённый `smaartex-platform:public-runtime-20261009`, поскольку старый image ID недоступен. Пересоздать только control-plane, preview-gateway и Caddy. Повторно применить firewall и удалить только добавленные правила UFW `80/tcp` / `443/tcp` с комментариями Smaartex. Проверить локальный `/healthz` и SSH-интерфейс. Если публикация отменена, удалить только две DNS-записи из таблицы через плагин Cloudflare. Данные проектов, PostgreSQL и сертификаты не удалять.
