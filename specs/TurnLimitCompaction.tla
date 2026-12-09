---- MODULE TurnLimitCompaction ----
EXTENDS Naturals
\* Модель границ хода из разбора T2277: лимит встречает ход, выбор «continue»
\* живёт в durable session state, отмена rollback'ит только события хода, а
\* сжатие запускается по model-reported usage даже когда видимая история eve уже
\* мала (hidden ACP history). Это модель контракта, не исполнения LLM.
\*
\* Режим iva-core (CoreNoSessionLimit = TRUE; T2340, код 75548b70). Лимита входных
\* токенов сессии в iva-core нет: поле maxInputTokensPerSession есть только в типе
\* (packages/iva-core/src/types.ts:589) и нигде не читается, Ива сама снимает потолок
\* (agent/agent.ts:131). Поэтому HitLimit, AutoContinue и Continue в этом режиме
\* недоступны. Шаги модели в iva-core:
\*   FinishStep         packages/iva-core/src/tool-loop.ts:445-452 (usage шага ->
\*                      compaction.lastKnownInputTokens, onSaveState)
\*   ConsiderCompaction packages/iva-core/src/tool-loop.ts:270-293, compaction.ts:106-123,
\*                      :164-171 (shouldCompact по lastKnownInputTokens)
\*   StartNextStep      packages/iva-core/src/tool-loop.ts:273-282, ложная ветка; :318
\*   ApplyCompaction    packages/iva-core/src/tool-loop.ts:294-300
\*   NewMessage         packages/iva-core/src/server.ts:470 (beginTurn). Cancel требует
\*                      гранта продолжения, которого в iva-core нет: в этом режиме недостижим.
\* Свёртку, ротацию ACP и предел шагов в iva-core проверяет AcpCompactionRotation.tla.
CONSTANTS OwnerAuto, LoseGrantOnCancel, HideUsageWithEphemeral, CoreNoSessionLimit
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

HitLimit == /\ ~CoreNoSessionLimit
            /\ phase = "running" /\ ~granted /\ ~OwnerAuto
            /\ phase' = "parked"
            /\ UNCHANGED <<granted, cancelled, usageKnown, hiddenBulk, compactionAsked>>

AutoContinue == /\ ~CoreNoSessionLimit
                /\ phase = "running" /\ OwnerAuto /\ ~granted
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
\* Ива сняла потолок сессии (agent/agent.ts:131): ход никогда не паркуется на лимите сессии.
NeverParkedOnSessionLimit == phase # "parked"
HiddenBulkIsCompacted == ((phase = "running") /\ usageKnown /\ hiddenBulk /\ ~HideUsageWithEphemeral) => compactionAsked
====
