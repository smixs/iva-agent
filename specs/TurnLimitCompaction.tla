---- MODULE TurnLimitCompaction ----
EXTENDS Naturals
\* Модель границ хода из разбора T2277: лимит встречает ход, выбор «continue»
\* живёт в durable session state, отмена rollback'ит только события хода, а
\* сжатие запускается по model-reported usage даже когда видимая история eve уже
\* мала (hidden ACP history). Это модель контракта, не исполнения LLM.
CONSTANTS OwnerAuto, LoseGrantOnCancel, HideUsageWithEphemeral
VARIABLES phase, granted, cancelled, usageKnown, hiddenBulk, compactionAsked
vars == <<phase, granted, cancelled, usageKnown, hiddenBulk, compactionAsked>>

Init == /\ phase = "running"
        /\ granted = FALSE
        /\ cancelled = FALSE
        /\ usageKnown = FALSE
        /\ hiddenBulk = TRUE
        /\ compactionAsked = FALSE

\* Шаг завершился: harness обязан сохранить usage даже при ephemeral context.
FinishStep == /\ phase = "running"
              /\ phase' = "boundary"
              /\ usageKnown' = IF HideUsageWithEphemeral THEN FALSE ELSE TRUE
              /\ UNCHANGED <<granted, cancelled, hiddenBulk, compactionAsked>>

\* На границе следующего шага решение читает сохранённый usage. Маленькая
\* durable-история eve не прячет большой ACP-resident вход.
ConsiderCompaction == /\ phase = "boundary"
                      /\ hiddenBulk
                      /\ usageKnown
                      /\ ~compactionAsked
                      /\ phase' = "running"
                      /\ compactionAsked' = TRUE
                      /\ UNCHANGED <<granted, cancelled, usageKnown, hiddenBulk>>

StartNextStep == /\ phase = "boundary"
                 /\ (~hiddenBulk \/ ~usageKnown \/ compactionAsked \/ HideUsageWithEphemeral)
                 /\ phase' = "running"
                 /\ UNCHANGED <<granted, cancelled, usageKnown, hiddenBulk, compactionAsked>>

HitLimit == /\ phase = "running" /\ ~granted /\ ~OwnerAuto
            /\ phase' = "parked"
            /\ UNCHANGED <<granted, cancelled, usageKnown, hiddenBulk, compactionAsked>>

AutoContinue == /\ phase = "running" /\ OwnerAuto /\ ~granted
                /\ granted' = TRUE
                /\ compactionAsked' = TRUE
                /\ UNCHANGED <<phase, cancelled, usageKnown, hiddenBulk>>

Continue == /\ phase = "parked"
            /\ phase' = "running" /\ granted' = TRUE
            /\ UNCHANGED <<cancelled, usageKnown, hiddenBulk, compactionAsked>>

\* Отмена откатывает события хода, но не durable continuation grant.
Cancel == /\ phase = "running" /\ granted
          /\ phase' = "idle" /\ cancelled' = TRUE
          /\ granted' = IF LoseGrantOnCancel THEN FALSE ELSE granted
          /\ UNCHANGED <<usageKnown, hiddenBulk, compactionAsked>>

NewMessage == /\ phase = "idle" /\ phase' = "running" /\ cancelled' = FALSE
              /\ UNCHANGED <<granted, usageKnown, hiddenBulk, compactionAsked>>

ApplyCompaction == /\ compactionAsked /\ hiddenBulk
                   /\ hiddenBulk' = FALSE
                   /\ UNCHANGED <<phase, granted, cancelled, usageKnown, compactionAsked>>

Next == FinishStep \/ ConsiderCompaction \/ StartNextStep \/ HitLimit \/ AutoContinue
        \/ Continue \/ Cancel \/ NewMessage \/ ApplyCompaction
Spec == Init /\ [][Next]_vars

GrantSurvivesCancel == cancelled => granted
NoRepeatedSameLimit == granted => phase # "parked"
HiddenUsageIsRecorded == ((phase = "boundary") /\ hiddenBulk) => usageKnown
HiddenBulkIsCompacted == ((phase = "running") /\ usageKnown /\ hiddenBulk /\ ~HideUsageWithEphemeral) => compactionAsked
====
