# Agent Workspace Runtime

## Содержание

- Запуск локального bridge
- Выбор scope
- Локальные вложения
- Контекст и файлы
- Read-only inspection без Run
- Agent Run
- Task-scoped результат
- Blocker и продолжение
- Restore и cleanup

## Запуск локального bridge

Local MCP facade запускает bundled bridge через текущий `process.execPath` и
точный entrypoint загруженного плагина. Каждому дочернему процессу передаётся
явный `cwd`: проверенный `workingDirectory` операции, если он задан, иначе
корень загруженного плагина. Удалённый после обновления `cwd` долгоживущего
host-процесса не наследуется; `cwd` самого host не меняется.

Перед запуском проверяется наличие той же папки плагина и файла entrypoint.
Если их больше нет, `trelio_workspace_action` возвращает
`TRELIO_PLUGIN_RESTART_REQUIRED` с `requiredAction: restart_client` и
`reason: loaded_plugin_unavailable`. Нужно полностью перезапустить owning
Codex/Claude Code, чтобы загрузить установленную версию. Поиск другой версии
в cache, подмена Node, OAuth reset и повтор операции в старом host не являются
восстановлением. При `ENOENT` самого spawn наличие файлов проверяется ещё раз
для гонки с обновлением, без повторного запуска команды. Отсутствие явно
указанной рабочей папки, отказ доступа и ошибка уже запущенного child сохраняют
обычный путь ошибки; пользовательская отмена остаётся приоритетной.

## Выбор scope

Локальный Fippo-блок `AGENTS.md` задаёт company/control-plane binding и место
для новых локальных roots, но не выбирает identity writable Workspace
автоматически. Workspace-контекст ищется без project-фильтра, потому что
полезные связи могут быть межпроектными.

Папка онбординга – отдельная обычная non-Git точка входа. Она не связывает
репозиторий с Fippo: контекст приходит из правил компании и выбранного проекта,
точной задачи или папки. Строго пустую Git-оболочку,
которую успел создать host, onboarding отделяет recoverable-переименованием
`.git` и сообщает путь резервной копии. При любом коммите, remote, ref,
tracked/staged-файле, parent worktree или неоднозначном состоянии настройка не
меняет репозиторий и требует отдельную папку без Git. Standalone Git нужен
bridge для его временных и Run-репозиториев, а не самой папке онбординга.

Production bridge использует `https://fippo.to` как canonical control plane.
Резервный адрес загрузчика `https://fippo.ru` применим только к публичной
проверке обновлений при сбое DNS и загрузке соответствующего подписанного
пакета. Он не получает авторизованные запросы bridge.
После compatibility он делает один authenticated content-free routing lookup по
exact company slug либо Workspace UUID. Ответ переводит data requests на
`https://e2ee.trelio.ru` только для live state `encrypted`; plain, transition и
failed state не меняют origin. Выбранный alternate сохраняется в private Run
metadata и применяется ко всем последующим Workspace/company-context/payload
операциям, тогда как OAuth, pairing, compatibility и Agent Secrets остаются на
canonical origin. Любой другой hostname или URL с path/query/credentials
отклоняется до отправки bearer token.

- у каждой задачи не больше одной основной папки;
- именованная папка имеет primary owner – один проект или
  компанию – и может дополнительно связываться с любым числом проектов и задач
  той же компании;
- один Run всегда записывает ровно в одну папку; остальные выбранные
  папки закрепляются только как read-only context.

Project-wide материал по умолчанию сохраняется в папке проекта. Материал,
который действительно нужен нескольким проектам, можно связать с каждым из них,
не меняя primary project и закрепляемые правила. Company owner выбирается только
для контекста, безопасного для всех активных участников компании.

Если дана canonical task URL или exact coordinates, агент читает задачу
напрямую. Иначе он отправляет одним каноническим `search` до пяти отдельных
лексических вариантов в exact company scope. Один ответ объединяет проекты,
активные и архивные задачи, task comments, именованные папки и accepted
Workspace files с exact metadata, а также доступные наборы регулярных работ.
Набор ищется по названию/описанию, активным пунктам, manual comments и именам
закреплённых файлов; system events исключены. Результаты группируются по набору,
а discussion evidence сохраняет exact comment anchor. Архивная папка остаётся в поиске с
меткой `[Архив]` и `workspaceState=archived`, но доступна только для чтения;
обычный inventory скрывает его без `includeArchived=true`. Агент читает relevant
документы, проверяет одну вероятную задачу через `get_task`, а 2-20 уже известных exact-задач –
одним `get_tasks`; повторять `get_task` для такого набора нельзя. Агент не
выбирает цель по одному похожему заголовку.
`search_tasks` и `search_agent_workspace_files` нужны только для task-only или
Workspace-only уточнения, а не как обязательная последовательность; их defaults
равны соответственно 10 и 5 результатам. Inventory компаний, проектов,
папок, реестров, регулярных работ и knowledge-base pages приходит по 20
элементов с явным `hasMore`: агент продолжает страницы только когда полнота
каталога влияет на точный выбор.

Если backend вернул structured `MCP_SEARCH_TIMEOUT`, соединение с Fippo уже
состоялось: это ограничение времени read-only SQL, а не HTTP 504, OAuth или
Hooks. Агент не повторяет тот же широкий поиск три раза. Допустим один более
узкий retry с exact `companySlugs`, максимум двумя сильнейшими отдельными
формулировками и `projectSlugs` только для уже известной task-only границы. Если
scope нельзя сузить честно либо timeout повторился, агент просит недостающий
company/project discriminator. Bare HTTP 504 остаётся transport failure.

