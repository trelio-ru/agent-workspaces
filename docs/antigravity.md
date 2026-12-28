# Google Antigravity

При первой установке Fippo подключает удалённый MCP `fippo` и локальный MCP
`fippo-remote-skills`. При обновлении сохраняются прежние имена серверов,
в том числе `trelio` и `trelio-remote-skills`. Подписанный рантайм работает
локально. Перед запуском загрузчик проверяет пакет.

## Установка

Нужны Node.js 22+ и отдельная установка Git 2.28+. Клонируйте
[официальный репозиторий](https://github.com/trelio-ru/agent-workspaces)
и выполните команду из корня рабочей копии.

```bash
node scripts/install-antigravity.mjs
```

По умолчанию установщик создаёт каталог
`~/.gemini/config/plugins/fippo-agent-workspaces`. Если уже есть управляемая
установка `trelio-agent-workspaces`, он обновляет её на месте. Для установки
в проект передайте `--destination <workspace>/.agents/plugins/fippo-agent-workspaces`.
Для CLI используйте отдельный каталог
`~/.gemini/antigravity-cli/plugins/fippo-agent-workspaces`. Не создавайте две
активные копии в одном клиенте. В настройках MCP используются абсолютные
пути. При переносе плагина или смене пути к Node.js повторите установку.

После установки перезагрузите Antigravity и проверьте оба MCP в Customizations.
Завершите OAuth для `fippo` с клиентом `fippo_antigravity_agent_workspaces_v1`
или для прежнего `trelio` с клиентом `trelio_antigravity_agent_workspaces_v1`.
Оба используют адрес возврата `https://antigravity.google/oauth-callback`
без секрета клиента. Войдите в браузере и подтвердите доступ самостоятельно,
не передавайте агенту токены и коды. Установщик не читает и не меняет хранилища
OAuth или общий `mcp_config.json`. При обновлении действующий вход сохраняется.

Установщик сверяет контрольные суммы всех файлов и повторяет проверку перед
заменой. Изменённая или сторонняя папка сохраняется без изменений. При сбое
замены установщик восстанавливает прежний каталог. Хуки и навыки настройки
Codex и Claude в Antigravity не копируются.

## Продолжение по событию

Подписки в Antigravity App требуют совместимого сервера и подписанного
рантайма. После их выпуска запустите в репозитории следующую команду.

```bash
node scripts/install-antigravity.mjs --subscriptions
```

Перезапустите приложение и подтвердите новую привязку устройства в Fippo
для отдельного локального профиля Antigravity. Установщик сохраняет
прежнюю привязку. При следующих обновлениях флаг можно опустить.
Обычная первая установка оставляет подписки выключенными для совместимости
с прежним рантаймом. Флаг доступен только для глобального плагина App
в `~/.gemini/config/plugins/`. Установка внутри проекта и отдельная установка
CLI не подключают этот механизм.

Включённый плагин использует [PreToolUse](https://antigravity.google/docs/hooks/)
для определения чата, в котором агент оформляет подписку. При совпадении
по подписке [фоновый процесс](https://antigravity.google/docs/sidecars/)
передаёт событие в тот же чат. Для доставки оставьте приложение запущенным.
При отключении плагина Antigravity останавливает его фоновый процесс.

Оба компонента запускаются через тот же загрузчик, что и локальный MCP.
Для локального сервера и фонового процесса выделен профиль `antigravity`.
Установщик не меняет общие хуки, права агента и настройки других проектов.

## Допуск и проверка

Antigravity имеет собственное `antigravityAction` в company runtime policy.
Модель и effort неизвестны; такое подключение не подтверждает их. Запрет
`OAUTH_CLIENT_DENIED` требует решения администратора, а не имитации Cursor/Codex
или ручного proof. OAuth scopes, module/object ACL, bridge pairing и encryption
device grant остаются независимыми.

После OAuth прочитайте `list_companies`, выберите exact company и следуйте её
server-selected content route. Protected read и local MCP проверяются отдельно.
Диагностика принимает `clientKind=antigravity`, `intent=diagnostics`; она не
проверяет foreign hooks и не настраивает managed binding. Материалы сохраняются
только в выданной bridge папке. Не создавайте тестовые задачи/Workspace/Run.

## Shell boundary и rollout

Native root manifest и MCP registration нужны клиенту до загрузки runtime.
Именно поэтому это shell-owned compatibility change, который невозможно
доставить backend instruction или signed runtime. Loader/verifier ABI остаётся
прежним; minimum старых клиентов не повышается. Installer tests проверяют native
registration, прежний loader, отсутствие чужих hooks и сохранение human edits.

До публикации установщика сервер должен поддерживать допуск подписок,
а подписанный рантайм должен принимать команды `bridge antigravity-subscription-hook`
и `bridge antigravity-subscription-host`. Клиент читает `hooks.json` и
`sidecars/fippo-watch/sidecar.json` при загрузке плагина до первого запроса MCP.
Поэтому для добавления этих файлов требуется обновить саму установку.
При rollback остановите новую установку; прежние Codex/Claude/Cursor manifests,
глобальная авторизация и runtime minimum сохраняют совместимость. Полный smoke
установленного Antigravity и наличие MCP Apps проверяются после rollout: source
и API tests не доказывают поведение конкретной версии клиента.

Источники: [native plugins](https://antigravity.google/docs/plugins),
[MCP/OAuth](https://antigravity.google/docs/mcp).
