# T2368: load_skill в iva-core снова отдаёт текст живых скиллов

Просьба R283, сценарий 1 (слова W1087), P0. После перехода c1 на iva-core (08.12 15:34 по Ташкенту)
`load_skill` отдавал для живых скиллов владельца и плагинов только `name`, `description` и `files`.
Текста инструкции не было. Подсчёт по `~/iva/data/sessions`: 83 вызова, 56 пустых. Пустыми были все
13 живых скиллов: reply-format, telegram, security-defense, promise-trap и остальные.

## Причина

Код `origin/beta` 37c2a4e2:

- Живой скилл приходит из резолвера `agent/skills/custom.ts` в форме `CustomSkill`
  (`agent/lib/custom-skills.ts:29-34`): `{ description, markdown, files? }`. В `markdown` лежит
  весь SKILL.md вместе с frontmatter, в той форме, которую принимал eve.
- `packages/iva-core/src/server.ts:509-522` кладёт результат резолвера в карту скиллов хода как
  `SkillDefinition`, ничего не приводя.
- `packages/iva-core/src/tool-broker.ts:435-451` отдаёт `content: skill.content`. У живого скилла
  этого поля нет, поэтому оно пропадает из JSON-ответа.
- Статический скилл собирает `parseFrontmatterSkill` (`server.ts:85-98`), и у него `content` есть.
  Поэтому watch, goal, rich-replies, google-workspace и task-management приходили с текстом.

Ответы на вопросы pi (заметка 09.12 04:4x):

1. **security-defense.** На c1 он есть и статический (`agent/skills/security-defense/SKILL.md`), и
   живой (`data/custom/agent/skills/security-defense/`). Живой перекрывает статический: так было в eve,
   так написано в `agent/skills/custom.ts`. Поэтому вызов и возвращался пустым. Порядок слияния
   правильный, менять его не нужно. Ошибка была только в форме поля. Тест закрепляет и перекрытие,
   и текст.
2. **google-workspace и task-management.** Это плоские статические скиллы `agent/skills/google-workspace.md`
   и `agent/skills/task-management.md`, а не папки, поэтому они несут `content`. `markdown` приходит
   из одного источника: `readLiveSkills`, то есть свой слой владельца плюс плагины.

## Правка (коммит 1d9e5d52)

Правка в одной точке приведения, `server.ts`. Здесь я согласен с разделом «Где не согласен» в спеке.

- `normalizeSkillDefinition(name, skill)` (`server.ts:151`) сделан по образцу `normalizeInstructionPiece`.
  Если у скилла есть `content`, он возвращается как есть. Если есть `markdown`, в `content` попадает
  тело без frontmatter: тот же `parseFrontmatterSkill`, что у статических скиллов. Описание
  резолвера остаётся главным; если его нет, берётся описание из шапки. Скилл без текста отбрасывается.
- Цикл динамических скиллов хода (`server.ts:541-544`) кладёт в карту уже приведённый скилл.
- В `types.ts:600` поле `SkillDefinition.files` теперь имеет тип `string | Uint8Array`: у живых скиллов
  там байты, а прежний тип об этом не знал.

Почему не только `tool-broker.ts`: карта скиллов хода общая. Её читает и брокер (`load_skill`), и
каталог в системной подсказке (`server.ts:555-560`). Если приводить форму на входе в карту, все
потребители получают одну форму, а у брокера нет второго правила. Сам брокер не тронут.

## Форма ответа: eve и iva-core

eve до замены (`git show e299e022^`), `eve/packages/eve/src/execution/tools/load-skill.ts:21-46`.

| Что                    | eve                                                                                                                                                                                                                     | iva-core 37c2a4e2 (`tool-broker.ts:435-451`)                 | iva-core после правки                       |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ | ------------------------------------------- |
| Текст живого скилла    | строка: тело SKILL.md без frontmatter (`:38` → `runtime/skills/sandbox-access.ts:53`)                                                                                                                                   | **нет** (`content` undefined, поле выпадает из JSON)         | `content`: тело без frontmatter             |
| Текст статического     | строка `authoredSkill.markdown` (`:43`), тело без frontmatter (`internal/helpers/markdown.ts:163`)                                                                                                                      | `content`: тело без frontmatter (`server.ts:85-98`)          | без перемен                                 |
| Имя и описание         | не отдавались, только текст                                                                                                                                                                                             | `name`, `description`                                        | без перемен                                 |
| Файлы пакета           | не перечислялись; пакет раскладывался в песочницу `$HOME/.agents/skills/<name>/` (`shared/skill-paths.ts:5`)                                                                                                            | `files`: имена файлов, если они есть                         | без перемен, у живых скиллов тоже есть      |
| Живой и статический с одним именем | побеждает живой (`:31`)                                                                                                                                                                                 | побеждает живой (`server.ts:513-520`)                        | без перемен                                 |
| Нет такого скилла      | ошибка `No skill named "x". Available skills: …` (`:46`, `:70-74`)                                                                                                                                                      | `{ error, availableSkills }` (`:439-443`)                    | без перемен                                 |

Смысл совпадает с eve: модель получает текст инструкции без frontmatter. iva-core отдаёт его объектом
с именем, описанием и файлами, а не голой строкой. Эту форму брокер задал при замене, и для статических
скиллов она уже работала. Менять её задача не просила.

## Проверка

Тест `scripts/iva-core-skill-load.test.ts`: сквозной ход настоящего `startIvaServer` с настоящим
резолвером `agent/skills/custom.ts`. Поддельная модель зовёт `load_skill`, ответ читается из потока
событий сессии, из того же `action.result`, по которому идёт живой подсчёт.

