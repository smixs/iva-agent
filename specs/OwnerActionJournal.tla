---- MODULE OwnerActionJournal ----
\* Модель перехода журнала внешних операций с ключей 0.5.17 на ключи T3133/T3206.
\* Таблица сценариев — эталон владения записью: один и тот же отдельный ход
\* (helper/reminder/fire) повторяться не должен, а ход другого дня или другого id
\* обязан получить новую запись даже при совпадении текста и адресата.
EXTENDS Naturals, FiniteSets

CONSTANT Mutant

ASSUME Mutant \in {
  "none",
  "chat-swallows-helper",
  "same-helper-duplicate",
  "date-sticky",
  "overnight-sticky"
}

NoDay == "no-day"
NoWindow == "no-window"
NoId == "no-id"

Old(kind, day, startHour, endHour, window, id) ==
  [kind |-> kind, day |-> day, startHour |-> startHour, endHour |-> endHour, window |-> window, id |-> id]

Turn(kind, day, hour, window, id) ==
  [kind |-> kind, day |-> day, hour |-> hour, window |-> window, id |-> id]

Scenario(old, turn, same) ==
  [old |-> old, turn |-> turn, same |-> same]

Scenarios == {
  \* Интервальный календарный слот узнаётся в свой час.
  Scenario(Old("hours", "d14", 8, 11, NoWindow, NoId), Turn("chat", "d14", 9, "morning", NoId), TRUE),
  Scenario(Old("hours", "d14", 13, 17, NoWindow, NoId), Turn("chat", "d14", 14, "day", NoId), TRUE),
  \* Тот же текст вне интервала — другая операция.
  Scenario(Old("hours", "d14", 8, 11, NoWindow, NoId), Turn("chat", "d14", 14, "day", NoId), FALSE),
  \* Ночной интервал продолжается после полуночи, но не захватывает следующий вечер.
  Scenario(Old("hours", "d14", 23, 5, NoWindow, NoId), Turn("chat", "d15", 1, "night", NoId), TRUE),
  Scenario(Old("hours", "d14", 23, 5, NoWindow, NoId), Turn("chat", "d15", 23, "evening", NoId), FALSE),
  \* Голая дата действует только до конца своей локальной даты.
  Scenario(Old("date", "d14", 0, 0, NoWindow, NoId), Turn("chat", "d14", 15, "day", NoId), TRUE),
  Scenario(Old("date", "d14", 0, 0, NoWindow, NoId), Turn("chat", "d15", 9, "morning", NoId), FALSE),
  Scenario(Old("date", "d14", 0, 0, NoWindow, NoId), Turn("chat", "d20", 9, "morning", NoId), FALSE),
  \* Слот окна чата узнаёт только то же окно того же дня.
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("chat", "d14", 9, "morning", NoId), TRUE),
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("chat", "d14", 15, "day", NoId), FALSE),
  \* Запись чата не поглощает отдельное поручение helper/reminder даже с тем же текстом.
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("helper", "d14", 9, "morning", "h1"), FALSE),
  Scenario(Old("window", "d14", 0, 0, "morning", NoId), Turn("reminder", "d14", 9, "morning", "r1"), FALSE),
  \* Отдельные ходы совпадают только по своему виду и id.
  Scenario(Old("helper", NoDay, 0, 0, NoWindow, "h1"), Turn("helper", "d14", 9, "morning", "h1"), TRUE),
  Scenario(Old("helper", NoDay, 0, 0, NoWindow, "h1"), Turn("helper", "d14", 9, "morning", "h2"), FALSE),
  Scenario(Old("helper", NoDay, 0, 0, NoWindow, "h1"), Turn("chat", "d14", 9, "morning", NoId), FALSE),
  Scenario(Old("reminder", NoDay, 0, 0, NoWindow, "r1"), Turn("reminder", "d14", 9, "morning", "r1"), TRUE),
  Scenario(Old("fire", NoDay, 0, 0, NoWindow, "f1"), Turn("fire", "d14", 9, "morning", "f1"), TRUE)
}

HourInInterval(hour, startHour, endHour) ==
  IF startHour < endHour
    THEN hour >= startHour /\ hour < endHour
    ELSE hour >= startHour \/ hour < endHour

PrevDay(day) ==
  IF day = "d15" THEN "d14"
  ELSE IF day = "d20" THEN "d19"
  ELSE "d13"

BaseMatches(old, turn) ==
  IF turn.kind # "chat"
    THEN old.kind = turn.kind /\ old.id = turn.id
    ELSE IF old.kind \in {"helper", "reminder", "fire"}
      THEN FALSE
      ELSE IF old.kind = "date"
        THEN old.day = turn.day
        ELSE IF old.kind = "window"
          THEN old.day = turn.day /\ old.window = turn.window
          ELSE IF old.kind = "hours"
            THEN
              /\ HourInInterval(turn.hour, old.startHour, old.endHour)
              /\ \/ old.day = turn.day
                 \/ /\ old.startHour > old.endHour
                    /\ turn.hour < old.endHour
                    /\ old.day = PrevDay(turn.day)
            ELSE FALSE

Matches(old, turn) ==
  IF Mutant = "chat-swallows-helper" /\ turn.kind # "chat" /\ old.kind \in {"date", "window", "hours"}
    THEN TRUE
    ELSE IF Mutant = "same-helper-duplicate" /\ old.kind = "helper" /\ turn.kind = "helper" /\ old.id = turn.id
      THEN FALSE
      ELSE IF Mutant = "date-sticky" /\ old.kind = "date" /\ turn.kind = "chat"
        THEN TRUE
        ELSE IF Mutant = "overnight-sticky" /\ old.kind = "hours" /\ turn.kind = "chat" /\ turn.day # old.day /\ HourInInterval(turn.hour, old.startHour, old.endHour)
          THEN TRUE
          ELSE BaseMatches(old, turn)

VARIABLES scenario, entries, done

vars == <<scenario, entries, done>>

TypeOK ==
  /\ scenario \in Scenarios
  /\ entries \in SUBSET {"old", "new"}
  /\ "old" \in entries
  /\ done \in BOOLEAN

Init ==
  \E s \in Scenarios:
    /\ scenario = s
    /\ entries = {"old"}
    /\ done = FALSE

Migrate ==
  /\ done = FALSE
  /\ done' = TRUE
  /\ IF Matches(scenario.old, scenario.turn)
       THEN entries' = entries
       ELSE entries' = entries \cup {"new"}
  /\ UNCHANGED scenario

Spec == Init /\ [][Migrate]_vars

\* Одна операция после перехода не порождает вторую запись.
NoDuplicateEntry ==
  scenario.same => Cardinality(entries) <= 1

\* Операция другого дня, окна, вида или id не может быть поглощена старой записью.
DifferentOperationWritten ==
  done => (~scenario.same => Cardinality(entries) = 2)

====
