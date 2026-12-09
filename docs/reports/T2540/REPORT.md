# Отчёт T2540: причина потери `tasks` и `goal` в ходах `agy` ACP, починка и уборка второй копии Magnific

## Готовое: что беру и где (W420)

Все данные с `c1` получены только чтением (Ива на `c1` не перезапускалась, плагин Magnific не выключался):

- `c1:~/pi-agent/out/iva-tools-1209/REPORT.md` — первичный разбор 8 ходов с отказом записи и двойного объявления Magnific.
- `c1:~/pi-agent/out/iva-tools-1209/PI-VERIFY.md` — сверка `pi` от 09.12 12:54Z (последние успешные `tasks` 09.12 00:31:51Z и `goal` 08.12 22:34:53Z, 6 файлов в кэше `iva-tools`, 62 лога ACP с `encountered invalid tool`).
- `c1:~/iva/data/trace/2026-12-08.jsonl` (строки 1797–1804) и `c1:~/iva/data/trace/2026-12-09.jsonl` (строки 417–435, 1189–1214, 1344, 1427, 1481, 1534, 1734, 1755, 1901–1991).
- Логи ACP `c1:~/.gemini/antigravity-cli/log/acp-server-20261208_*.log` и `acp-server-20261209_*.log`.
- Кэш схем MCP `c1:~/.gemini/antigravity-cli/mcp/iva-tools/*.json` и `plugin-magnific-magnific/*.json` (326 функций, суммарно 389 656 байт).
- Базы разговоров `agy` `c1:~/.gemini/antigravity-cli/conversations/*.db` (`gen_metadata` — фактический `<mcp_servers>` в запросе к модели; `executor_metadata` — список вытесненных/отключённых инструментов).

## 1. Доказанная причина потери `tasks` и `goal`

Причина — **двухступенчатое вытеснение инструментов глобальным бюджетом схем MCP в `agy` (~62 КБ по возрастанию размера сериализованной JSON-схемы)**, усугублённое дублированием Magnific через Tool Broker после `5f64fd4a` (T2369):

1. **Механизм отбора в `agy` (подтверждён по `gen_metadata` и `executor_metadata` в БД разговоров `c1`):**
   - `agy` собирает валидные MCP-инструменты со всех серверов `session/new` (`iva-tools` + `plugin-magnific-magnific`), отбрасывая имена, нарушающие `^[a-zA-Z0-9_-]{1,64}$` с префиксом `mcp_<serverName>_`.
   - Далее `agy` упаковывает все валидные MCP-инструменты **от меньшего размера схемы к большему** в общий бюджет **~62 КБ** (`62 073 Б` в `944048c1`, `62 064 Б` в `48f11bca` и `2bf874ae`, `61 986 Б` в `7fceb198`, `60 737 Б` в `2490e986`).
   - Все инструменты выше порога размера **не попадают ни в `Eager:`, ни в `Lazy:`**, а помещаются в список отключённых в `executor_metadata` — при попытке вызова `agy` возвращает `unknown tool: "mcp_iva-tools_goal"`.

2. **Ступень 1 — даже при одном прямом `plugin-magnific-magnific` (до T2369, 08.12):**
   - Прямой `plugin-magnific-magnific` отдаёт 326 схем общим объёмом 389 656 байт (все 326 имён с префиксом `mcp_plugin-magnific-magnific_` укладываются в 64 знака).
   - 132 самых мелких инструмента Magnific (176–665 Б) занимают 57 268 Б и вместе с 12 штатными инструментами `iva-tools` (4 795 Б) выбирают бюджет **62 064 Б** на пороге **~665 байт**.
   - Из-за 234-байтового regex `z.iso.date()` схема `tasks.json` весила **765 Б**, а `write_card.json` — **705 Б** (обе > 665 Б). Поэтому **уже 08.12** в каждом ходе, где `plugin-magnific-magnific` успевал загрузиться (например `14:24Z 48f11bca`, `15:05Z 9664486e`, `22:35Z 39f37509`, `09.12 00:03Z 2bf874ae`), `agy` уже вытеснял `tasks` и `write_card` (`goal` 587 Б, `schedule` 593 Б и `colleague` 583 Б ещё проходили ниже порога 665 Б).

