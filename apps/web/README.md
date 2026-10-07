# Smaartex Code web

Русский интерфейс Next.js 16.4 / React 19.3. Страницы: вход, проекты и корзина, IDE, управление внутренними профилями, подключение ChatGPT, состояние системы.

```sh
npm install
npm run build --workspace @smaartex/web
npm run typecheck --workspace @smaartex/web
```

Docker build использует собственный `apps/web/package-lock.json`; development monorepo использует корневой lock. При изменении web dependencies обновляйте оба lock: из корня `npm install`, затем в `apps/web` — `npm install --package-lock-only --ignore-scripts --workspaces=false`.

Редактор и все workers Monaco включены в локальную сборку, внешних CDN нет. Webpack заменяет vendored DOMPurify Monaco на установленную исправленную версию 3.4.16. Одного npm override для vendored bundle недостаточно. `public/monaco` и AMD loader намеренно не используются.

Monaco самостоятельно хранит текущий текст, React сохраняет snapshot для dirty/save. После инструментов Codex автоматически обновляются чистые открытые файлы. Несохранённые изменения остаются в браузере; кнопка «Перезагрузить файл» требует подтверждения перед их отменой.

Предпросмотр использует свежий одноразовый билет и отдельную вкладку с origin `<workspace UUID>.localhost:8081`. Временный SSH-доступ требует `-L 8080:127.0.0.1:8080 -L 8081:127.0.0.1:8081`. Origin основного интерфейса — `http://127.0.0.1:8080`. В настройках проекта можно выбрать Shell или Agent в качестве источника preview. Cookie приложения никогда не используется как preview cookie.

JSON API и WebSockets проксируются Caddy. Никаких credentials в localStorage, query-параметрах WebSocket или логах. Mutation запросы используют CSRF; upgrade использует HttpOnly cookie + проверку Origin на сервере. Повторное соединение восстанавливает историю и последовательность событий, но не повторяет turn/start.

`tests/browser.mjs` — интеграционный browser smoke для подготовленного acceptance окружения. Он читает тестовый пароль из защищённого файла без вывода, проверяет реальный login, страницы администратора, создание и сохранение файла Monaco, команду xterm, origin и cookie preview. Тест требует установленных Playwright/Chromium и запущенных серверных acceptance fixtures; результат без секретов записывается в `/tmp/smaartex-browser-results.json`.
