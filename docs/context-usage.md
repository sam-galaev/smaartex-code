# Использование контекстного окна сессий

Обновление развёрнуто 9 октября 2026 в `workspace-manager` и `web`. В открытой сессии индикатор расположен возле поля ввода. Подсказка доступна мышью, клавиатурой и нажатием; она показывает токены, размер окна и время измерения. Предупреждение включается от 80%, критический цвет — от 95%. Фактический процент может превышать 100%, полоса ограничена 100%.

## Откуда берутся данные

Codex `0.161.0` сообщает `thread/tokenUsage/updated`. Bridge нормализует последнее измерение в `ContextUsage`: `usedTokens`, `contextWindow`, `turnId`, `updatedAt`, `revision`. Используется `tokenUsage.last.totalTokens`, делённый на положительный `modelContextWindow`. Кешированные и reasoning-токены отдельно не прибавляются; накопленный расход сессии не определяет заполнение окна.

Нормализованное событие `runtime/contextUsageUpdated` обновляет кеш браузера для соответствующего native thread ID. HTTP-чтение и `runtime/connected` включают `contextUsage`; номер ревизии защищает новое значение от запоздалого ответа или replay. Измерения сохраняются через текущую очередь атомарной записи в `threadContextUsage` файла `/srv/smaartex-code/manager/registry.json`. Они доступны после переподключения, вытеснения исходного события из буфера и пересоздания bridge.

Для старых сессий история rollout не сканируется: индикатор показывает «нет данных» до следующего измерения. Неизвестный или неположительный лимит убирает процент, сохраняя число токенов. Некорректные числовые данные отбрасываются. После уплотнения новое значение может стать меньше предыдущего. Выбор модели не пересчитывает старое измерение; новый размер окна принимается вместе с новым событием Codex.

Субагенты сохраняют собственные native thread IDs и не заменяют контекст основной сессии. Архивирование удаляет сохранённое значение и его replay-события. Замена пустого native thread не переносит измерение на новый ID. При отключении соединения индикатор сохраняет последний результат с соответствующей пометкой. Черновик и ожидаемые будущие токены в показателе не учитываются.

## Проверки

```sh
npm run typecheck
npm run typecheck --workspace @smaartex/web
npm run test:workflow
npm run test:runtime
npm run build --workspace @smaartex/web
```

`tests/context-usage.test.mjs` входит в `test:workflow` и проверяет расчёт, неизвестный лимит, пороги, переполнение, уплотнение, изоляцию сессий/субагентов, гонки ревизий, восстановление после перезапуска, архивирование и замену ID.

Браузерные тесты можно запускать против отдельного Next-сервера (по умолчанию `http://localhost:3100`) или текущего HTTPS-адреса приложения:

```sh
WORKBENCH_TEST_URL=https://code.smaartex.com node apps/web/tests/context-usage.mjs
WORKBENCH_TEST_URL=https://code.smaartex.com WORKBENCH_TEST_PREVIEW_URL=https://fixture.preview.smaartex.com node apps/web/tests/workbench.mjs
scripts/healthcheck.sh
```

Браузерные сценарии подменяют API и WebSockets фикстурами и не меняют пользовательские проекты. Они проверяют поставляемый UI, включая обновления, гонку с HTTP-чтением, переключение сессий, reconnect, reload, доступ с клавиатуры и ширину 390 px. `WORKBENCH_TEST_PREVIEW_URL` задаёт отдельный тестовый preview origin, разрешённый текущей CSP; по умолчанию используется `http://preview.smaartex.localhost:8081`. Playwright берётся из `PLAYWRIGHT_MODULE` либо `/tmp/smaartex-browser-compat/node_modules/playwright/index.mjs`. Эти проверки не расходуют квоту ChatGPT и не подтверждают новый inference-запрос.

## Выпуск и откат

Развёрнуты только `workspace-manager` и `web`. Перед выпуском все три существующие среды были остановлены и не выполняли задач; после выпуска их состояние сохранилось. Данные PostgreSQL, история Codex и настройки workspace не мигрировались. Web Dockerfile теперь сохраняет структуру монорепозитория и включает общий модуль `packages/shared/context-usage.ts`; standalone-сервер запускается из `apps/web/server.js`.

Резервная копия: `/srv/smaartex-code/backups/20261009T125602Z.tar.gpg`; соответствующий `.sha256` проверен. Прежние образы сохранены под тегами `pre-context-window-20261009T125602Z`. Manifest находится в `/srv/smaartex-code/backups/context-window-20261009T125602Z/release.json`, проверочный отчёт — в [tests/context-usage-deployment-evidence.json](../tests/context-usage-deployment-evidence.json).

Для отката сначала убедитесь в отсутствии активных задач/терминалов, затем восстановите теги и пересоздайте два сервиса:

```sh
docker tag smaartex-platform:pre-context-window-20261009T125602Z smaartex-platform:1.0.0
docker tag smaartex-web:pre-context-window-20261009T125602Z smaartex-web:1.0.0
scripts/compose.sh up --detach --no-deps --no-build --force-recreate workspace-manager web
scripts/healthcheck.sh
```

Дополнительное поле `threadContextUsage` можно оставить в registry: прежняя версия его игнорирует. Восстановление всей резервной копии для отката индикатора не требуется. Сохранённые образы и резервную копию не удаляйте до завершения периода наблюдения за выпуском.
