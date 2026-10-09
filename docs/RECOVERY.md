# Резервное копирование и восстановление

Команды выполняются от root на VPS. Исходники находятся в `/opt/smaartex-code`, постоянные данные — в `/srv/smaartex-code`. Итоговые результаты проверки восстановления нужно сверять с `DEPLOYMENT_REPORT.md`; описанный порядок не означает, что реальный disaster recovery уже выполнялся.

## Что сохраняется

Зашифрованный архив включает PostgreSQL custom-format dump, project/shell-home/agent-home/CODEX_HOME всех workspace, user-scoped Git/gh/SSH, registry manager, application/broker secrets, `.env`, Caddyfile, публичный Compose overlay и постоянные каталоги Caddy (`/srv/smaartex-code/caddy`, сертификаты и ACME account). Финальные архивы также включают исходники `/opt/smaartex-code` с lockfiles; platform build caches, vendor binaries и Git history исключаются. Images/dependencies и pinned vendor binary восстанавливаются через проверенный install script. Ранний проверочный архив содержал минимальный обязательный набор данных и конфигурации.

OAuth access/refresh tokens входят в архив только внутри encrypted vault, а весь архив дополнительно защищён GPG. При восстановлении старая rotating OAuth-сессия **не активируется**: на существующем VPS сохраняются текущие credentials и keys; на новом VPS выполняется новый вход ChatGPT. Это предотвращает повторное использование устаревшего refresh token.

## Данные рабочего цикла

- PostgreSQL хранит названия и режимы сессий, серверные черновики сообщений и `review_drafts`; миграция `003_workflow.sql` добавляет эти поля, не заменяя историю Codex.
- `manager/registry.json` сохраняет связи native threads, последние планы и режим доступа agent-контейнера. `manager/preview/` хранит команды запуска и выбранные среды.
- HOME выбранного Shell/Agent содержит `.local/state/smaartex-preview` с журналом и служебным состоянием. После восстановления процесс нужно запустить заново: PID из архива не означает работающий сервер.
- Несохранённый текст Monaco, черновик ещё не созданной сессии и настройки панелей находятся в браузере и не входят в серверный архив. Перед backup сохраните файлы и дождитесь сохранения серверных черновиков.

После восстановления проверьте беседу и черновики, переход «Обсудить → План → Делать», Git status, запуск preview и его отдельный origin. Текущие адреса: `https://code.smaartex.com` и `https://<workspace-id>.preview.smaartex.com`. Проверьте `PUBLIC_HTTPS=1`, Cloudflare DNS secret и постоянные каталоги сертификатов. При возврате к прежней версии приложения восстанавливайте согласованно images, `.env` и Caddy/Compose-конфигурацию; добавочные поля миграции можно оставить в БД. Возврат к SSH-режиму описан в [public-https.md](public-https.md).

## Создание backup

```sh
cd /opt/smaartex-code
./scripts/backup.sh
```

Скрипт блокирует параллельные backup/restore, останавливает изменяющие сервисы и активные workspace, делает dump и шифрует tar через GPG AES256. PostgreSQL остаётся запущенным. После выполнения или ошибки trap возобновляет платформенные сервисы и ранее активные workspace, удаляя временный dump. Терминалы/turns могут прерваться: выбирайте окно обслуживания.

Результат: `/srv/smaartex-code/backups/<UTC-timestamp>.tar.gpg` и соответствующий `.sha256`. Простая проверка файла:

```sh
cd /srv/smaartex-code/backups
sha256sum -c <UTC-timestamp>.sha256
```

Хеш выявляет повреждение файла; криптографическая проверка зашифрованного содержимого выполняется при расшифровке GPG.

Ключ находится в `/srv/smaartex-code/secrets/app/backup_key`. Владелец должен сохранить **отдельную защищённую копию этого файла вне VPS** и копии encrypted archives на другом носителе. Ключ внутри зашифрованного архива не поможет открыть архив после потери VPS. Не публикуйте ключ, не передавайте его аргументом командной строки и не кладите рядом с архивом в публичное хранилище. Локальный `smaartex-backup.timer` включён: ежедневно 03:00 UTC с задержкой до 5 минут. Внешняя репликация требует отдельной настройки; локальный timer не создаёт внешнюю копию.

