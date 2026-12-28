import * as deferred from "../lib/deferred-command.ts";
import { sendInstallCount } from "../lib/install-count.ts";
import { serviceManager } from "../lib/service-manager.ts";
import { createAccountCommands } from "./account.ts";
import { createConfigCommand } from "./config.ts";
import { createDiagnoseCommand } from "./diagnose.ts";
import { createJobsCommand } from "./jobs.ts";
import { createDoctorCommand } from "./doctor.ts";
import { createNotifyCommand } from "./notify.ts";
import { createPluginCommands } from "./plugin.ts";
import { createPostCommand } from "./post.ts";
import { createProactiveCommand } from "./proactive.ts";
import { createColleagueCommand } from "./colleagues.ts";
import { createNightCommand } from "./night.ts";
import { createRemindCommand } from "./remind.ts";
import { createSignalCommand } from "./signal.ts";
import { createCliRuntime } from "./runtime.ts";
import { printHelp } from "./help.mjs";
import { createServiceCommands } from "./services.ts";
import { createCliSystemd } from "./systemd.ts";
import { createTraceCommands } from "./trace.ts";
import { createTreeRenderer } from "./tree.ts";
import { createUserbotCommands, reinstallUserbot } from "./userbot.ts";
import { createVersionUpdateCommand } from "./version-update-command.ts";
import { setBeta } from "../lib/update-channel.ts";

export type CliCommand = (args: readonly string[]) => unknown;

type DispatchDependencies = {
  readonly bad: (message: string) => void;
  readonly help: () => void;
  readonly exit?: (code: number) => never;
};

/** Dispatch one CLI invocation while preserving the legacy sync-throw boundary. */
export function dispatchCli(
  argv: readonly string[],
  commands: Readonly<Record<string, CliCommand>>,
  {
    bad,
    help,
    exit = (code): never => process.exit(code),
  }: DispatchDependencies,
): Promise<unknown> {
  const [commandName, ...rest] = argv;
  // Только собственные ключи: `commands["constructor"]` находил Object из прототипа,
  // и `iva constructor` молча завершался кодом 0, будто команда сработала.
  const command =
    commandName && Object.hasOwn(commands, commandName)
      ? commands[commandName]
      : undefined;
  if (!command) {
    if (commandName) bad(`Unknown command: ${commandName}`);
    help();
    return exit(commandName ? 1 : 0);
  }
  if (rest.includes("--help") || rest.includes("-h")) {
    help();
    return exit(0);
  }
  return Promise.resolve(command(rest)).catch((error: unknown) => {
    const message =
      (error as { readonly message?: string } | null | undefined)?.message ||
      String(error);
    bad(message);
    exit(1);
  });
}

/** iva beta / iva stable: включают и выключают бета-обновления; обновляет iva update. */
function betaCommands(
  root: string,
  runtime: ReturnType<typeof createCliRuntime>,
) {
  const switchTo = (on: boolean): void => {
    const refusal = {
      ok: "",
      "no-repo": "no git repository here: the setting was not recorded",
      unchanged:
        "the update setting was not written: git config is held by another process (or not writable); nothing changed, try again",
      partial: `the update setting may be partly written: git config is held by another process (or not writable); run iva ${on ? "beta" : "stable"} again`,
    }[setBeta(root, on)];
    if (refusal) throw new Error(refusal);
    const language =
      runtime.readEnv().AGENT_LANGUAGE || process.env.AGENT_LANGUAGE;
    const ru = language === "ru";
    const name = ru ? (on ? "бета" : "стабильные") : on ? "beta" : "stable";
    console.log(
      ru
        ? `Обновления: ${name}. Обновиться: iva update`
        : `Updates: ${name}. To update: iva update`,
    );
  };
  // Промис, а не синхронный throw: отказ уходит в .catch диспетчера одной строкой
  // «✗ …», а не стеком Node.
  const command = (on: boolean) => (): Promise<void> =>
    Promise.resolve().then(() => switchTo(on));
  return { beta: command(true), stable: command(false) };
}

