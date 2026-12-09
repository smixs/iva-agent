# Фоновая работа помощника, итог Сергею

![Путь помощника от поручения до итога Сергею: eve и iva-core сейчас](helper-result/chart/chart.svg)

Жизнь строки помощника и отметка исхода — [HelperRun.tla](../../specs/HelperRun.tla) и [HelperOutcome.tla](../../specs/HelperOutcome.tla). Красное в дорожке iva-core:
рассказанный итог не отмечается, и Ива пересказывает его каждый ход ([delivery F1](findings/delivery-auth-hooks.md#f1-итог-помощника-не-помечается-доставленным--8)),
на пределе шагов итог пустой ([limit-compaction 4](findings/limit-compaction.md#4-ход-на-пределе-шагов-кончается-без-итога--610)), бросок до начала хода держит помощника до срока ([session-turn F11](findings/session-turn.md#f11-бросок-до-try-оставляет-ход-без-конца-новая)).
Модель — [HelperResult.tla](helper-result/HelperResult.tla), подписи — [view.ts](helper-result/view.ts), пути до поломок — [report.md](helper-result/chart/report.md).
