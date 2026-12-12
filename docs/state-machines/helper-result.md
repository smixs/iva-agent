# Фоновая работа помощника, итог Сергею

![Путь помощника от поручения до итога Сергею: eve и iva-core сейчас](helper-result/chart/chart.svg)

Жизнь строки помощника и отметка исхода — [HelperRun.tla](../../specs/HelperRun.tla) и [HelperOutcome.tla](../../specs/HelperOutcome.tla). На текущем `origin/beta` починены отметка доставленного итога ([D1](FINDINGS.md#d1-итог-помощника-не-помечается-доставленным--8), T2382) и итог помощника на пределе шагов ([D5](FINDINGS.md#d5-ход-на-пределе-шагов-кончается-без-итога--7), T2385). Единственное оставшееся красное в дорожке iva-core — открытая находка [I-05](ISSUES.md#i-05-бросок-до-try-оставляет-ход-без-конца--4) ([session-turn F11](findings/session-turn.md#f11-бросок-до-try-оставляет-ход-без-конца-новая)): бросок до начала хода держит помощника до срока.
Модель — [HelperResult.tla](helper-result/HelperResult.tla), подписи — [view.ts](helper-result/view.ts), пути до поломок — [report.md](helper-result/chart/report.md).