/** Compose the CLI command groups without executing a command. */
export function createCliMain(root: string) {
  const runtime = createCliRuntime(root);
  const { SERVICES, TIMERS, bad, ok } = runtime;
  const systemdLifecycle = createCliSystemd(runtime);
  const tree = createTreeRenderer(root);
  const userbot = createUserbotCommands(runtime, systemdLifecycle);
  const account = createAccountCommands(runtime, systemdLifecycle);
  const services = createServiceCommands(runtime, systemdLifecycle, {
    recoverUserbot: () =>
      reinstallUserbot(runtime, systemdLifecycle, runtime.warn, {
        keepHealthy: true,
      }),
  });
  const cmdConfig = createConfigCommand(runtime, systemdLifecycle);
  const cmdDoctor = createDoctorCommand(runtime, systemdLifecycle, {
    readOnly: process.env.IVA_AGENT_TURN === "1",
  });
  const cmdDiagnose = createDiagnoseCommand(runtime, systemdLifecycle);
  const trace = createTraceCommands(runtime);
  const cmdNotify = createNotifyCommand(runtime);
  const cmdJobs = createJobsCommand(runtime);
  const cmdRemind = createRemindCommand(runtime);
  const cmdPost = createPostCommand(runtime);
  const cmdSignal = createSignalCommand(runtime);
  const versionUpdate = createVersionUpdateCommand(runtime, systemdLifecycle);
  // The code of a plugin is built into a version, on exactly the updater's rails
  // (ADR-0009), so `iva plugin` is handed the updater's own rebuild instead of a
  // second path to the same probe, flip and restart.
  const plugin = createPluginCommands(runtime, {
    buildVersion: versionUpdate.rebuild,
    countInstall: (name) => sendInstallCount(name),
  });

  const cmdHelp = (): void => printHelp();

  const commands: Readonly<Record<string, CliCommand>> = {
    update: versionUpdate.run,
    ...betaCommands(root, runtime),
    rollback: versionUpdate.rollback,
    userbot: userbot.cmdUserbot,
    config: cmdConfig,
    login: account.cmdLogin,
    doctor: cmdDoctor,
    diagnose: cmdDiagnose,
    plugin: plugin.cmdPlugin,
    trace: trace.cmdTrace,
    status: services.cmdStatus,
    restart: services.cmdRestart,
    reset: services.cmdReset,
    usage: account.cmdUsage,
    notify: cmdNotify,
    remind: cmdRemind,
    jobs: cmdJobs,
    post: cmdPost,
    proactive: createProactiveCommand(runtime),
    colleague: createColleagueCommand(runtime),
    night: createNightCommand(runtime),
    signal: cmdSignal,
    start: services.cmdStart,
    stop: services.cmdStop,
    logs: services.cmdLogs,
    uninstall: account.cmdUninstall,
    version: account.cmdVersion,
    tree: tree.showTree,
    help: cmdHelp,
    "--help": cmdHelp,
    "-h": cmdHelp,
    "_install-units": () =>
      ok(
        `${serviceManager() === "launchd" ? "задания Ивы" : "systemd units"} written: ${systemdLifecycle.writeUnits().length}`,
      ),
    "_activate-units": () => {
      systemdLifecycle.activateUnits();
      ok(
        `${serviceManager() === "launchd" ? "задания Ивы" : "systemd units"} enabled and active: ${SERVICES.length + TIMERS.length}`,
      );
    },
    "_await-healthy": services.cmdAwaitHealthy,
  };

  return {
    commands,
    cmdHelp,
    dispatch: (argv: readonly string[]) =>
      deferred.fromTurn(runtime.dataDirAbs(), argv) ??
      dispatchCli(argv, commands, { bad, help: cmdHelp }),
  };
}

export function main(
  root: string,
  argv: readonly string[] = process.argv.slice(2),
): Promise<unknown> {
  if (argv[0] === "_deferred") {
    const dir = createCliRuntime(root).dataDirAbs();
    return deferred.executeDeferred(dir, root, argv[1]);
  }
  return createCliMain(root).dispatch(argv);
}