Правила компании и проекта не входят в поисковый ranking. После выбора exact
scope обычные `fetch`, `get_workspace`, `get_project_meta` и
`get_task_create_meta` возвращают envelope `effectiveInstructions`. Task reads
используют schema v3: уникальные инструкции находятся один раз в
`effectiveInstructions.layers`, а каждый элемент `tasks[]` задаёт собственный
точный порядок через `instructionScope.orderedLayerKeys`. Агент применяет только
привязанные слои и не переносит project/company/profile rules между задачами;
compact core читается из `structuredContent`, а `task.deferredSections`
направляет один выборочный `get_task_sections` к нужным comments, checklists,
attachments, controls или другим тяжёлым данным. Supplemental read не повторяет
authority/core, а компактный `content` не дублирует payload. Статус `loaded` применяется сразу, без отдельного
`get_agent_instructions`; `requires_scope` запускает стандартный consent и
повторное чтение правил. Внутри уже подготовленного Run более новая revision из
exact read не заменяет pinned `agent-instructions.md` и `user-profile.md` этого
Run. Schema v1/v2 не поддерживаются: совместимая пара plugin/backend обязана
использовать schema v3 и `get_task_sections`, а version
mismatch завершается обновлением вместо fallback к монолитному payload.

На повторном exact read агент передаёт `nextReadArguments.knownInstructionLayerKeys`
только пока полные неизменные layers ещё в model context. `reusedLayerKeys`
разрешаются через эти bytes вместе с новыми layers ответа; изменённые правила
сервер возвращает целиком. После compaction или потери текста known keys
опускаются. SKILL/references той же версии также не перечитываются без потери
контекста или смены сценария. История правил запрашивается отдельно через
`get_agent_instructions(includeHistory=true)`.

Encrypted local `fetch`, совместимый `get_task` и native exact reads применяют
тот же schema-v3 envelope. Если ответ вернул `nextReadArguments`, следующий
exact read той же области передаёт их только при сохранённых полных слоях;
изменённый key и чтение после compaction снова возвращают Markdown целиком.

После результата `get_task_review_context` объединяет свежие core/дедлайн,
видимые controls/checklists и только выбранные `proposalKinds`. Общие коллекции
не дублируются внутри proposal contexts; optimistic revisions и authoring
snapshots сохраняются. В encrypted компании выполняется server-selected
`continue_trelio_local_action` с локальной hydration прежних защищённых полей.
Повторять эти же singular reads перед render не нужно; конфликт требует fresh
read. Каждая карточка по-прежнему имеет отдельное решение пользователя.

ACL папки – union primary owner и явных project/task links. Exact read
проекта или задачи даёт read папки, exact edit – write/Run; project
observer остаётся read-only. Каждый активный участник компании читает
папку компании, а write/Run через owner scope остаётся у owner/admin.
Derived access никогда не даёт transfer/link/reshare права и не раскрывает
primary project. Registry/contact/meeting связи semantic и сами доступ не
расширяют. Company workspace требует конкретной причины и явного подтверждения
широкой видимости.

## Компактные ответы агента

Компактные native/local DTO, exact `deferredData` reads, сохранение заметок
и pinned Run snapshots описаны в [контракте ответов MCP](agent-mcp-responses.md).
Проекция выполняется после hydration и не меняет App state либо ошибки.

## Локальные вложения

Task attachment с доступным локальным файлом не кодируется в base64 для MCP.
Только для exact выбранного пользователем или созданного агентом файла агент
передаёт bundled local action абсолютный `localFilePath`, bridge создаёт
owner-private snapshot, вычисляет размер/SHA-256, получает session по metadata и
делает отдельный binary PUT. Потерянный control-ответ восстанавливается read-only
по idempotency key: одноразовый runtime proof повторно не отправляется. Путь
остаётся на устройстве. Для encrypted company
тот же snapshot сначала превращается в signed `TRELIOE1`; plaintext, имя и MIME
не достигают backend. Потерянный transport-ответ повторяет exact staged bytes и
reserved attachment ID, поэтому не создаёт дубликат. Inline-image transport
остаётся отдельным bounded compatibility flow.

Encrypted `download_attachment` по server-selected local route расшифровывает
проверенный `TRELIOE1` в отдельный owner-private файл до 24 MiB и возвращает
`delivery=local-file`, `localFilePath`, исходное имя/MIME, размер, SHA-256 и
`expiresAt`. Агент читает только нужное содержимое по пути; bytes/base64 не
попадают в MCP-ответ. Каталог `attachment-downloads` внутри private bridge
config отделён от Workspace Git и encrypted mirror. Имя файла не определяет
путь; каталог/файл используют POSIX `0700/0600` либо Windows private DACL.
Crypto/write failure и abort завершаются без fallback, RAM обнуляется, partial
file удаляется. Очистка назначена через час; после выхода MCP-процесса
просроченная копия удаляется при следующем локальном скачивании. Долговечный
материал сохраняется отдельно в разрешённый Workspace. Remote revoke не стирает
уже скачанную локальную копию.

## Контекст и файлы