| Случай                                                                                    | 37c2a4e2 без правки                                     | после |
| ----------------------------------------------------------------------------------------- | ------------------------------------------------------- | ----- |
| живой скилл владельца, пакет: текст и `files`                                             | ✖ `actual: { name, description, files }`, без `content` | ✔     |
| живой скилл владельца, плоский `.md`; скилл плагина с `files`                             | ✖                                                       | ✔     |
| статический скилл: ответ как раньше                                                       | ✔                                                       | ✔     |
| живой `security-defense` перекрывает статический и отдаёт свой текст                      | ✖                                                       | ✔     |
| каталог в системной подсказке видит все скиллы с описаниями                               | ✔                                                       | ✔     |
| `normalizeSkillDefinition`: `content` как есть, `markdown` → тело, без текста → null      | ✖ `not a function`                                      | ✔     |

Тест лежит в `scripts/`, рядом с `iva-core-runtime.test.ts` (решение D4603). `npm test` берёт только
`agent/`, `scripts/` и `services/`, так что тест в `packages/` никто бы не запускал.

- `npm run typecheck`: exit 0. `npm run lint`: exit 0.
- Зона правки: `scripts/iva-core-*`, `scripts/telegram-*`, `agent/lib/custom-*`, `agent/lib/plugin-*`,
  `scripts/stop-mid-turn`. Итог: 385 pass, 0 fail.
- Полный `npm test` упёрся в 580 с. 16 падений в `scripts/cli/post.test.ts` и `scripts/install-shell.test.ts`
  повторяются на 37c2a4e2 без правки: временный каталог фабрики лежит под `~/.local`, и `post`
  отказывает с `refusing dot-path`. С правкой они не связаны.

## Выкладка на c1 (W407, до приёмки)

Ветка задачи `factory/T2368` стоит на 37c2a4e2 и T2369 не содержит. В `beta` к этому времени уже был
T2369 (5f64fd4a, выложен на c1 своим исполнителем). Поэтому правка легла поверх него отдельным
cherry-pick:

- `origin/beta` 5f64fd4a → **cd23e7e0** (cherry-pick 1d9e5d52, fast-forward без force). Перед push
  объединённый код прошёл проверки: iva-core, custom-skills, connection-search: 58 pass. typecheck 0.
- c1, 09.12 05:09–05:10 по Ташкенту: `iva update --verbose` → `0.5.15-5f64fd4afc41+acb8f775 → 0.5.15-cd23e7e0b577+acb8f775`.
  После неё `iva version` показывает `commit cd23e7e0b577 · updates beta`, служба `iva` active,
  health отвечает `{"ok":true,"runtime":"iva-core"}`.
- Откат одной командой: `iva rollback`. Он переключает `~/iva/current` на `0.5.15-5f64fd4afc41+acb8f775`
  (это `previous` в `data/active.json`) и перезапускает службы. Чтобы следующий `iva update` не вернул
  правку, нужен ещё `git revert cd23e7e0` в `beta`.
- Когда ветка задачи вольётся в `beta`, там уже будет такое же изменение, поэтому слияние пройдёт без
  конфликта.

План для шага на c1 (команды выполняются на c1):

```
c1-target: ~/iva
c1-mode: manual
c1-apply: PATH=$HOME/.local/bin:$HOME/.nvm/versions/node/v24.15.0/bin:$PATH iva update --verbose
c1-verify: grep -q normalizeSkillDefinition $HOME/iva/current/packages/iva-core/src/server.ts && systemctl --user is-active iva && curl -fsS http://127.0.0.1:8723/eve/v1/health
c1-rollback: PATH=$HOME/.local/bin:$HOME/.nvm/versions/node/v24.15.0/bin:$PATH iva rollback
```

## Живая проверка на c1

Подсчёт делает `docs/reports/T2368/count_load_skill.py` по `~/iva/data/sessions/iva_*.json`, только
чтение. «Пусто» значит, что в ответе нет непустого `content`; ответ «нет такого скилла» пустым не считается.
Если ответ ушёл в файл, скрипт читает `fullOutputFile`.

|                                                                 | вызовов `load_skill` | пустых | живые скиллы владельца          |
| --------------------------------------------------------------- | -------------------- | ------ | ------------------------------- |
| до (08.12 16:03 – 09.12 05:10, 18 сессий)                       | 83                   | 56     | 13 из 13 пустые                 |
| после (технический ход, канал eve, 09.12 05:10, сессия `iva_63cc4de9…`) | 1             | 0      | reply-format: `content` 3963 символа, `files` |

- Технический ход: «вызови load_skill с name=reply-format, затем ответь одним словом: ок». Модель
  вызвала `load_skill`, ответила «ок», ход завершён за один шаг. Наружу ничего не отправлялось.
- Проба боевого `normalizeSkillDefinition` на данных c1, только чтение: у 57 из 57 живых скиллов
  (свой слой и плагины drive-watch, magnific) непустой текст. Примеры: drive-watch (плагин) — 1860
  символов и 3 файла, security-defense — 7134 символа и 7 файлов, telegram — 6353 символа и 30 файлов.

## Замечено, вне объёма задачи

- `use-spark` занимает 68 КБ, а брокер держит в ответе не больше 24 КБ
  (`tool-broker.ts`: `MAX_INLINE_TOOL_OUTPUT_BYTES`). Остальное уходит в файл, и модель видит голову и
  хвост. Это отдельное решение.
- Файлы пакета перечисляются по имени, но, в отличие от eve, никуда не раскладываются, и пути к ним
  модель не получает. В `files` попадают и резервные копии владельца (`SKILL.md.bak-*` у reply-format).
- Подсказку eve «это связь, а не скилл» (`load-skill.ts:47-59`) iva-core не перенёс.