## Проверка без замены рабочих данных

```sh
cd /opt/smaartex-code
./scripts/restore.sh /srv/smaartex-code/backups/<UTC-timestamp>.tar.gpg --verify-only
```

Скрипт расшифровывает архив в root-only staging directory, проверяет допустимые пути и типы элементов, восстанавливает dump в отдельную временную БД `smaartex_restore_verify`, проверяет доступность таблицы workspaces и удаляет временную БД/staging. Рабочая БД не заменяется. Это проверка архива и БД; полноценная проверка конкретного проекта также должна сравнить marker/file contents и открыть восстановленный workspace.

`tests/backup-extract.test.mjs` отдельно проверяет сохранение абсолютных container symlinks Python venv, обычных файлов и hardlinks, а также отказ при traversal, symlink-ancestor и специальных файлах. Links сохраняются как данные и никогда не обходятся при извлечении.

## Полное восстановление на текущем VPS

1. Убедитесь, что никто не редактирует проекты; сделайте актуальный backup текущего состояния.
2. Проверьте нужный архив через `--verify-only`.
3. Выполните:

   ```sh
   cd /opt/smaartex-code
   ./scripts/restore.sh /srv/smaartex-code/backups/<UTC-timestamp>.tar.gpg
   ```

4. Скрипт запросит буквальное `RESTORE`. После подтверждения он остановит приложение/workspaces, удалит только managed workspace containers, сохранит прежние каталоги и dump в `backups/pre-restore-<timestamp>`, восстановит данные и БД, вернёт владельцев файлов, запустит Compose и аннулирует application/preview sessions.
5. Войдите снова. Проверьте проекты, Git identity, preview, историю Codex, состояние ChatGPT и `./scripts/healthcheck.sh`.

Registry/workspace directories берутся из выбранного архива. Обычный restore сохраняет текущую версию исходников приложения, восстанавливая `.env` и Caddyfile; archived source snapshot предназначен также для контролируемого disaster-recovery bootstrap, а не автоматического downgrade кода. Runtime containers воссоздаются при открытии workspace. `chown -hR` не следует symbolic links. Текущие OAuth/cryptographic secrets сохраняются; архивные secrets помещаются только в root-only `pre-restore-.../restored-secrets` для контролируемого разбора. Не копируйте старый `oauth-record` обратно в активный vault.

`pre-restore-*` содержит чувствительные plaintext данные (включая Git credentials) и доступен только root. Это временный локальный recovery checkpoint, а не безопасный формат внешнего хранения. После успешной проверки создайте новый encrypted backup и удалите checkpoint в согласованное окно обслуживания. На SSD/CoW-файловых системах обычное удаление не является гарантированным физическим стиранием старых блоков.

Если процесс восстановления завершился ошибкой после остановки сервисов, не начинайте новые записи: сохраните staging/error evidence без секретов, проверьте свободное место и состояние PostgreSQL. `pre-restore-*` содержит прежние каталоги и dump для ручного возврата. Не выполняйте слепое повторное восстановление поверх частично заменённых данных.

## Восстановление после потери VPS

1. Подготовьте совместимый Linux/Docker host и проверенную копию исходников/зависимостей. Установите платформу с новым набором application service keys.
2. Передайте encrypted archive и его hash по SSH. Отдельно передайте сохранённый `backup_key` в защищённый root-only файл с mode 0600.
3. Запустите PostgreSQL и инфраструктуру, затем `restore.sh ... --verify-only` и полное восстановление. Если `install.sh` ещё не выполнен, сначала создайте каталоги и сервисные образы; restore использует уже работающий PostgreSQL.
4. До запуска публичного Caddy восстановите или создайте Cloudflare DNS token с правами только на нужную зону; сохраните его в `/srv/smaartex-code/secrets/app/cloudflare_api_token` с mode 0600. `restore.sh` сохраняет архивные secrets в recovery-каталоге для ручного разбора, но не активирует их автоматически. Для другого VPS замените IP/interface в публичном Compose и firewall, обновите DNS. Проверьте `.env`, DNS/TLS, доступные resources, версии images и root-only права.
5. Введите новый ChatGPT OAuth consent через админку; старый refresh token из backup не используйте. User Git credentials будут восстановлены из user directories, если их удалённая авторизация всё ещё действительна.
6. Откройте один тестовый workspace, проверьте marker, Git author, чтение/запись, terminal и history resume. Реальный inference требует нового ChatGPT подключения.

