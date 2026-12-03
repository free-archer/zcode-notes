# zcode-notes — панель «Заметки» для ZCode

Рынок ZCode с одним плагином — [`plugins/zcode-notes`](plugins/zcode-notes/):
черновики промтов и заметки на то время, пока модель занята или мысль ещё не
сформулирована. Кнопка **Заметки** стоит в левой навигации ZCode; у каждой
заметки — «Скопировать», «Передать в чат» (только прикрепляет текст к полю
ввода, без отправки) и «Удалить».

Подробное описание, устройство и тесты — в
[plugins/zcode-notes/README.md](plugins/zcode-notes/README.md).

## Установка в ZCode

Нужны Node.js 20+ в `PATH` и ZCode Desktop с поддержкой слотов расширений
(там же, где работает кнопка «1C Explorer» в навигации).

1. **Plugin Marketplace → Add → Add Plugin Marketplace** → указать репозиторий:

   ```text
   free-archer/zcode-notes
   ```

2. **Personal → zcode-notes-market → Заметки → Install**.
3. Полностью закрыть и открыть ZCode. В левой навигации появится **Заметки**.

Вариант из локального каталога — клонировать репозиторий и добавить в
**Add Plugin Marketplace** его корень (каталог с `marketplace.json`).
ZCode копирует локальный каталог целиком, вместе с
`server/node_modules`, поэтому для установки предпочтительнее репозиторий.

## Состав

```text
marketplace.json          каталог рынка zcode-notes-market
plugins/zcode-notes/      плагин: MCP-сервер с хранилищем заметок и панель
```

## Лицензия

MIT — [LICENSE](LICENSE). Панель использует сборку MCP Apps SDK, её лицензия —
[plugins/zcode-notes/ui/vendor/LICENSE-ext-apps](plugins/zcode-notes/ui/vendor/LICENSE-ext-apps);
значки Lucide — [plugins/zcode-notes/ui/vendor/LICENSE-lucide](plugins/zcode-notes/ui/vendor/LICENSE-lucide).
