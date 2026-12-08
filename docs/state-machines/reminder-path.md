# Путь напоминания: проснулась → ход → итог в чат

```mermaid
---
title: "Путь напоминания от расписания до итога в чат"
---
stateDiagram-v2
  state "Legend" as legend {
    lg0: eve #8212; работало
    lg1: iva-core до T2334 #8212; сломано
    lg2: iva-core после T2334 #8212; как в eve
    lg3: Breaks AnswerReachesChat or StreamWaitsForBoundary
    lg4: Path to the AnswerReachesChat or StreamWaitsForBoundary bug
  }
  class lg0 teal
  class lg1 orange
  class lg2 blue
  class lg3 breaks
  class lg4 bugPath
  state "eve #8212; работало" as s0 {
    s1: Проснулась по расписанию
    s2: Ход идёт, модель думает и зовёт инструменты
    s3: Модель ответила, сервер пишет #171;ход закончен#187;
    s4: Граница хода #171;жду следующего#187; дошла до читателя
    s5: В чат уходит ответ Ивы
  }
  state "iva-core до T2334 #8212; сломано" as s6 {
    s7: Проснулась по расписанию
    s8: Ход идёт, модель думает и зовёт инструменты
    s9: Сервер закрыл поток на #171;ход закончен#187;
    s10: #171;Жду следующего#187; ушло в закрытый поток
    s11: В чат уходит #171;Не выполнено#187; #8212; ход не дал ответа
  }
  state "iva-core после T2334 #8212; как в eve" as s12 {
    s13: Проснулась по расписанию
    s14: Ход идёт, модель думает и зовёт инструменты
    s15: Модель ответила, сервер пишет #171;ход закончен#187;
    s16: Граница хода #171;жду следующего#187; дошла до читателя
    s17: В чат уходит ответ Ивы
  }
  [*] --> s1
  [*] --> s7
  [*] --> s13
  s1 --> s2: Ива создаёт ход
  s7 --> s8: Ива создаёт ход
  s13 --> s14: Ива создаёт ход
  s2 --> s3: модель ответила
  s8 --> s9: модель ответила, сервер сразу закрыл поток
  s14 --> s15: модель ответила
  s9 --> s10: сервер пишет #171;жду следующего#187;
  s9 --> s11: поток кончился без границы хода
  s3 --> s4: сервер пишет #171;жду следующего#187;
  s15 --> s16: сервер пишет #171;жду следующего#187;
  s10 --> s11: поток кончился без границы хода
  s4 --> s5: читатель дождался границы хода
  s16 --> s17: читатель дождался границы хода
  classDef breaks fill:#ffecee,stroke:#e72e3b,stroke-width:2.5px,color:#cd2834
  class s1 teal
  class s2 teal
  class s3 teal
  class s4 teal
  class s5 teal
  class s7 orange
  class s7 bugPath
  class s8 orange
  class s8 bugPath
  class s9 orange
  class s9 breaks
  class s9 bugPath
  class s10 orange
  class s10 breaks
  class s11 orange
  class s11 breaks
  class s11 bugPath
  class s13 blue
  class s14 blue
  class s15 blue
  class s16 blue
  class s17 blue
```

- Три дорожки — три сервера хода; красное — место поломки: правило «поток хода не кончается раньше «жду следующего»» (StreamWaitsForBoundary) и правило «Ива ответила — в чат уходит её ответ, а не «Не выполнено»» (AnswerReachesChat) ломаются только у iva-core до T2334.
- eve на `951deb0c`: сервер пишет «ход закончен», затем «жду следующего» (`eve/packages/eve/src/harness/emission.ts:220-229`), граница хода — только `session.*` (`eve/packages/eve/src/protocol/message.ts:798-803`), поэтому читатель всегда дожидался ответа.
- Поломка, iva-core на `af63e4d7`: поток закрывается уже на «ход закончен» (`packages/iva-core/src/server.ts:1035-1036`, `:1048-1050`), «жду следующего» (`:597`) уходит в закрытый поток; читатель, одинаковый на всех трёх коммитах, видит конец без границы (`scripts/lib/reminder-turn.ts:411`, `:469`), и `scripts/reminders/fire.ts:456-459` отправляет `:329` «Не выполнено: ход не дал ответа».
- После `cc10e9d8` (T2334, в beta как `c3835f97`): поток закрывается только на `session.*` (`packages/iva-core/src/server.ts:1068-1069`, `:1090-1091`), сервер пишет «ход закончен», затем «жду следующего» (`:598-611`) — как в eve.
- Собрано скиллом statechart из модели (код выхода 1 — правила ломаются, как задумано; `chart.mmd` совпадает с блоком выше): `TLA2TOOLS=$HOME/.local/share/tla/tla2tools.jar JAVA=/opt/homebrew/opt/openjdk/bin/java ~/.agents/skills/statechart/scripts/statechart docs/state-machines/reminder-path/ReminderPath.tla --view docs/state-machines/reminder-path/view.mjs --out <новая папка>`.