Новая initial revision содержит только `WORKSPACE_CONTEXT.md`; технический
README, `.trelio/workspace.json` и пустые `.gitkeep` в ней отсутствуют.
`README.md`, если его создал пользователь или агент, – обычный редактируемый
материал. Его можно читать, искать, скачивать, включать в ZIP и
выбирать как вложение комментария после принятия Run. Имя файла не делает
его служебным; защищёнными остаются `AGENTS.md`, `CLAUDE.md` и `.trelio/**`.
В encrypted-компании README входит в локальный индекс и новую подписанную
browser-проекцию. Старые проекции неизменны: отсутствующий в них README станет
доступен через проекцию следующего принятого Run. Ошибка выбора вложения
описывает отсутствие файла в проекции, а не потерю материала в Git.

У Run один writable Workspace. Только явно выбранные related workspaces
materialize-ятся как pinned read-only context. Каждый target и файл повторно
проходят ACL.

Agent сначала читает явные task/workspace связи, затем при необходимости одним
unified `search` с несколькими формулировками ищет prior context во всех
доступных проектах exact компании. Он читает точные Workspace hits и передаёт
до 20 materially relevant workspace IDs в
`prepare_agent_workspace_run.relatedWorkspaceIds`. Workspace-only уточнение
может использовать `search_agent_workspace_files`. Tool проверяет все цели и
закрепляет их до создания Run. Lower-level `attach_agent_workspace_context`
нужен только для продолжения уже открытого Run. Прямо связанные scopes
разрешаются отдельно. Контекст не подмешивается в writable tree.

Если exact задача и одна папка образуют долговременный общий предмет, Worker
сам создаёт task/workspace link без формального подтверждения: нужны минимум два
независимых устойчивых идентификатора, отсутствие конкурирующего кандидата и
пригодность всего принятого содержимого для аудитории задачи. Связь намеренно
открывает текущим и будущим task readers доступ ко всей папке, а task
editors – write/Run; owner-project и link-management права не выдаются.
После mutation агент сообщает текущему пользователю объекты, evidence и access
effect без автоматического task comment. Несколько кандидатов, один признак,
временная релевантность или сомнение в whole-workspace disclosure требуют вопроса;
weak hit игнорируется, а partial fit получает более узкий контекст.

Крупные и binary файлы writable workspace materialize-ятся полностью. В
read-only context они остаются пятистрочными object pointers до exact
`trelio-workspace context fetch --path <path>`. Bulk hydration запрещена.
Проверенные bytes кэшируются по SHA-256 и копируются без mutable hardlink.

Writable-копия одного Workspace постоянно живёт в одном локальном
root. Для нового Workspace, открытого из прошедшей onboarding папки с
управляемым Fippo-блоком, root создаётся внутри этой папки:

```text
<папка-онбординга>/workspaces/<workspace-id>/
├── workspace/          # видимые рабочие файлы агента
├── context/            # защищённый pinned-контекст текущего Run
└── .trelio-run.json    # private metadata bridge
```

Binding ищется от текущего `cwd` вверх только по обычному bounded
`AGENTS.override.md` или `AGENTS.md` с каноническими managed-маркерами и
заголовком `## Fippo`; прежний managed-заголовок `## Контекст Fippo`
поддерживается для уже настроенных папок. Сам по себе произвольный `cwd` не
является основанием писать туда: вне onboarding-контекста остаётся fallback
`~/Trelio Workspaces/<workspace-id>/`. Уже существующий global, custom `--dir`
или зарегистрированный root переиспользуется на прежнем месте; bridge не
переносит и не копирует локальную рабочую историю автоматически. Новые
folder-local roots и созданный bridge каталог `workspaces/` получают owner-only
права; существующий `workspaces/` обязан быть обычным каталогом, а не symlink.

Следующие Run переиспользуют тот же `workspace/`, а не создают копию по
`run-id`. Перед `start` или `claim` bridge получает live server overview,
проверяет terminal status предыдущего локального Run и чистоту Git, сравнивает
локальный head с current `acceptedHead` и при необходимости синхронизирует
tracked tree. Dirty/diverged данные не перезаписываются; неизвестный server
status или недоступный backend не допускает новый writable Run. В одном
persistent root одновременно открывается только один локальный Run. Уже
начатый legacy Run из `<workspace-id>/<run-id>/workspace` продолжается на месте;
после его безопасного завершения новые Run переходят на общий root.

`context/company`, `context/project` и UUID-каталоги `context/related/`
являются exact snapshot `contextHeadsJson` текущего Run. После успешной
materialization нового набора bridge удаляет исчезнувшие dependency-каталоги;
authority snapshots (`agent-instructions.md`, `user-profile.md`, worklog format,
checkpoint и index) этим reconcile не затрагиваются. Поэтому переиспользование
persistent root не сохраняет неактуальный pinned-контекст предыдущего Run;
metadata ссылок на hydrated objects также сохраняется только для exact текущих
workspace/head и больше не защищает старые cache blobs от LRU.

Корень onboarding-папки остаётся только control-plane entrypoint: агент не
создаёт рядом с `AGENTS.md` рабочие `tmp/`, `output/`, исходники или результаты.
После `open` он работает в напечатанном `workspace/` и при необходимости создаёт внутренние
`sources/`, `work/`, `artifacts/`, `derived/` и `worklog/` по runtime-контракту.

