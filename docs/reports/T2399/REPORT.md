# T2399 — USERBOT-REFUSED: разбор `ECONNREFUSED` связи `telegram-userbot` на c1 после T2369

Просьба R286 (слова W1109–W1110, решение W1111, продолжение T2369).

**Итог одной фразой:** `ECONNREFUSED` по `telegram-userbot` на c1 — не потеря кода после T2369, а выключенная opt-in служба без токена и входа владельца (`iva-telegram-userbot.service` `disabled`/`inactive`, порт `8724` пуст); живая Ива инструментов личного Telegram не теряла, а напоминание `r-cc50aa` читало группу через общехостовый CLI `~/.telegram-proxy/tg` (порт `10256`) — добавлен пропуск ненастроенной opt-in связи с одним `console.warn` и подсказкой `iva userbot setup` без 10-минутных повторов.

## 1. Причина отказа (c1, только чтение, 09.12 07:26 Ташкента)

- **Активная версия на c1:** `~/iva/current -> /home/shima/iva/versions/0.5.15-cd23e7e0b577+acb8f775` (`previous: 0.5.15-5f64fd4afc41+acb8f775`, `~/iva/data/active.json`).
- **Куда стучится Ива:** `~/iva/current/agent/connections/telegram-userbot.ts` → `http://127.0.0.1:${process.env.TELEGRAM_MCP_PORT ?? "8724"}/mcp`. В `~/iva/current/.env` нет `TELEGRAM_MCP_PORT`, `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, `TELEGRAM_MCP_TOKEN` (заданы только `ASSISTANT_DATA_DIR=data`, `IVA_PORT=8723`), поэтому запросы шли на `http://127.0.0.1:8724/mcp` с пустым токеном.
- **Служба `iva-telegram-userbot.service`:**
  - `systemctl --user is-enabled iva-telegram-userbot.service` → `disabled`
  - `systemctl --user is-active iva-telegram-userbot.service` → `inactive` (`inactive (dead)`)
  - `~/iva/current/bin/iva.mjs userbot diagnose --json` → `{"state":"off","reason":"service_off"}`
  - `journalctl --user -u iva-telegram-userbot.service --no-pager` → `-- No entries --` (за всё время)
  - `~/iva/current/services/telegram-userbot/.venv` → `No such file or directory`
- **Порт и токен входа:**
  - `ss -tlnp`: порт `8724` никто не слушает (`127.0.0.1:8723` — `iva`, `127.0.0.1:8730` — MCP proxy magnific, `172.17.0.1:10256` — общехостовый `telegram-proxy`).
  - `~/iva/data/`: нет `telegram-userbot.token` и нет `telegram-userbot.session` (`find ~/iva -maxdepth 3 \( -name "*userbot*" -o -name "*.session*" \)` — пусто).
- **Порядок старта служб:** в `/home/shima/.config/systemd/user/iva-telegram-userbot.service` указано `After=network-online.target iva.service` и `Wants=iva.service`; юнит opt-in, включается только `iva userbot setup`, `iva.service` его не тянет.
- **Почему 0 строк за 48 ч до T2369 и 4 строки после (`00:04:30Z`, `00:10:43Z`, `00:30:08Z`, `01:00:18Z` UTC):** до `5f64fd4a` (T2369, выложен `00:03:36Z`, рестарт на `cd23e7e0` `00:10:05Z`) `packages/iva-core/src/mcp-client.ts:listTools` молча глотал ошибки (`catch {}` → `[]`). После T2369 `reportListFailure` стал писать `console.error` не чаще раза в 10 минут — отсюда 4 строки при ходах модели.

## 2. Что теряет живая Ива и как сработало напоминание `r-cc50aa`

- **Инструменты личного Telegram (`connection__telegram-userbot__*`):**
  - До T2369 (18 файлов `~/iva/data/sessions/iva_*.json` за 08.12 `11:00Z`–`22:16Z`): **0 вызовов** `connection__telegram-userbot__*`, `connection_search` вернул 0 совпадений в 7 из 7 вызовов (`iva_66ebcc8c`, `iva_5bb36b42`, `iva_969644b4`, `iva_cb23c643`, `iva_96faae62`, `iva_8a081ad9`, `iva_1491e2fb`).
  - После T2369 (4 новые сессии 09.12 `00:04Z`–`01:03Z` + обновляемая `iva_1491e2fb9e2347f6bb6169a98d2ff669.json`): **0 вызовов** `connection__telegram-userbot__*`; `connection_search` в `iva_ad9b4105021241bd8bd69cb4f78ed840.json` (`2026-12-09T00:04:40Z`, сохранён в `/home/shima/iva/data/tool-outputs/connection_search-1796774680676-da16e617.txt`) вернул 20 инструментов — все из `mcp-magnific--magnific`, 0 из `telegram-userbot`.
  - По всем 30 файлам `~/iva/data/trace/*.jsonl` (последние 30 дней): **0 вызовов** инструментов с `userbot` в `toolName` (единственное вхождение строки `telegram-userbot` — `2026-11-19.jsonl:1291`, вызов `load_skill`).
  - Вывод: `iva-telegram-userbot` на c1 не был настроен ни до, ни после T2369 — живая Ива инструментов не теряла.
