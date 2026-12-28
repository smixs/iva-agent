# Single-choice Telegram buttons

Use this opt-in for mutually exclusive answers in a private chat with the primary
Iva bot. Put one top-level `<tg-button-row>` in a rich text message and use only
`callback_data` buttons in that row. Give each button a plain-text label and a
unique, nonblank reply prefixed by `iva_choice:`. The prefix counts toward
Telegram's 64-byte limit (UTF-8). This does not apply to classic inline keyboards
or native Eve questions.

```html
<tg-button-row
  ><tg-button type="callback_data" data="iva_choice:Enable weekly summary"
    >Enable</tg-button
  ><tg-button type="callback_data" data="iva_choice:Keep weekly summary off"
    >Keep off</tg-button
  ></tg-button-row
>
```

Only the first valid tap becomes a reply, with the prefix removed. The Bridge
replaces the choice row with text and marks the chosen label with ✅. If Telegram
rejects the edit, the old buttons may still look active, but further taps on
those choices do not send another reply. If the resulting turn fails, type the
answer to retry.

If the button row is missing from the callback or cannot be validated, the bot
says the choice is unavailable and does not send a reply on your behalf. Other
questions and ordinary callbacks keep their existing behavior.

The Bridge keeps the winning update and callback IDs in the local data directory
so that it can suppress subsequent taps after a restart without losing an
unadmitted winner. No migration or configuration is needed. Older releases do
not handle `iva_choice:`; use ordinary callbacks when targeting those releases.