Для запроса только на чтение `prepare_agent_workspace_read` возвращает exact
`trelio-workspace inspect` command. Она materialize-ит current accepted head и
актуальные `agent-instructions.md` / `user-profile.md` в private read-only
каталоге без Agent Run, lease, checkpoint или task mutation. Encrypted bundle
остаётся ciphertext на backend и открывается только локальным bridge. Агент
читает authority snapshots до accepted файлов, не редактирует inspection root
и не просит пользователя вручную запускать Run ради доступа к материалам.
Writable intent позже начинает отдельный обычный `prepare_agent_workspace_run`.

Company owner/admin history analytics сохраняет тот же plaintext boundary.
Native `get_workspace_revision_diff` и `read_workspace_revision_file` выбирают
`continue_trelio_local_action` с `route=workspace`; bridge загружает structural accepted-Run
descriptor и два opaque encrypted bundle, строит manifest/bounded patch либо
bounded UTF-8 chunk во временном private Git-каталоге и удаляет его до возврата.
Control paths не раскрываются, а backend не получает file path или bytes.

Рекомендуемая структура:

- `sources/` – исходники;
- `work/` – промежуточные материалы;
- `artifacts/` – итоговые результаты;
- `derived/` – OCR и другие извлечённые представления;
- `worklog/` – отдельная автоматически собранная запись каждого
  содержательного Run.

## Выбор локальной папки

Без явного `parameters.directory` (CLI: `--dir`) bridge сначала сохраняет
прежний legacy root. Для зарегистрированных roots приоритет имеет точный
`runId`. Если подходящих папок несколько, однозначное нахождение `cwd`
внутри одной из них выбирает её; общий onboarding root, похожий prefix и
несколько вложенных кандидатов выбором не являются. Filesystem aliases
сравниваются через realpath. Root-symlink и записи с чужими Workspace/origin,
повреждёнными metadata либо невалидным Run не становятся кандидатами.

Для нового Run exact managed working-folder binding является отдельным
доказательством канонического persistent root: если среди зарегистрированных
кандидатов существует ровно один
`<binding>/workspaces/<workspace-id>`, bridge выбирает его без предварительной
ошибки. Exact Run и уникальный root, содержащий текущий `cwd`, сохраняют
приоритет. Это правило не выбирает recovery-копию, duplicate exact Run или
каталог из произвольной непривязанной папки.

Оставшаяся неоднозначность до start/claim возвращает
`TRELIO_WORKSPACE_DIRECTORY_REQUIRED`. MCP сохраняет этот код и
`details.workspaceId`, `requiredAction=select_directory`,
`parameter=parameters.directory`, до десяти `candidates[]` с
`directory` и `runId`, а также `omittedCandidateCount`.
Это локальные пути; они не отправляются серверу. Полные metadata, содержимое
Workspace и повторная копия stderr не включаются. CLI печатает тот же
JSON-envelope после `Ошибка: `; остальные ошибки сохраняют прежний формат.

Повторяется тот же `open` с прежними Workspace/Run/runtime arguments и
выбранным `parameters.directory` – корнем над `workspace/`.
`parameters.dir` отклоняется с подсказкой правильного поля.
`workingDirectory` остаётся cwd дочернего процесса, а не явным directory
override. Список подтверждает только локальную identity: live terminal state,
clean Git и принятый head проверяются обычным preflight до записи. Плагин не
повторяет mutation автоматически, не выбирает первый root, не создаёт
новую папку ради обхода и не удаляет старые roots.

## Agent Run

1. Агент вызывает `prepare_agent_workspace_run` один раз для exact
   `workspaceId` либо canonical workspace точной задачи; Fippo создаёт Run с
   pinned base head, ACL, model policy, immutable
   instruction snapshots и related context. Exact native reads/Run control plane
   не требуют поиска. Discovery использует `search` с отдельным компактным
   `guidance`; full skill list нужен для явной инвентаризации.
2. Bridge открывает локальный Git root и защищённые runtime control files.
3. Агент читает `agent-instructions.md`, `user-profile.md`, optional
   `run-checkpoint.json`, затем `WORKSPACE_CONTEXT.md`. Read-only
   `worklog-format.md` описывает запись, которую создаёт bridge.
4. Завершённая дельта сохраняется до дальнейшей работы, ожидания, compaction,
   передачи и границы хода. Если она сразу завершается, достаточно `finish`:
   он уже создаёт handoff checkpoint; отдельный draft перед ним не нужен.
   Непосредственно перед финальным ответом агент выполняет returned
   `bridge.actions.turnCheck` (`status`) из opened directory. `dirty=true`
   требует `checkpoint`, `pause` либо `finish`; ошибка сохранения становится
   явным blocker и не разрешает очистить локальные файлы. Это проверяемая
   model-facing граница, а не фоновый filesystem autosave хоста.
   Короткое уточнение обновляет канонический материал; bridge строит краткий
   worklog из handoff без ручной копии тех же фактов. Dirty blocker сохраняется
   одной `trelio-workspace pause`; чистый подготовительный вопрос не создаёт
   пустой draft.
5. После `open` живой MCP-host автоматически продлевает lease каждые 20 минут.
   Если компьютер проснулся уже после срока, exact `LEASE_EXPIRED` либо
   `RUN_NOT_ACTIVE` запускает один повторный `open`/claim того же Run; stale
   fencing и terminal Run не перехватываются автоматически. После restart
   первый успешный workspace action снова подключает Run к renewer.