3. **Ступень 2 — вторая копия Magnific через Tool Broker с `5f64fd4a` (T2369, старт 09.12 00:03:36Z):**
   - `agent/provider.ts:resolveAntigravityMcpServers` объявляет Magnific напрямую как `plugin-magnific-magnific`, а `packages/iva-core/src/tool-broker.ts:listTools` (через `packages/iva-core/src/server.ts` `/iva/v1/broker/tools/list` и `scripts/iva-acp-tools-mcp.ts:createBrokerToolsDispatcher`) отдаёт ту же связь второй раз через `agent/connections/mcp-magnific--magnific.ts` под именами `connection__mcp-magnific--magnific__*`.
   - С префиксом `mcp_iva-tools_` **213 из 326** имён копии длиннее 64 знаков и отклоняются (`encountered invalid tool`), а **113** валидных копий добавляются в общий пул `agy` (итого `14 + 113 + 326 = 453` валидных инструмента).
   - 66 мелких копий из `iva-tools` съедают ещё ~21 КБ бюджета и **опускают порог отсечения с ~665 Б до ~513 Б**.
   - Выше порога 513 Б оказываются **5 штатных инструментов `iva-tools`**: `colleague` (583 Б), `goal` (587 Б), `schedule` (593 Б), `write_card` (705 Б) и `tasks` (765 Б). Все 9 более мелких (`load_skill` 225 Б, `web_search` 242 Б, `connection_search` 270 Б, `web_fetch` 308 Б, `send_file` 331 Б, `memory_search` 383 Б, `helper` 390 Б, `todo` 424 Б, `remind` 459 Б) остаются активными — поэтому `memory_search`, `load_skill` и `connection_search` продолжали работать в тех же сломанных ходах.

4. **Почему `tasks` сработал в `08.12 15:20Z` и `09.12 00:31Z` (опровержение возражения против «вытеснения»):**
   - В **обоих** этих ходах `plugin-magnific-magnific` **упал по 5-секундному таймауту предзагрузки MCP** (`Failed to close MCP session for plugin-magnific-magnific after ListTools error: signal: terminated` → `context deadline exceeded`) и дал **0 инструментов**.
   - В `09.12 00:30Z` (`2490e986`) в `agy` попал только `iva-tools` (`14` штатных + `113` валидных копий Magnific = `127` инструментов), порог остался на уровне **1 326–1 430 Б**, вытеснились лишь 5 самых крупных схем Magnific (1 430–2 341 Б), а все 14 штатных (`tasks` 765 Б, `goal` 587 Б) прошли.
   - Выпуск `763161a9` (03:34:57Z, T2388/T2382/T2384/T2387) на набор инструментов ACP не влиял: первый массовый сбой `goal` в `05:00Z` совпал с первым плановым ходом `goal`, в котором загрузились оба MCP-сервера.

5. **Почему в `12:54Z` в кэше `iva-tools` было ровно 6 файлов:**
   - Вспомогательные вызовы `makeBareTextModel` вне `activeBrokerStorage` (например `7fceb198` в `12:45Z`) запускают `scripts/iva-acp-tools-mcp.ts:runStdioServer` без `IVA_BROKER_URL`/`IVA_BROKER_TOKEN`, попадая в 6-инструментный fallback `createIvaToolsDispatcher()`, который перезаписывает общий каталог `~/.gemini/antigravity-cli/mcp/iva-tools/` шестью файлами (`memory_search`, `remind`, `schedule`, `send_file`, `web_search`, `write_card`). Причём даже в нём `write_card` (705 Б) вытеснялся прямым `plugin-magnific-magnific` (порог 690 Б).

## 2. Сравнение ходов по логам, трассам и БД `agy` (`c1`, только чтение)

