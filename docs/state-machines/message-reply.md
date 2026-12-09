# Сергей пишет Иве, ответ приходит в чат

![Путь сообщения Сергея до ответа в чате: eve и iva-core сейчас](message-reply/chart/chart.svg)

Дорожка eve: ход занимает чат, ответ уходит в Telegram, потом чат свободен. Красное в дорожке iva-core — где ядро ломает путь:
ждущее сообщение пропадает при перезапуске ([inbox F1](findings/inbox.md#f1-перезапуск-теряет-сообщение-принятое-за-идущим-ходом--510)), чат «свободен» раньше времени ([delivery F2, F4](findings/delivery-auth-hooks.md#f2-конец-прошлого-хода-снимает-заявку-следующего--6)),
ход на пределе шагов кончается без ответа ([limit-compaction 4](findings/limit-compaction.md#4-ход-на-пределе-шагов-кончается-без-итога--610)).
Модель — [MessageReply.tla](message-reply/MessageReply.tla), подписи — [view.ts](message-reply/view.ts), пути до поломок — [report.md](message-reply/chart/report.md).