6. Агент завершает работу одной `trelio-workspace finish`: bridge проверяет и
   печатает changed paths, сначала продлевает lease, создаёт handoff с итогом,
   evidence, материалами, вопросами и одним следующим действием, создаёт одну
   детерминированную запись `worklog/` и отправляет candidate. Повтор `finish`
   использует тот же путь, а manual entry старого клиента не дублируется. Если
   metadata нового Run содержит точный автоматический путь другого Run и этот
   файл уже входит в pinned base, bridge сохраняет прежнюю запись и привязывает
   текущий Run к новому детерминированному пути. Произвольный, отсутствующий в
   base либо небезопасный путь остаётся fail-closed ошибкой.
7. Fippo принимает candidate атомарно, только пока current accepted head
   совпадает с pinned base head.

`WORKSPACE_OUTDATED` не обходится force push: агент начинает новый Run от
current head и осознанно переносит inspected changes. Restore создаёт новую
accepted revision со старым деревом, не переписывая историю. История revisions
читается newest-first по 10, максимум 50, с opaque cursor, привязанным к текущему
accepted head; exact `head` lookup проверяет выбранную revision без полного
вычитывания истории.

`COMPANY_STORAGE_BALANCE_REQUIRED` означает, что Fippo не смог сохранить
новый платный объём. Bridge не повторяет такой HTTP-ответ автоматически и
показывает точный recovery: локальные файлы не удаляются, текущий Run не нужно
отменять или заменять новым, а после пополнения баланса повторяется та же
`checkpoint`, `pause`, `finish` либо `submit` команда. Это отдельный billing
blocker, а не подтверждение сохранённого draft и не переход в
`waiting_for_human`.

<a id="workspace-context-review"></a>

## Финальная проверка контекста

До итогового ответа после содержательной работы агент выполняет
[`workspace-context-review.md`](../plugins/trelio-agent-workspaces/skills/trelio-workspace-worker/references/workspace-context-review.md).
Этот шаг доступен через MCP initialize, worker и каталог даже после внешнего
поиска без task/Run. Exact effective rules или pinned snapshot задают разрешение
записи; неизвестная или legacy policy не становится maintain.

Исход `saved` требует проверенного результата и подтверждённой accepted revision
нужного Workspace/Run/head. `no_new_context` означает отсутствие существенной
дельты после сравнения, `not_authorized` – отсутствие полномочия по правилам
или прямому ограничению пользователя, `blocked` – конкретную причину незавершённой
нужной записи. Разрешённая дельта сохраняется обычным Run до ответа; локальный
output, draft/checkpoint или handoff без acceptance этого не заменяют.

Это инструкция с проверяемым основанием результата, не автоматический stop hook
и не новая серверная запись о диалоге. Пустые Run и файлы отчёта не создаются,
ACL и отдельные подтверждения сохраняются. После сохранения выполняются
применимые независимые task-проверки ниже.

## Task-scoped результат

Task handoff содержит semantic outcome:

- `work_completed` – вся задача готова; recommendation для `review`, а при
  отсутствии такого kind – для `done`;
- `review_passed` – recommendation для `done` после успешной проверки уже
  review-задачи;
- `direct_completion` – recommendation для `done` только по явному
  разрешению/правилу или для задачи, которую тот же пользователь поставил сам
  себе;
- `no_status_change` – safe default для частичного/информационного результата,
  failed review или открытых вопросов.

Accepted Run сохраняет outcome, но не меняет статус. Прямое поручение агенту
может быть лишь частью задачи, поэтому readiness оценивается отдельно по описанию,
чек-листам, вопросам и контексту задачи.

Accepted Run создаёт группируемый системный комментарий из immutable handoff –
это технический аудит и контекст для агентов. После каждого содержательного
accepted task Run агент отдельно вызывает `propose_task_comment` один раз и
готовит обычный комментарий для людей. Server сам читает свежий public-comments
snapshot и optimistic proposal revision. Для сложной коррекции, сравнения с
публичной дискуссией или нового mention сохраняется двухшаговый
context/render-flow.

Для encrypted company exact task read дополнительно возвращает компактный
`proposalProvider=local_company_context` с canonical task target и двумя exact
маршрутами: `continue_trelio_local_action` с `route=proposal_context` читает
данные без App metadata и возвращает `nextCall` с целью внутри `payload.target`, а
`render_trelio_local_proposal` создаёт review-карточку только после `save`.
Агент использует их сразу и не вызывает native proposal tool как отдельный
preflight. Первый подтверждённый local company read сохраняет короткий
owner-private marker без company content; он позволяет
`PreToolUse` остановить ошибочный native renderer до MCP/App. Для plain company
поля нет, поэтому обычный one-call `propose_task_comment` и его model context
не меняются. Local proposal App v13 выдаёт подписанную review capability только
в hidden metadata сроком до 30 дней. Owner-private signing key хранится вне
workspace, поэтому карточка переживает restart local MCP. Review grant не
разрешает mutation. Перед publish/apply/dismiss App перечитывает live state и
получает отдельную одноразовую action capability на 5 минут; она связана с exact
action и редактируемым input, включая Markdown и attachment IDs комментария.
Права, актуальность proposal и provider/E2EE границы проверяются при каждом
действии. Успешная публикация, применение или отклонение закрывает право
повторной записи только этой карточки.
При возврате в чат она до исходного срока заново читает состояние с сервера и
показывает завершённый результат; это работает и после завершения всех карточек
одного bundle. Ответ не кешируется вместо проверки текущего доступа.
Полный successful payload передаётся один раз в `structuredContent`; совпадающая
JSON-копия в text `content` заменяется коротким указателем. Errors, независимый
текст, смешанный media и hidden `_meta` остаются без изменений. Данные и
отдельное действие пользователя каждой карточки сохраняются.
Короткая action capability хранится только в памяти локального MCP-процесса. Если
она исчезла при restart между preflight и действием, App один раз бесшумно
повторяет preflight; заново готовить карточку не требуется. При stale revision
write не выполняется, ручной ввод сохраняется, а raw capability error не
показывается. Generic app-only state/action tools
не попадают в model context, а v5 kind-specific tools остаются resource-level
совместимостью уже сохранённых карточек.

