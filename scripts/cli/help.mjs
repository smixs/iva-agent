/** The help screen and the CLI palette — the whole of what `iva help` needs.
 *
 * `iva help` is run often and answers one screen of text: no config, no data, no
 * services. Keeping the palette and the text here (and importing nothing else)
 * lets bin/iva.mjs print it without loading the command graph. main.ts and
 * runtime.ts take both from here, so there is exactly one copy of the text. */

/** Colours off when the caller asked for no colour or has a dumb terminal. */
export function cliPalette(env = process.env) {
  return env.NO_COLOR || env.TERM === "dumb"
    ? { g: "", y: "", r: "", c: "", b: "", d: "", x: "" }
    : {
        g: "\x1b[32m",
        y: "\x1b[33m",
        r: "\x1b[31m",
        c: "\x1b[36m",
        b: "\x1b[1m",
        d: "\x1b[2m",
        x: "\x1b[0m",
      };
}

/** True only for the three bare forms that print help and nothing else. */
export function isHelpInvocation(argv) {
  return (
    argv.length === 1 &&
    (argv[0] === "help" || argv[0] === "--help" || argv[0] === "-h")
  );
}

/** `iva help`: every command in one screen. */
export function printHelp(
  env = process.env,
  log = (line) => console.log(line),
) {
  const C = cliPalette(env);
  log(`
${C.b}Iva CLI${C.x} — manage your personal agent

${C.b}Commands:${C.x}
  ${C.c}iva update${C.x}         update: build the new release beside this one, check it starts, restart
  ${C.c}iva beta${C.x} / ${C.c}stable${C.x}   updates: every accepted change (beta) / releases only
  ${C.c}iva config${C.x}         configure: model, Telegram, Deepgram, TZ, vault
  ${C.c}iva login${C.x} [--browser]  sign in to an OpenAI subscription (ChatGPT) for MODEL_PROVIDER=codex
  ${C.c}iva rollback${C.x}       go back to the previous version (symlink flip + restart)
  ${C.c}iva doctor${C.x}         diagnose and safely auto-repair the install
  ${C.c}iva diagnose${C.x} [--turn <session>/<turn>]  collect one package of evidence for a bug report (no secrets)
  ${C.c}iva plugin${C.x} <cmd>     plugins: add|list|update|enable|disable|remove|sync|marketplace
  ${C.c}iva status${C.x}         status of services and nightly timers
  ${C.c}iva restart${C.x}        restart the agent and Telegram bridge
  ${C.c}iva reset${C.x}          full reset: clear stuck workflows and restart
  ${C.c}iva start${C.x} / ${C.c}stop${C.x}    start / stop
  ${C.c}iva usage${C.x} [win]      token usage (last|today|week|month|by-model|by-source|tail)
  ${C.c}iva trace${C.x} <cmd>      the turn journal: tail|show [<session>/<turn>|last]|open
  ${C.c}iva notify${C.x} <text>    send one Telegram message verbatim
  ${C.c}iva jobs ack${C.x} <name>  close an open schedule failure
  ${C.c}iva jobs status${C.x}  state of each schedule: reservation and last fact
  ${C.c}iva jobs skip memory-night${C.x} <date>  close a night-memory day without processing it
  ${C.c}iva remind${C.x} <text>    let the agent judge one Reminder, then send it to Telegram
  ${C.c}iva proactive${C.x} show|on|off|set <key> <value>  Watch, Brief and Insight settings
  ${C.c}iva colleague${C.x} show|on|off|set|model|remove  Colleague bots: option, roles and models
  ${C.c}iva night${C.x} show|set <key> <value>  Night memory limits and ceilings
  ${C.c}iva signal${C.x} <source> <text> [--key <k>]  pass a plugin's Signal to Iva; the same key is skipped while pending
  ${C.c}iva post${C.x} --md-file <p>  rich Telegram post to the digest chat or an allowlisted --chat
  ${C.c}iva userbot${C.x} [creds|setup|status|diagnose --json|off]  personal-account userbot proxy
  ${C.c}iva logs${C.x} [poll]     agent logs (or the Telegram bridge) -f
  ${C.c}iva uninstall${C.x}       remove units and the command (--purge — delete code+vault)
  ${C.c}iva version${C.x}         version and git commit

  ${C.d}flags: update --force — rebuild with no changes; update --verbose — show technical output${C.x}
`);
}
