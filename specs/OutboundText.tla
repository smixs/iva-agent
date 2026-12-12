---- MODULE OutboundText ----
\* Доверенная обработка исходящего текста (ADR-0037): обработчик плагина идёт ДО
\* outbound-Gate, а сбой или зависание откатывает отправку к исходному тексту.
\* Модель намеренно маленькая: не содержимое, а порядок событий
\* plugin -> gate -> transport. Два мутанта из просьбы: rollback теряет текст и gate
\* встаёт до плагина.
EXTENDS Naturals

CONSTANT Mode
ASSUME Mode \in {"fixed", "rollback-loses", "gate-before-plugin"}

None == "none"
Original == "original"
Transformed == "transformed"
Lost == "lost"

VARIABLES plugin, pluginOutput, gateInput, sent
vars == <<plugin, pluginOutput, gateInput, sent>>

TypeOK == /\ plugin \in {None, "ok", "failed"}
          /\ pluginOutput \in {None, Original, Transformed, Lost}
          /\ gateInput \in {None, Original, Transformed, Lost}
          /\ sent \in {None, Original, Transformed, Lost}

Init == /\ plugin = None
        /\ pluginOutput = None
        /\ gateInput = None
        /\ sent = None

\* Успешный доверенный обработчик вернул строку. Это может быть тот же текст
\* побайтно; для порядка событий важен случай, где он изменился.
PluginOk == /\ plugin = None
            /\ plugin' = "ok"
            /\ pluginOutput' = Transformed
            /\ UNCHANGED <<gateInput, sent>>

\* Исключение, не-строка или timeout. В исправленном ядре результат всегда исходный
\* текст; мутант откатывается к потерянному/частичному результату.
PluginFailed == /\ plugin = None
                /\ plugin' = "failed"
                /\ pluginOutput' = IF Mode = "rollback-loses" THEN Lost ELSE Original
                /\ UNCHANGED <<gateInput, sent>>

\* Гейт читает результат преобразования. Мутант разрешает гейту сработать до ответа
\* плагина — ровно тот порядок, при котором секрет, добавленный плагином, ушёл бы мимо
\* проверки.
Gate == /\ gateInput = None
        /\ IF Mode = "gate-before-plugin"
             THEN gateInput' = Original
             ELSE /\ plugin # None
                  /\ gateInput' = pluginOutput
        /\ UNCHANGED <<plugin, pluginOutput, sent>>

Send == /\ gateInput # None
        /\ sent = None
        /\ sent' = gateInput
        /\ UNCHANGED <<plugin, pluginOutput, gateInput>>

Done == sent # None /\ UNCHANGED vars

Next == PluginOk \/ PluginFailed \/ Gate \/ Send \/ Done
Spec == Init /\ [][Next]_vars

\* В рабочем порядке gate не читается, пока обработчик не закончился.
GateAfterPlugin == gateInput # None => plugin # None

\* Сбой плагина не теряет сообщение: отправка содержит исходный текст.
FailureRollback == plugin = "failed" /\ sent # None => sent = Original

\* Ни один исход не отправляет потерянный частичный результат плагина.
NoLostText == sent # Lost

\* Когда плагин успешно изменил текст, gate видит именно изменённый результат, а не исходник.
GateSeesTransform == plugin = "ok" /\ gateInput # None => gateInput = Transformed
====