MCP App даёт редактируемый текст и кнопку «Опубликовать»; text-only клиент
публикует только после явной команды. В proposal включаются только важные
итоговые и действительно полезные промежуточные файлы. Пользователь может
убрать любой; attachments создаются при публикации, а не при подготовке.

Если вся задача готова, агент независимо читает
`get_task_status_proposal_context` и вызывает `render_task_status_proposal` с
expected revision/current status и конкретной причиной. Пользователь отдельно
оставляет статус или применяет выбранный переход. Partial work не создаёт эту
карточку, но всё равно получает comment proposal. Immediate status tool
допустим только после прямой однозначной команды изменить exact задачу на exact
статус сейчас с literal `userExplicitlyRequestedImmediateStatusChange=true`;
accepted Run, вывод агента и условное «когда закончишь» этого права не дают.

## Blocker и продолжение

Перед вопросом, без которого нельзя продолжить dirty Run, `pause` сначала
готовит и загружает validated draft, включая external objects, затем создаёт
blocker с exact summary/question/next action и `draftHead`. Только после
успешной записи агент задаёт вопрос. Если изменений ещё нет, вопрос задаётся
сразу без искусственного checkpoint.

Другой компьютер может claim-нуть тот же Run и получить draft плюс read-only
`context/run-checkpoint.json`. Полная переписка не переносится. Dirty или
diverged локальное дерево никогда не перезаписывается автоматически.

Если новый exact Run открывается поверх root завершённого Run с локальной
дельтой, bridge возвращает structured
`TRELIO_WORKSPACE_LOCAL_RECOVERY_REQUIRED`: source/target Run, bounded Git
changes и отдельный `suggestedDirectory`. Повторный `open` целевого Run в этом
root не трогает source. Агент сравнивает дельту, переносит только выбранные
материалы и сразу сохраняет их через `checkpoint`, `pause` либо `finish`.
Автоматически перемещать `.DS_Store` или очищать старую папку для обхода ошибки
запрещено.

При первом переходе старого `<workspace-id>/<run-id>/` container на persistent
layout обычные ограниченные `.DS_Store`, `Thumbs.db` и `desktop.ini` также не
блокируют миграцию и остаются нетронутыми рядом с legacy Run. Любая другая
top-level запись, а также каталог, symlink, special file или файл больше 1 МиБ
с системным именем возвращает structured
`TRELIO_WORKSPACE_LAYOUT_MIGRATION_BLOCKED`. `details.rootDirectory` называет
фактически выбранный root, а bounded `blockingEntries` – exact имена, типы и
reason codes; `automaticChangesPerformed=false` подтверждает отсутствие
переноса и удаления. Local MCP сохраняет этот envelope вместо общего
`TRELIO_WORKSPACE_ACTION_FAILED`, поэтому агент сообщает конкретную запись и не
угадывает root по `workingDirectory` либо общей фразе о старой структуре.

Run-bound действие, запущенное вне открытого writable Run, возвращает
`TRELIO_WORKSPACE_ACTIVE_RUN_REQUIRED`, а не общий filesystem-текст.
`details.reasonCode=READ_ONLY_INSPECTION` отдельно обозначает штатный каталог
`prepare_agent_workspace_read`, где `.trelio-run.json` намеренно отсутствует;
`RUN_METADATA_NOT_FOUND`, `RUN_METADATA_INVALID` и `RUN_ID_MISSING` описывают
остальные состояния metadata. Во всех случаях `requiredAction` равен
`prepare_and_open_workspace_run`, `automaticChangesPerformed=false`: агент
вызывает `prepare_agent_workspace_run` для уже выбранной цели, исполняет
returned `open` и повторяет исходное действие один раз. Эта ошибка не является
доказательством старой структуры. Настоящая migration blocker по-прежнему
обязана содержать exact `rootDirectory` и `blockingEntries`.

Если persistent root хранит другой `expired` Run, preflight сначала отделяет
реальное незавершённое состояние от пустого остатка. Свежий Run, server draft,
candidate, checkpoint, blocker/handoff, изменённый либо расходящийся Git,
ignored user file и неизвестная top-level запись возвращают structured
`TRELIO_WORKSPACE_RUN_RECLAIM_REQUIRED` с exact прежним `runId`: агент
подготавливает и открывает именно его, а не повторяет новый `open`. Только после
48 часов без локальной и server activity, при отсутствии всех этих признаков и
полностью чистом root bridge может бесшумно переиспользовать ту же папку для
нового Run. Это не удаляет принятую историю или server Run и не трактует возраст
как разрешение отбросить содержательные изменения.

