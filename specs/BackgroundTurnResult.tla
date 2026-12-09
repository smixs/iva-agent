---- MODULE BackgroundTurnResult ----
\* Итог фонового хода. truth — то, чем ход кончился на сервере: text, quiet
\* (`iva:none`) или failed с причиной. В Mode="before" терминальное событие
\* пустое, а две независимые разборки (core client и reminder reader) собирают
\* итог из message/failure событий по-разному. В Mode="fixed" сервер кладёт один
\* outcome в терминальное событие атомарно; читатель только берёт его. Мутант
\* "dropOutcome" снова теряет outcome, "dropReason" — причину провала.
EXTENDS Naturals

CONSTANT Mode
ASSUME Mode \in {"before", "fixed", "dropOutcome", "dropReason"}

Outcomes == {"text", "quiet", "failed"}
NoOutcome == "none"
Lost == "lost"
Bare == "bare"
Running == "running"

VARIABLES truth, messageSeen, failureSeen, reason, terminal, client, reader
vars == <<truth, messageSeen, failureSeen, reason, terminal, client, reader>>

TypeOK == /\ truth \in {Running} \cup Outcomes
          /\ messageSeen \in BOOLEAN
          /\ failureSeen \in BOOLEAN
          /\ reason \in {"", "cause"}
          /\ terminal \in {NoOutcome, Bare} \cup Outcomes
          /\ client \in {NoOutcome, Lost} \cup Outcomes
          /\ reader \in {NoOutcome, Lost} \cup Outcomes

Init == /\ truth = Running
        /\ messageSeen = FALSE
        /\ failureSeen = FALSE
        /\ reason = ""
        /\ terminal = NoOutcome
        /\ client = NoOutcome
        /\ reader = NoOutcome

\* Промежуточный текст шага не является итогом, но старые разборки видели его
\* тем же событием message.completed, что и финальный текст.
WriteIntermediate == /\ truth = Running
                     /\ ~messageSeen
                     /\ messageSeen' = TRUE
                     /\ UNCHANGED <<truth, failureSeen, reason, terminal, client, reader>>

FinishText == /\ truth = Running
              /\ truth' = "text"
              /\ messageSeen' = TRUE
              /\ UNCHANGED <<failureSeen, reason, terminal, client, reader>>

FinishQuiet == /\ truth = Running
               /\ truth' = "quiet"
               /\ messageSeen' = TRUE
               /\ UNCHANGED <<failureSeen, reason, terminal, client, reader>>

Fail == /\ truth \in {Running, "text", "quiet"}
        /\ terminal = NoOutcome
        /\ truth' = "failed"
        /\ failureSeen' = TRUE
        /\ reason' = IF Mode = "dropReason" THEN "" ELSE "cause"
        /\ UNCHANGED <<messageSeen, terminal, client, reader>>

\* Сервер завершает ход. В новом ядре итог едет в этом же событии; в старом
\* терминальном событии итога не было, поэтому потребители разбирали поток сами.
EmitTerminal == /\ truth \in Outcomes
                /\ terminal = NoOutcome
                /\ terminal' = IF Mode \in {"fixed", "dropReason"} THEN truth ELSE Bare
                /\ UNCHANGED <<truth, messageSeen, failureSeen, reason, client, reader>>

\* Старый Client.result брал последний message.completed и мог принять
\* промежуточный текст за итог даже после позднего провала хода.
OldClientRead == /\ terminal # NoOutcome
                 /\ client = NoOutcome
                 /\ client' = IF messageSeen THEN "text" ELSE Lost
                 /\ UNCHANGED <<truth, messageSeen, failureSeen, reason, terminal, reader>>

\* Старый читатель напоминания смотрел уже на turn.failed: на том же потоке он
\* называл провал там, где Client.result отдавал текст. Это и есть второй разбор.
OldReaderRead == /\ terminal # NoOutcome
                 /\ reader = NoOutcome
                 /\ reader' = IF failureSeen THEN "failed"
                               ELSE IF messageSeen THEN "text"
                               ELSE Lost
                 /\ UNCHANGED <<truth, messageSeen, failureSeen, reason, terminal, client>>

\* Новый читатель не разбирает события: оба потребителя берут один итог ядра.
CoreRead == /\ terminal \in Outcomes
            /\ client = NoOutcome
            /\ reader = NoOutcome
            /\ client' = terminal
            /\ reader' = terminal
            /\ UNCHANGED <<truth, messageSeen, failureSeen, reason, terminal>>

\* Терминальное событие без итога — само по себе провал с причиной, а не потерянный ход.
MissingOutcomeRead == /\ terminal = Bare
                      /\ client = NoOutcome
                      /\ reader = NoOutcome
                      /\ client' = "failed"
                      /\ reader' = "failed"
                      /\ UNCHANGED <<truth, messageSeen, failureSeen, reason, terminal>>

Done == /\ client # NoOutcome /\ reader # NoOutcome
        /\ UNCHANGED vars

Next == WriteIntermediate \/ FinishText \/ FinishQuiet \/ Fail \/ EmitTerminal
        \/ (IF Mode = "before" THEN OldClientRead \/ OldReaderRead ELSE CoreRead \/ MissingOutcomeRead)
        \/ Done
Spec == Init /\ [][Next]_vars

\* У завершённого чтения ровно один итог, и оба потребителя видят один и тот же.
OneOutcome == /\ client # NoOutcome /\ reader # NoOutcome
              => /\ client = reader
                 /\ client \in Outcomes

\* Провал — не молчание и не текст без причины.
FailureNamed == client = "failed" => reason # ""

\* В новом ядре терминальное событие само несёт точный итог хода.
TerminalCarriesOutcome == /\ Mode = "fixed"
                          /\ terminal # NoOutcome
                          => terminal = truth

\* Прочитанный итог совпадает с тем, чем ход кончился на сервере.
ReadMatchesTruth == /\ client # NoOutcome /\ reader # NoOutcome
                    => /\ client = truth
                       /\ reader = truth
====
