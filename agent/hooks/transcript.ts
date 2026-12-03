import {
  TURN_KINDS,
  colleagueBotIdOfTurn,
  isHelperTurn,
} from "../lib/eve-auth.ts";
import { defineHook } from "eve/hooks";
// Двусторонний транскрипт: финальный ответ Iva дозаписывается в ТОТ ЖЕ дневной файл
// vault, что и реплики юзера (agent/lib/telegram-inbound.ts).
import { appendDaily } from "../lib/vault-daily.js";
import { isQuietReply } from "../lib/helper-snapshot.ts";
import { withoutWidgetCode } from "../lib/telegram-widget.ts";

export default defineHook({
  events: {
    // message.completed несёт видимый текст одного завершённого шага ассистента.
    // finishReason "tool-calls" — промежуточный текст перед вызовом тулзы; пропускаем,
    // пишем только финальные реплики Iva.
    "message.completed": (event, ctx) => {
      // ctx.session.parent — типизированная связь eve с родительским ходом при любом адаптере.
      // Коллеги ведут свою переписку отдельно и не пишут в дневник Ивы vault/daily/.
      if (
        ctx.session.parent ||
        isHelperTurn(ctx) ||
        colleagueBotIdOfTurn(ctx) !== null
      )
        return;
      const initiator = ctx.session.auth?.initiator;
      // Видимые фоновые ответы названы bearer-атрибутом; остальные CLI/http — служебные.
      if (
        (ctx.channel.kind === "cli" || ctx.channel.kind === "http") &&
        !(
          initiator?.authenticator === "iva-bearer" &&
          typeof initiator.attributes.iva_turn === "string" &&
          TURN_KINDS.has(initiator.attributes.iva_turn)
        )
      )
        return;
      if (event.data.finishReason === "tool-calls") return;
      const text = (event.data.message ?? "").trim();
      // QUIET — ответ планового хода Watch или Brief «писать не о чем»: в чат он не уходит
      // и в дневной файл не пишется (ADR-0020). Узнаём его тем же правилом, что доставка:
      // в любом регистре, в кавычках, звёздочках, с точкой.
      if (!text || isQuietReply(text)) return;
      // Код виджета памяти не нужен: в дневной файл идёт его подпись.
      appendDaily("[iva]", withoutWidgetCode(text));
    },
  },
});