После перезапуска MCP-host structured `TRELIO_WORKSPACE_RUN_RECLAIM_REQUIRED`
возвращает non-secret exact `workspaceId/runId` из owner-private metadata.
`prepare_agent_workspace_run(runId)` возвращает новый runtime-bound open того же
Run, bridge выполняет claim, после чего исходное сохранение повторяется один раз.
Новый Run для этой ошибки не создаётся; завершать работу с несохранённой delta
нельзя. Живой host возвращает `TRELIO_WORKSPACE_RUN_RECLAIMED`, когда claim уже
выполнен и нужен только один повтор исходного действия.

При storage billing blocker агент останавливает mutation без частых повторов,
сохраняет локальный root и сообщает, кому нужно пополнить баланс. После
пополнения он продолжает exact Run и повторяет исходный шаг; новый human
blocker, новый Run или cancellation для этого не создаются.

## Restore и cleanup

`trelio-workspace clean --dry-run` показывает exact persistent Workspace roots
и reclaimable bytes, а для сохранённых roots выводит стабильную причину пропуска.
Root становится кандидатом после 30 дней без локальной
или server Run-активности, только если связанный локальный Run terminal, в
Workspace нет другого открытого Run, Git чист и root сейчас не открывается.
Открытыми считаются `running`, `waiting_for_human` и совместимый `review`;
истёкший sibling Run не блокирует terminal root, но root собственного
`expired` Run сохраняется для возможного claim. Active, unknown и dirty roots сохраняются;
backend outage делает auto-prune no-op. Настройка
`workspaceRetentionDays` меняет срок в пределах 1–365 дней; старый
Старый ключ `terminalRunRetentionDays` в protocol v3 больше не читается.

Обычные ограниченные untracked metadata-файлы `.DS_Store`, `Thumbs.db` и
`desktop.ini` не считаются пользовательским содержимым ни рядом с `workspace/`,
ни внутри Git-worktree, ни при безопасной миграции legacy container. Tracked-файл,
каталог, symlink или файл больше 1 МиБ с таким именем остаётся содержательной
дельтой и блокирует замену/удаление.
Одинаковый local preflight выполняется до выбора plaintext или E2EE transport.
Best-effort auto-clean запускается после `open`, успешного `finish` и локального
`cancel_run`, но не чаще одного успешного прохода в сутки для одного origin.
Перед server status reads bridge удаляет из owner-private `runs.json` только
exact пути с повторно подтверждённым `ENOENT`; повреждённые, недоступные и
неизвестные roots остаются fail-closed. Статусы разных Workspace читаются
bounded пулом до четырёх запросов, поэтому большой локальный индекс не превращает
каждый cleanup в длинную последовательную проверку.

Object cache очищается по возрасту/LRU/лимиту, signed runtime packages – только
целыми проверенными digest-каталогами. Очистка удаляет лишь локальную копию;
accepted revision и история Run остаются на сервере Fippo.

## Учёт контекста агента

