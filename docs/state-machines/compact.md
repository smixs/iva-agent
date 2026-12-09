# Сергей шлёт /compact, разговор свёрнут

![Путь /compact: eve и iva-core сейчас](compact/chart/chart.svg)

В eve свёртка шла перед следующим ответом, ждала фоновую и отдавала пересказчику всю старую историю. iva-core сворачивает сразу, но
длинная история теряет новейшую часть старой ([limit-compaction 1](findings/limit-compaction.md#1-новейшая-часть-старой-истории-не-попадает-в-пересказ--810)), длинный прошлый пересказ — середину ([3](findings/limit-compaction.md#3-прошлый-пересказ-режется-до-3-800-знаков--710)),
а при фоновой свёртке их идёт две ([5](findings/limit-compaction.md#5-compact-идёт-одновременно-с-фоновой-свёрткой--310)).
Модель — [CompactNow.tla](compact/CompactNow.tla), подписи — [view.ts](compact/view.ts), пути до поломок — [report.md](compact/chart/report.md).
