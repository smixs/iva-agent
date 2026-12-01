// Корневой экран /menu: семь разделов — Модель, Общение, Память, Подключения, Плагины,
// Расписание, Система — плюс закрытие (ADR-0033). Все прежние 16 пунктов, переключатель
// «Коллеги» и переключение старого/нового меню разложены внутри разделов
// (scripts/lib/menu/groups.ts), а управление плагинами и их экраны живут в plugins.ts.
//
// Правило репо: ни одной module-level const с переведённой строкой — все подписи собираются
// в render() через ctx.tr, иначе язык замёрзнет до рестарта.
import { button, type RichButtonStyle } from "../telegram-buttons.ts";

interface RootContext {
  tr: (english: string, russian: string) => string;
}

type RootState = Record<string, unknown>;

export default {
  parent: null,
  render(_state: RootState, ctx: RootContext) {
    const T = ctx.tr;
    const item = (label: string, data: string, style?: RichButtonStyle) =>
      button(label, data, style);
    const text = [
      `# ${T("⚙️ Settings", "⚙️ Настройки")}`,
      item(T("🧠 Model", "🧠 Модель"), "iva_menu:gm:o"),
      item(T("💬 Chat", "💬 Общение"), "iva_menu:gc:o"),
      item(T("💾 Memory", "💾 Память"), "iva_menu:gmem:o"),
      item(T("🔗 Connections", "🔗 Подключения"), "iva_menu:gcon:o"),
      item(T("🧩 Plugins", "🧩 Плагины"), "iva_menu:plg:o"),
      item(T("⏰ Schedule", "⏰ Расписание"), "iva_menu:gsch:o"),
      item(T("🛠 System", "🛠 Система"), "iva_menu:gsys:o"),
      item(T("✖ Close", "✖ Закрыть"), "iva_menu:r:x", "danger"),
    ];
    return { text: text.join("\n\n") };
  },
  on(...args: unknown[]) {
    void args;
  },
};
