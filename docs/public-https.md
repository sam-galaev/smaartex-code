# Публичный HTTPS

Веб-интерфейс работает на [code.smaartex.com](https://code.smaartex.com). Каждый preview получает отдельный origin `https://<workspace-id>.preview.smaartex.com`. DNS для имени приложения и wildcard preview направляет клиентов на Caddy. Caddy принимает HTTP и HTTPS по TCP, перенаправляет HTTP на HTTPS и продлевает сертификаты через DNS-01 в Cloudflare.

| Входящий запрос | Обработчик |
| --- | --- |
| `code.smaartex.com/api/*`, `/ws/*`, `/healthz` | Control-plane |
| Страницы и ресурсы приложения | Web |
| Приватный маршрут `/internal/*` на домене приложения | Caddy возвращает 404 |
| HTTPS и WebSocket на хосте preview с UUID | Preview gateway проверяет грант и направляет трафик в workspace |
| `http://127.0.0.1:8080/healthz` на VPS | Внутренняя проверка готовности control-plane |

Для приложения и preview Caddy выставляет `X-Robots-Tag: noindex`. Доступ к workspace определяют сессия, владелец и проверки gateway. Настройки `robots.txt` управляют поведением индексаторов. [Конфигурация маршрутов](../infra/Caddyfile.public) · [Работа preview](preview.md).

## Конфигурация

`PUBLIC_HTTPS=1` в `/opt/smaartex-code/infra/.env` подключает публичный overlay. Он закрепляет образы web, control-plane, manager и Caddy, задаёт HTTPS origins и публикует порты 80/443 и loopback 8080. Образ preview выбирается через `PUBLIC_PREVIEW_IMAGE`. Действующие теги смотрите командой `scripts/compose.sh config --images`. [Публичный overlay](../infra/compose.public.yaml).

Токен DNS поступает в Caddy через Docker secret `cloudflare_api_token`. Его исходный файл находится под `/srv/smaartex-code/secrets/app`. ACME-данные и конфигурация Caddy сохраняются под `/srv/smaartex-code/caddy`. Публичный Caddyfile также импортирует соседнюю конфигурацию ingress из постоянного каталога Caddy. При изменении общей конфигурации учитывайте обслуживаемые ею маршруты.

## Проверка доступа

```sh
curl --fail --silent --show-error -o /dev/null -w '%{http_code}\n' https://code.smaartex.com/login
ssh unihost-vps 'curl -fsS http://127.0.0.1:8080/healthz'
```

Для входа владельца в ChatGPT на Mac откройте отдельный терминал и держите туннель до завершения OAuth callback.

```sh
ssh -N -o ExitOnForwardFailure=yes -o ServerAliveInterval=30 \
  -L 127.0.0.1:1455:127.0.0.1:1455 unihost-vps
```

Перед изменением TLS или маршрутизации сохраните действующие image ID, файлы Compose и Caddyfile. При откате верните проверенную конфигурацию затронутого сервиса и проверьте публичный вход, внутренний health, выдачу статических ресурсов и открытие приватного preview из приложения. Сертификаты используют постоянный каталог данных Caddy. [Порядок выпуска и отката](../OPERATIONS.md#обновление-и-откат).
