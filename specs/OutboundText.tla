---- MODULE OutboundText ----
\* Доверенная обработка исходящего текста (ADR-0037): обработчик плагина идёт ДО
\* outbound-Gate, а сбой или зависание откатывает отправку к исходному тексту.
\* Модель намеренно маленькая: не содержимое, а порядок событий
\* plugin -> gate -> transport -> wake (при потере квитанции или окончательном отказе).
\* Один кусок ответа: rich -> HTML -> plain возможен только при известном отказе.
EXTENDS Naturals

CONSTANT Mode
ASSUME Mode \in {"fixed", "rollback-loses", "gate-before-plugin", "blind-retry",
                  "silent-unknown", "silent-refusal"}

None == "none"
Original == "original"
Transformed == "transformed"
Lost == "lost"

VARIABLES plugin, pluginOutput, gateInput, sent, route, copies, outcome, wakeLogged
beforeDelivery == <<plugin, pluginOutput, gateInput, sent>>
delivery == <<route, copies, outcome, wakeLogged>>
vars == <<beforeDelivery, delivery>>

Paths == {"rich", "html", "plain"}

TypeOK == /\ plugin \in {None, "ok", "failed"}
          /\ pluginOutput \in {None, Original, Transformed, Lost}
          /\ gateInput \in {None, Original, Transformed, Lost}
          /\ sent \in {None, Original, Transformed, Lost}
          /\ route \in Paths \cup {None, "wake", "done"}
          /\ copies \in 0..3
          /\ outcome \in {None, "confirmed", "refused", "unknown"}
          /\ wakeLogged \in BOOLEAN

Init == /\ plugin = None
        /\ pluginOutput = None
        /\ gateInput = None
        /\ sent = None
        /\ route = None
        /\ copies = 0
        /\ outcome = None
        /\ wakeLogged = FALSE

\* Успешный доверенный обработчик вернул строку. Это может быть тот же текст
\* побайтно; для порядка событий важен случай, где он изменился.
PluginOk == /\ plugin = None
            /\ plugin' = "ok"
            /\ pluginOutput' = Transformed
            /\ UNCHANGED <<gateInput, sent, delivery>>

\* Исключение, не-строка или timeout. В исправленном ядре результат всегда исходный
\* текст; мутант откатывается к потерянному/частичному результату.
PluginFailed == /\ plugin = None
                /\ plugin' = "failed"
                /\ pluginOutput' = IF Mode = "rollback-loses" THEN Lost ELSE Original
                /\ UNCHANGED <<gateInput, sent, delivery>>

\* Гейт читает результат преобразования. Мутант разрешает гейту сработать до ответа
\* плагина — ровно тот порядок, при котором секрет, добавленный плагином, ушёл бы мимо
\* проверки.
Gate == /\ gateInput = None
        /\ IF Mode = "gate-before-plugin"
             THEN gateInput' = Original
             ELSE /\ plugin # None
                  /\ gateInput' = pluginOutput
        /\ UNCHANGED <<plugin, pluginOutput, sent, delivery>>

Send == /\ gateInput # None
        /\ sent = None
        /\ sent' = gateInput
        /\ route' \in {"rich", "html"}
        /\ UNCHANGED <<plugin, pluginOutput, gateInput, copies, outcome, wakeLogged>>

Fallback == CASE route = "rich" -> "html"
              [] route = "html" -> "plain"

Confirmed == /\ route \in Paths
             /\ route' = "done"
             /\ outcome' = "confirmed"
             /\ copies' = copies + 1
             /\ UNCHANGED <<beforeDelivery, wakeLogged>>

Refused == /\ route \in Paths
           /\ route' = CASE route # "plain" -> Fallback
                        [] Mode = "silent-refusal" -> "done"
                        [] OTHER -> "wake"
           /\ outcome' = "refused"
           /\ UNCHANGED <<beforeDelivery, copies, wakeLogged>>

\* Запрос мог дойти и создать сообщение. По потерянной квитанции шов этого не знает.
Unknown == /\ route \in Paths
           /\ outcome' = "unknown"
           /\ copies' \in {copies, copies + 1}
           /\ route' = CASE Mode = "blind-retry" /\ route # "plain" -> Fallback
                        [] Mode = "silent-unknown" -> "done"
                        [] OTHER -> "wake"
           /\ UNCHANGED <<beforeDelivery, wakeLogged>>

Wake == /\ route = "wake"
        /\ route' = "done"
        /\ wakeLogged' = TRUE
        /\ UNCHANGED <<beforeDelivery, copies, outcome>>

Done == route = "done" /\ UNCHANGED vars

Next == PluginOk \/ PluginFailed \/ Gate \/ Send \/ Confirmed \/ Refused \/ Unknown \/ Wake \/ Done
Spec == Init /\ [][Next]_vars /\ WF_vars(Wake)

\* В рабочем порядке gate не читается, пока обработчик не закончился.
GateAfterPlugin == gateInput # None => plugin # None

\* Сбой плагина не теряет сообщение: отправка содержит исходный текст.
FailureRollback == plugin = "failed" /\ sent # None => sent = Original

\* Ни один исход не отправляет потерянный частичный результат плагина.
NoLostText == sent # Lost

\* Когда плагин успешно изменил текст, gate видит именно изменённый результат, а не исходник.
GateSeesTransform == plugin = "ok" /\ gateInput # None => gateInput = Transformed

NoDuplicate == copies <= 1
NoSilentLoss == route = "done" /\ outcome \in {"unknown", "refused"} => wakeLogged
PendingWakeLogged == (route = "wake") ~> wakeLogged
====
