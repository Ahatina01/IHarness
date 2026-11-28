# OpenCode Studio — прогресс

Дата проверки — 28 ноября 2026 года. Текущий этап — базовая сборка. Пользователь подтвердил план и поручил сперва собрать приложение и проверить его запуск.

## Источник

- OpenCode `v2.4.2` от 26 ноября 2026 года, коммит `fc31a485317970bcf6be7b431a9830aaef875731`. На момент проверки он стоял первым в списке релизов OpenCode. Адрес `releases/latest` возвращал релиз из линии 1.x. [Список релизов](https://github.com/anomalyco/opencode/releases) · [Релиз v2.4.2](https://github.com/anomalyco/opencode/releases/tag/v2.4.2)
- Снимок распакован в `opencode-2.4.2/`. Сохранён официальный архив `upstream-v2.4.2.tar.gz`, скачанный по полному SHA коммита. Размер 88 330 514 байт. Локальный SHA-256 `81F3D918C5CB1D59CB8D0B333AC485AEE57DD5A3AC37BCFC005CDA473CF8E9B6`. Этот хеш фиксирует скачанный файл для повторной сверки. [GitHub Source Archive](https://codeload.github.com/anomalyco/opencode/tar.gz/fc31a485317970bcf6be7b431a9830aaef875731)
- Проверены 14 161 обычный файл по размеру и содержимому, в том числе SHA-256 для непустых файлов. Windows не создала 29 символических ссылок. Они представлены локальными копиями целей внутри снимка, совпадение каждой копии проверено по SHA-256. Архив сохраняет метаданные исходных ссылок. Первая попытка shallow clone была прервана, временный каталог удалён. Версия в корневом манифесте — `2.4.2`.

## Проверка компьютера

| Компонент | Что обнаружено | Что потребуется после подтверждения |
| --- | --- | --- |
| Windows | Windows 11 Pro 25H2, x64, сборка `26200.9974` | Проверить сборку и чистый запуск на Windows 11 x64. |
| Git и PowerShell | Git `2.54.0.windows.1`, PowerShell `7.6.9` | Можно использовать для локальной сборки и диагностики. |
| Node.js и npm | Node `20.17.0`, npm `10.8.2` | Подготовить локальный Node 24 LTS по upstream CI. Текущая версия ниже задокументированного минимума Vite 8. [CI OpenCode](https://github.com/anomalyco/opencode/blob/v2.4.2/.github/actions/setup-bun/action.yml) · [Vite](https://vite.dev/guide/#scaffolding-your-first-vite-project) |
| Bun | Команда в PATH и стандартная пользовательская установка не обнаружены | Подготовить локальный Bun `1.4.4`, закреплённый в upstream. |
| Visual Studio и SDK | Visual Studio Community 2022 `17.14.37516.0`, MSVC `14.44.35207`, Windows SDK `10.0.26100.0`. Найдены `cl.exe` и `rc.exe` | Проверить сборку в developer environment. |
| Python и Rust | Python Launcher найден, `py -3` не находит интерпретатор. `rustc` и `cargo` в PATH и типовом каталоге не обнаружены | Проверить Python для нативной сборки по `node-gyp`. Rust понадобится, если потребуется пересобрать нативные вспомогательные компоненты, по которым upstream обычно поставляет бинарники. |
| WebView2 | Установлен | Desktop 2.4.2 использует Electron с комплектным Chromium. WebView2 не является зависимостью выбранной архитектуры. |
| Ollama | Исполняемый файл в PATH и типовом каталоге не обнаружен | Проверить доступный локальный сервер и модель на этапе интеграции. |
| Windows Sandbox | `WindowsSandbox.exe` по стандартному пути не обнаружен. Редакция Pro поддерживает эту возможность при выполнении системных требований | Проверить наличие компонента, виртуализацию и пригодность AppContainer. Реальная изоляция на этом ПК пока не подтверждена. [Требования Windows Sandbox](https://learn.microsoft.com/en-us/windows/security/application-security/application-isolation/windows-sandbox/) |

Системный OpenCode не запускался. Его конфигурация и ключи не проверялись. Зависимости не устанавливались, настройки Windows не менялись, платные запросы не выполнялись.

## Что подтвердил исходный код и документация

- Desktop использует Electron 44.9.1, Vite 8 и electron-builder. Production-сборка берёт CLI из `packages/cli/dist`, а штатный Desktop умеет обнаружить уже работающую фоновую службу. Для Studio потребуется отдельная регистрация службы и отдельные корни XDG, включая защиту от случайного подключения при отладке. [Desktop build](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/desktop/script/build.ts) · [Background service](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/desktop/src/main/service/background-service.ts)
- Есть русские словари, UI-функции терминала, просмотра файлов и ревью, а также полнотекстовый индекс истории SQLite FTS5. Инструмент `patch` подготавливает `diff` и `files` в метаданных запроса разрешения до записи. Это готовые части для повтора в Studio. Требуют проверки остальные инструменты редактирования, прямые маршруты исполнения и поведение при внешней правке. [Русская локализация](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/app/src/runtime/i18n/ru.ts) · [Индекс сессий](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/session/search-index.ts) · [Patch](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/tool/plugin/patch.ts)
- V2 сохраняет данные авторизации через `credential.value` в SQLite. Для ключей Studio нужен адаптер Windows-хранилища и проверка логов, среды и базы. Официальный Go API документирует три метрики, статусы и время сброса, но не даёт денежного остатка или названия тарифа в этом ответе. Проверка живого ответа с ключом пока не выполнялась. [Хранилище upstream](https://github.com/anomalyco/opencode/blob/v2.4.2/packages/core/src/credential.ts) · [Go Usage](https://opencode.ai/docs/console/go/#usage)
- Правила OpenCode ограничивают распознанные операции и пути. Штатный shell при запуске на хосте получает права пользователя Windows. Песочница Electron ограничивает renderer, а граница выполнения агентских команд требует отдельных проверок Windows Sandbox или AppContainer. [OpenCode Permissions](https://opencode.ai/docs/permissions/#directories) · [AppContainer](https://learn.microsoft.com/en-us/windows/win32/secauthz/appcontainer-isolation)

## Статус этапов

| Этап | Статус |
| --- | --- |
| 0. Исследование | Исходники, среда, контракты и документы проверены. План подтверждён. |
| 1. Базовая сборка и профиль | В работе. Исходный снимок служит базой локального Git-репозитория. |
| 2. Разрешения и системная изоляция | Запланирован. Пригодность AppContainer и Windows Sandbox для PTY и дочерних процессов проверяется на этом этапе. |
| 3. Провайдеры и Go | Запланирован. Живые проверки зависят от доступных провайдеров и отдельного согласования платного inference. |
| 4. Чат и локализация | Запланирован. |
| 5. Файлы, Git, терминал и ревью | Запланирован. |
| 6. Упаковка и README | Запланирован. |
| 7. Итоговая проверка | Запланирован. |

[Спецификация](SPEC.md) · [План реализации и критерии проверок](PLAN.md)