Публичный Caddy нужно собрать из `infra/caddy.Dockerfile` до восстановления. На текущем VPS `PUBLIC_CONTROL_IMAGE` и `PUBLIC_PREVIEW_IMAGE` указывают на локальный снимок `smaartex-platform:public-runtime-20261009`; обычный backup не включает Docker images. При переносе восстановите этот снимок из отдельной защищённой копии либо соберите согласованную версию platform image и обновите оба pin. Каталоги Caddy входят в новые архивы; старые архивы без них остаются совместимыми и потребуют выпуска сертификатов заново.

Для переносимого bootstrap сохраняйте также исходники с lockfiles, закреплённые версии/digests images, спецификацию и отчёт. Наличие только `/var/lib/docker` не заменяет backup persistent directories.

The encrypted archive also includes `/opt/smaartex-code` source, lockfiles and deployment configuration, excluding `node_modules`, `.next`, vendor binaries and Git object storage. A fresh VPS can extract this source into a private staging directory and install the pinned dependencies. `restore.sh` restores data and runtime configuration while retaining the currently installed application source; use the source revision from the archive when recovering a matching older release.

## Однократная приёмка после реального reboot

`scripts/verify-reboot-acceptance.sh` не перезагружает VPS. Режим `--prepare` выполняет read-only проверку, сохраняет текущий kernel boot ID и ставит root-only marker для **одной** будущей проверки. Нужен ранее успешный `tests/refresh-live.mjs`; текущие OAuth credentials скрипт не читает. Подготовка и установка unit выполняются отдельно от решения о reboot:

```sh
install -m 0644 /opt/smaartex-code/infra/smaartex-reboot-acceptance.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable smaartex-reboot-acceptance.service
/opt/smaartex-code/scripts/verify-reboot-acceptance.sh --prepare
/opt/smaartex-code/scripts/verify-reboot-acceptance.sh --check
```

`--check` не запускает модели и не меняет предыдущий результат. На том же boot ID `--run` возвращает `NOT_RUN` и оставляет marker; это не подтверждение reboot. После отдельно выполненной настоящей перезагрузки systemd дождётся платформы, проверит сохранность данных и выполнит существующий `tests/refresh-live.mjs` без `--wait`: старые сессии A/B должны реально выполнить прежние Node smoke programs. Новая OAuth-авторизация не создаётся; используется уже подтверждённая ротация. Занятые пользовательские workspace не останавливаются, а тестовые возвращаются в исходное состояние существующим acceptance-скриптом.

Проверка ограничена таймаутами. После реального завершённого, неуспешного или прерванного прогона marker снимается; повторные загрузки не вызывают новые model requests. `ExecStopPost` сохраняет `FAIL` при прерывании, если основной процесс не успел записать результат. При принудительном завершении состояние тестовых runtime помечается `UNCONFIRMED` и требует проверки; успех в таком случае не заявляется.

Результат: `/opt/smaartex-code/tests/reboot-live-evidence.json`; закрытая копия и логи: `/srv/smaartex-code/logs/reboot-acceptance-*`. В них нет OAuth tokens, паролей или raw model transcripts. Проверить после повторного SSH-подключения:

```sh
cat /opt/smaartex-code/tests/reboot-live-evidence.json
systemctl status smaartex-reboot-acceptance.service --no-pager
```

Fixture-тесты механизма не являются live-приёмкой: `python3 /opt/smaartex-code/tests/reboot-acceptance.test.py`. Изменение `DEPLOYMENT_REPORT.md` на `PERSIST-02 PASS` допустимо только после результата `PASS` с различающимися реальными boot ID и успешной новой inference в обеих существующих сессиях.