| Ход (UTC) и итог                                             | `session/new` `mcpServers`                                     | Ответ `tools/list` `iva-tools` (брокер)            | Загружено в `agy` (`plugin-magnific` / `iva-tools` валид. / отклон. >64) | Порог размера в `agy` / активных (`Eager`) | Вытеснено в `executor_metadata` (штатные `iva-tools`)                                    | Пути к строкам логов и трасс на `c1`                                                                                                              |
| ------------------------------------------------------------ | -------------------------------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------ | ---------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **08.12 15:20Z** (`fcf04150`) — **`tasks` OK**               | `iva-tools`, `plugin-magnific-magnific`                        | 14 штатных (`0` Magnific; до T2369)                | `0` (таймаут preload) / `14` / `0`                                       | нет отсечения / **14** (`~6 КБ`)           | **0** (`[]`)                                                                             | `trace/2026-12-08.jsonl:1797,1800,1802`; `acp-server-20261208_152021-3425099.log:90-92`; `conversations/fcf04150-c01d-4228-a0a0-8c5cc4351149.db`  |
| **08.12 14:24Z** (`48f11bca`, контрольный: 1 копия Magnific) | `iva-tools`, `plugin-magnific-magnific`                        | 14 штатных (`0` Magnific; до T2369)                | `326` / `14` / `0`                                                       | **~665 Б** / **144** (`62 064 Б`)          | **196** (`tasks` 765 Б, `write_card` 705 Б + 194 plug)                                   | `acp-server-20261208_142025-3368435.log:92`; `conversations/48f11bca-551a-4731-8265-afd11d603bd0.db`                                              |
| **09.12 00:31Z** (`2490e986`) — **`tasks` OK**               | `iva-tools`, `plugin-magnific-magnific`                        | 14 штатных + 326 копий Magnific (после `5f64fd4a`) | `0` (таймаут preload) / `127` (`14+113`) / **213**                       | **~1 326–1 430 Б** / **122** (`60 737 Б`)  | **5** (`[]` — только 5 крупных копий Magnific)                                           | `trace/2026-12-09.jsonl:417,432`; `acp-server-20261209_003015-4116855.log:88-303`; `conversations/2490e986-03f9-4ac9-9b6c-3f5c22470d8c.db`        |
| **09.12 05:00Z** (`214fec0a`, 1-й из 8) — **`goal` FAIL**    | `iva-tools`, `plugin-magnific-magnific`                        | 14 штатных + 326 копий Magnific                    | `326` / `127` (`14+113`) / **213**                                       | **~513 Б** / **173** (`65 284 Б`)          | **280** (`colleague`, `goal`, `schedule`, `tasks`, `write_card` + 47 iva-mag + 228 plug) | `trace/2026-12-09.jsonl:1189,1212`; `acp-server-20261209_050012-343852.log:88-302`; `conversations/214fec0a-9fb5-4708-bd76-21c43311b5a8.db`       |
| **09.12 12:24Z** (`80f5f24f`, 8-й из 8) — **`tasks` FAIL**   | `iva-tools`, `plugin-magnific-magnific`                        | 14 штатных + 326 копий Magnific                    | `326` / `127` (`14+113`) / **213**                                       | **~513 Б** / **173** (`65 284 Б`)          | **280** (`colleague`, `goal`, `schedule`, `tasks`, `write_card` + 47 iva-mag + 228 plug) | `trace/2026-12-09.jsonl:1901,1922,1989`; `acp-server-20261209_122015-1074843.log:88-301`; `conversations/80f5f24f-4f0c-4ae3-8e72-800f0494ba71.db` |
| **09.12 12:45Z** (`7fceb198`, non-broker fallback)           | `iva-tools` (без `IVA_BROKER_URL`), `plugin-magnific-magnific` | 6 fallback-инструментов                            | `326` / `6` / `0`                                                        | **~690 Б** / **141** (`61 986 Б`)          | **191** (`write_card` 705 Б + 190 plug)                                                  | `acp-server-20261209_124458-1136256.log:87-89`; `conversations/7fceb198-6af5-498d-8a8b-a17fc2a200ca.db`                                           |

## 3. Точки в коде и внесённая починка

1. **`agent/provider.ts:resolveAntigravityMcpServers`**:
   - Собирает прямые `stdio` MCP-серверы плагинов (`plugin-${entry.name}-${serverName}`) с сохранением прямого пути `plugin-magnific-magnific`.
   - Для каждого такого прямого `stdio` сервера вычисляет имя его прокси-связи (`mcp-<plugin>--<server>`, совпадает с `scripts/lib/plugin-build.ts:pluginConnectionName`) и передаёт список в `iva-tools` через `IVA_BROKER_EXCLUDE_CONNECTIONS`.
   - Использует `resolveDataDir(root, env.ASSISTANT_DATA_DIR)` вместо глобального `process.env`.
2. **`scripts/iva-acp-tools-mcp.ts:createBrokerToolsDispatcher`, `runStdioServer`, `compactSchemaNode`**:
   - Передаёт `excludeConnections` (из `IVA_BROKER_EXCLUDE_CONNECTIONS`) и `maxToolNameLength = 50` (`64 - "mcp_iva-tools_".length`) в `POST /iva/v1/broker/tools/list`.
   - На выходе дополнительно фильтрует имена по `^[a-zA-Z0-9_-]{1,64}$` с учётом префикса `mcp_iva-tools_`.
3. **`packages/iva-core/src/server.ts` (`/iva/v1/broker/tools/list`) и `packages/iva-core/src/tool-broker.ts:listTools`**:
   - Принимают и применяют `excludeConnections` (исключая дублирующиеся прямые плагины для ACP `iva-tools`, не затрагивая прямые провайдеры `tool-loop.ts` и `connection_search`) и `maxToolNameLength`.
   - В `compactSchemaNode` и `COMPACT_DESCRIPTIONS` убраны валидационные поля, не влияющие на контракт параметров (`pattern`, `format`, `minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `exclusiveMaximum`, `additionalProperties`), и свёрнуты nullable-объединения `anyOf: [{type: T}, {type: "null"}]` → `type: [T, "null"]`. Полная валидация Zod в `ToolBroker.executeTool` (`validateToolInput`) сохранена без изменений.
   - Итоговые размеры штатных схем `iva-tools` после починки (при пороге ~665 Б с прямым 326-инструментным Magnific): `tasks` **765 → 415 Б**, `goal` **587 → 454 Б**, `schedule` **593 → 481 Б**, `colleague` **583 → 576 Б**, `write_card` **705 → 621 Б**; все 14 штатных инструментов суммарно занимают **5 268 Б** и помещаются в бюджет `agy` с запасом.
