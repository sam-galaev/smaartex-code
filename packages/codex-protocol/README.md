# Типы протокола Codex app-server

В `generated/` хранится используемая менеджером часть типов, сгенерированных Codex app-server. Версия генератора указана в [package.json](package.json). В набор входят сведения о клиенте, ответ на инициализацию и типы события `thread/tokenUsage/updated`. При подключении менеджер проверяет платформу runtime и путь `CODEX_HOME`. [Реализация моста](../../services/workspace-manager/src/codex.ts)

## События приложения

Мост сопоставляет ответы JSON-RPC с ожидающими вызовами, а события — с нативными идентификаторами потоков и ходов. Клиент получает `runtime/connected` с эпохой подключения, номером последовательности, состоянием активности и снимками потоков. Повторное подключение восстанавливает состояние без повторной отправки хода. Запросы пользовательского ввода относятся к конкретному потоку и эпохе. Менеджер сериализует остановку принятого хода с его нативным событием запуска.

Для `runtime/contextUsageUpdated` используется `last.totalTokens` вместе с `modelContextWindow` соответствующего потока. Последнее измерение и его ревизия сохраняются в состоянии менеджера. Планирование и роли задаются приложением через `packages/shared/workflow.ts`. [Отображение контекста](../../docs/context-usage.md) · [Политика Codex](../../docs/CODEX_COMPATIBILITY.md)

## Обновление типов

При обновлении закреплённого протокола используйте бинарник проверяемой версии и отдельный временный каталог. Команды выполняются из корня репозитория в сборочном окружении с бинарником `vendor/codex` нужной платформы.

```sh
protocol_dir=$(mktemp -d)
mkdir -m 700 "$protocol_dir/home"
CODEX_HOME="$protocol_dir/home" vendor/codex app-server generate-ts --out "$protocol_dir/generated"
```

Перенесите используемые типы вместе с их импортами, сверьте изменения схемы и версию пакета. Проверьте `npm run typecheck`, `node --import tsx --test tests/context-usage.test.mjs tests/manager-bridge-transport.test.mjs tests/manager-turn-interrupt.test.mjs` и совместимость с самим app-server на изолированном образе. [Проверка кандидата](../../docs/CODEX_COMPATIBILITY.md)