В [`trelio-ru/agent-workspaces-runtime`](https://github.com/trelio-ru/agent-workspaces-runtime)
`npm ci --ignore-scripts` устанавливает закреплённый `tiktoken@1.0.22` только
для отчётов/тестов; bridge и MCP runtime его не импортируют. Команда
`npm run report:context-budget -- --plugin-root <exact-plugin-root>` измеряет
UTF-8 bytes и `tokensO200kBase`
офлайн-кодировкой `o200k_base`. Русский и английский текст проходят один
tokenizer; служебные маркеры в документах считаются обычным текстом.
Итоги складывают независимо измеренные части, без неизвестных разделителей
сообщений клиента. Метаданные `tokenizer` описывают этот контракт; `limits`
и `tokenLimits` независимо ограничивают байты и токены. Старое JSON-поле
`estimatedTokensUtf8Div4` – только совместимая эвристика, в текстовом отчёте
показываются подсчитанные токены. Это не billing trace и не гарантия совпадения
с tokenizer-ом текущей модели. Обязательный Run-layer отделён
от условных recovery, relation mutations и encrypted provider instructions.
Решение о подходящей durable связи остаётся в обязательном scope-reference;
полный mutation-контракт загружается перед созданием/удалением связи.

Local MCP отчёт включает initialize, все model-visible schemas без App-only
инструментов, отдельную schema dispatcher-а обычного Run и client-сценарий с
initialize в каждом tool description. Старый слой пяти provider schemas
сохранён для сравнения и не называется полным локальным каталогом. Synthetic
proposal/result builders и файл 1 MiB измеряются отдельно, без hidden App
capabilities и без чтения данных компании. Эти условные ответы не прибавляются
к каждому Run. Оптимизация сохраняет состав сценариев, ACL, E2EE и human decisions.
Подробные инструкции остаются в своих references; router и lifecycle направляют
к ним без повторного изложения условий.

## Поиск и отдельный файл

`context-search-v2` задаёт одинаковые matching patterns и ranking для native и
local provider: регистр, ё/е, границы слов, полное покрытие и явные семейства
русских окончаний. Filename/path/hash сохраняют пунктуацию. Сначала сравниваются
точные references и сильнейшее совпадение поля, затем независимые формулировки.
Повторные формы одного набора слов не увеличивают вес. Rank строится один раз,
preview – только для top-N.

Encrypted regular-work mirror получает отдельную bounded search projection со
всеми доступными активными пунктами, ручными комментариями и закреплёнными
именами вложений. Значения остаются protected markers до trusted local hydration;
backend не строит plaintext index. Проекция входит в revision token, поэтому
изменение комментария вне 50-entry detail page создаёт новое immutable generation.

Local mirror schema 5 требует accepted browser manifest и bounded safe text;
имена binary/external файлов индексируются без их скачивания. Отсутствующая
projection блокирует чтение и требует обновления; прежний whole-bundle transport
не используется. Ошибка ACL, head, crypto или сети не переключает transport.

Один file hit разрешается через `get_agent_workspace_file(delivery=local-file)`
либо server-selected local `get_workspace_file`/`fetch`, затем typed
`download_file`. Путь не попадает в argv или env: операция выполняется в MCP
процессе. Bridge проверяет свежие ACL/head/rules, получает один оригинал до
24 MiB и возвращает owner-private `localFilePath`, имя/MIME, SHA-256 и одночасовой
lease через общий download primitive вложений. Plain файл с `head` не теряет
revision fence в object redirect; E2EE использует только opaque UUID и ciphertext.

Повторный `inspect` после свежего read-snapshot сверяет exact bindings и
fingerprint реальных bytes. Неизменный Workspace не скачивается заново, правила
и профиль обновляются. Подмена bytes, head, origin или encryption scope исключает
reuse; локальная папка не подтверждает текущий ACL.

Изменение относится к generic host: encrypted matching, безопасная локальная
выдача и проверка cache не могут выполняться на backend без раскрытия plaintext.
Для выпуска требуется согласованная runtime/backend пара с search v2 и
`download_file`, а descriptor обязан сохранить совместимый
`minimumPluginVersion`; live activation следует runtime policy read-back.


## Инкрементальное encrypted хранилище

Bridge получает protocol 2 capabilities и per-file limit компании до проверки
candidate. Общего ограничения 96/100 МиБ для этого протокола нет: ciphertext
передаётся частями по 8 МиБ, manifest ограничен 8 МиБ, число файлов – server
capability. Отсутствие capability или маршрута завершает операцию fail-closed;
монолитный transport старого backend не используется.

Каждый файл – отдельный `TRELIOE1` с random UUID. Bridge сверяет exact committed
path/type/size/plaintext digest с расшифрованным manifest принятой base revision.
Неизменённые bytes сохраняют прежний UUID; новые и изменённые файлы шифруются
отдельно. Paths, MIME и plaintext digests остаются защищёнными. Scope rotation
создаёт новые containers. Server повторяет ACL и разрешает reuse только из
exact base того же Workspace либо текущего Run/device.

Git передаётся encrypted delta относительно exact parent revision. Full
checkpoint создаётся при смене scope/epoch и после цепочки из 128 containers.
При чтении bridge проверяет `TRELIOH1` descriptor, каждый ciphertext digest/AAD,
parent/head и Git ancestry, затем собирает полный bundle в private local state.
Inspect, draft resume, history и restore используют тот же локальный путь.

До первого HTTP ciphertext и точные подписи сохраняются в owner-only
`.encrypted-uploads/<runId>` рядом с Run metadata, вне Workspace Git. После
обрыва или restart bridge сначала читает upload/publication state, затем
передаёт только недостающие части или незавершённую публикацию. HTTP 429
запускает до восьми повторов логической операции: Retry-After до пяти минут,
при отсутствии заголовка – 1/2/4/8/16/30 секунд и далее по 30 секунд, с jitter
до 250 мс. Каждый повтор сначала сверяет состояние, сохраняя UUID, ciphertext
и точную подпись; готовые части и публикации не отправляются повторно.
Heartbeat во время загрузки тоже соблюдает Retry-After. HTTP 401/403/409/5xx
не повторяются этим механизмом. Отдельный cooldown 10–12 минут с одним повтором
остаётся только для transport-обрыва. Backend отделяет upload metadata/parts
от обычных mutations, ограничивает verified userId и общий IP, а также
одновременные storage-операции. После подтверждённого acceptance cache удаляется;
при ошибке он сохраняется. Server backup и maintenance учитывают upload parts,
reused file references и зависимости full/delta истории.

<a id="удаление-именованного-воркспейса"></a>

## Удаление именованной папки

`delete_workspace` требует явную просьбу или согласие пользователя и его причину.
Повторное подтверждение уже прямой просьбы не требуется. Владелец/администратор
компании удаляет Workspace без ограничения возраста; автор — только в первые
24 часа без чужих изменений и зависимых материалов. Незавершённые Run блокируют
операцию. Run ради удаления не создаётся.

Прежний UUID возвращает `state=deleted`, название, дату/автора создания и удаления,
причину и источник. Live ACL сохраняется, связанные объекты не удаляются.
Содержимое очищается без восстановления. Local mirror оставляет metadata для
exact read, но исключает удалённые Workspace из list/search и запрещает file read.
Причина передаётся в `reason`; local adapter шифрует canonical `deletion_reason`
вместе со свежим title из mirror, передавая `expectedUpdatedAt` для CAS. Это
исключает удержание description через прежний общий title payload. Неизвестный
старому клиенту контракт завершается fail-closed без отправки plaintext reason.