- **Канал чтения группы напоминанием `r-cc50aa` в 06:00 Ташкента (`01:00 UTC`):**
  - Противоречия со статусом `iva-telegram-userbot` нет. В `~/iva/data/reminders.json` (строка 298) `r-cc50aa` явно предписывает читать группу командой host-CLI: `TG_AGENT=iva /home/shima/.telegram-proxy/tg list-messages --chat-id -1002245981344 --limit 15`.
  - Подтверждение выполнения 09.12: журнал `iva.service` (`01:00:00Z`–`01:00:54Z`, `reminders: r-cc50aa kept quiet: Проверила группу «барсук бобрил кота»...`), трасса `~/iva/data/trace/2026-12-09.jsonl` (строки 463–477, сессия `iva_bdef02f536414c6bb3ab50d34f29d5ec`), связь с ACP в `~/iva/data/acp-sessions.json` (`acpSessionId: bee4e871-c16a-4b76-b396-cebd909cb710`), и транскрипт `~/.gemini/antigravity-cli/brain/bee4e871-c16a-4b76-b396-cebd909cb710/.system_generated/logs/transcript.jsonl` (строка 3, `01:00:29Z`: вызов `run_command` с `TG_AGENT=iva /home/shima/.telegram-proxy/tg list-messages --chat-id -1002245981344 --limit 15`).
  - `~/.telegram-proxy/tg` обращается по HTTP MCP к общехостовому `telegram-proxy` на `172.17.0.1:10256`, а не к opt-in `iva-telegram-userbot` на `127.0.0.1:8724`.

## 3. Исход P2(б) и правка

Решение D4677 в книге: выбран исход **(б)** — служба opt-in выключена, токена и входа владельца нет.

- `packages/iva-core/src/types.ts`, `packages/iva-core/src/definitions.ts`: добавлено необязательное поле `unconfiguredReason?: () => string | null | undefined | Promise<string | null | undefined>` в `McpConnectionDefinition` и `defineMcpClientConnection`.
- `packages/iva-core/src/mcp-client.ts`: если `unconfiguredReason()` возвращает непустую подсказку, `listTools()` сбрасывает кэш/сессию, не делает сетевой запрос, пишет **одно** предупреждение `console.warn('[iva-core] MCP connection "<name>": <hint>')` без повторов каждые 10 минут и возвращает `[]`. Как только `unconfiguredReason()` начинает возвращать `null`/`undefined` (после `iva userbot setup`), клиент сбрасывает флаг предупреждения и подключается без перезапуска Ивы. Настроенные связи и ошибки вроде HTTP 401/реального падения прокси по-прежнему идут в `console.error` раз в 10 минут. `callTool()` для ненастроенной связи сразу возвращает понятную ошибку с подсказкой.
- `agent/connections/telegram-userbot.ts`: задан `unconfiguredReason: () => proxyToken() ? null : "userbot не настроен: iva userbot setup"`.

## 4. Проверка

- `scripts/iva-core-mcp-handshake.test.ts`:
  - **До правки (на базе `ff55910d`):** 3 pass, **2 fail** (`unconfigured telegram-userbot logs one setup warning without ECONNREFUSED errors or 10-minute repeats` → `actual: 3, expected: 0` по `console.error`; `telegram-userbot connects without restart once setup writes telegram-userbot.token` → `actual: 0, expected: 1` по `console.warn`).
  - **После правки:** 5 pass, 0 fail.
- **Радиус правки** (`iva-core-mcp-handshake`, `connection-search-ranking`, `iva-core-runtime`, `iva-core-stream-boundary`, `iva-core-skill-load`, `iva-acp-tools-mcp`, `iva-ambition-goals`, `plugin-build`, `plugin-build-eve`, `mcp-schema-intersections`, `trace-hook`, `userbot-tool-contracts`, `userbot-health`, `userbot-health-cli`, `cli/userbot`, `cli/userbot-entrypoints`): 137 pass, 0 fail, 2 skip (нет локального python venv userbot).
- `npm run typecheck` — exit 0; `npm run lint` — exit 0.

## 5. План выкладки на c1 (партией вместе с T2370 и R286, Иву сейчас не трогали)

c1 на этом шаге только читался, сервис `iva.service` не перезапускался.

```text
c1-target: ~/iva
c1-mode: manual
c1-apply: PATH=$HOME/.local/bin:$HOME/.nvm/versions/node/v24.15.0/bin:$PATH iva update --verbose
c1-verify: grep -q "unconfiguredReason" $HOME/iva/current/packages/iva-core/src/mcp-client.ts && grep -q "userbot не настроен: iva userbot setup" $HOME/iva/current/agent/connections/telegram-userbot.ts && systemctl --user is-active iva && curl -fsS http://127.0.0.1:8723/eve/v1/health
c1-rollback: PATH=$HOME/.local/bin:$HOME/.nvm/versions/node/v24.15.0/bin:$PATH iva rollback
```

После выкладки партии в журнале `iva.service` при отсутствии `data/telegram-userbot.token` появится ровно одна строка `MCP connection "telegram-userbot": userbot не настроен: iva userbot setup` вместо повторяющихся каждые 10 минут `tools/list failed: fetch failed (ECONNREFUSED)`. Если владелец захочет включить встроенный `iva-telegram-userbot`, это делается через `iva userbot setup` и QR-вход (решение за владельцем через `pi`).
