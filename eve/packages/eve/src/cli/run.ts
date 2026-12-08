import { Command, CommanderError } from "#compiled/commander/index.js";
import { registerBuildCommand, type BuildHost } from "#cli/commands/build.js";
import { resolveApplicationRoot } from "#internal/application/paths.js";
import { resolveInstalledPackageInfo } from "#internal/application/package.js";
import type { CliApplicationContext } from "#cli/application-command.js";
import { agentCommand } from "#cli/agent-command.js";
import { resolveCliApplicationProject } from "#cli/application-root.js";
import { waitForShutdownSignal } from "#cli/shutdown.js";
import type { ProductionCliOptions } from "#cli/dev/command-options.js";
import { parsePortOption } from "#cli/option-parsers.js";
import { resolveEveProjectContext } from "#internal/project-context.js";
import { createCliTheme, renderCliTaggedLine } from "#cli/ui/output.js";
import type { ProductionServerHandle } from "#internal/nitro/host/types.js";

interface CliLogger {
  error(message: string): void;
  log(message: string): void;
}

interface CliRuntimeDependencies {
  buildHost: BuildHost;
  resolveApplicationProject: typeof resolveCliApplicationProject;
  startProductionHost(
    appRoot: string,
    options?: {
      host?: string;
      port?: number;
    },
  ): Promise<ProductionServerHandle>;
}

type CliRuntimeOverrides = Partial<CliRuntimeDependencies>;

async function loadStartProductionHost(): Promise<CliRuntimeDependencies["startProductionHost"]> {
  return (await import("#internal/nitro/host.js")).startProductionServer;
}

function createCliProgram(
  logger: CliLogger,
  runtime: CliRuntimeOverrides,
  applicationContext: CliApplicationContext,
): Command {
  const packageVersion = resolveInstalledPackageInfo().version;
  const program = new Command();
  const theme = createCliTheme();

  program
    .name("eve")
    .description("Build and run an eve application.")
    .version(packageVersion)
    .showHelpAfterError()
    .exitOverride()
    .configureOutput({
      writeErr: (message) => {
        logger.error(message.trimEnd());
      },
      writeOut: (message) => {
        logger.log(message.trimEnd());
      },
    });

  const extension = program
    .command("extension")
    .description("Create and build reusable eve extension packages.");

  extension
    // Optional: a missing target scaffolds the current directory, matching
    // `eve extension init .`.
    .command("init [target]")
    .description("Create a new eve extension package.")
    .option("-y, --yes", "Accepted for compatibility; has no effect")
    .action(async (target: string | undefined, options: { yes?: boolean }) => {
      if (options.yes) {
        logger.error("warning: --yes has no effect for eve extension init.");
      }

      const { runExtensionInitCommand } = await import("#cli/commands/extension-init.js");
      await runExtensionInitCommand(logger, applicationContext.root, target);
    });

  extension
    .command("build")
    .description("Build the current package as an eve extension.")
    .action(async () => {
      const { loadDevelopmentEnvironmentFiles } = await import("#cli/dev/environment.js");
      await loadDevelopmentEnvironmentFiles(applicationContext.root);

      const { runExtensionBuildCommand } = await import("#cli/commands/extension-build.js");
      await runExtensionBuildCommand(logger, applicationContext.root);
    });

  registerBuildCommand({
    applicationContext,
    buildHost: runtime.buildHost,
    logger,
    program,
  });

  agentCommand(program.command("start"), applicationContext)
    .description("Start a built eve application.")
    .option("--host <host>", "Host interface to bind")
    .option("--port <port>", "Port to listen on (defaults to $PORT, then 3000)", parsePortOption)
    .action(async (options: ProductionCliOptions) => {
      const { loadDevelopmentEnvironmentFiles } = await import("#cli/dev/environment.js");

      await loadDevelopmentEnvironmentFiles(applicationContext.root);

      const startProductionHost = runtime.startProductionHost ?? (await loadStartProductionHost());
      const server = await startProductionHost(applicationContext.root, {
        host: options.host,
        port: options.port,
      });

      logger.log(
        renderCliTaggedLine(theme, {
          message: `server listening at ${server.url}`,
          tag: "start",
          tone: "success",
        }),
      );

      await waitForShutdownSignal({ close: () => server.close(), wait: () => server.wait() });
    });

  return program;
}

/** Runs the eve CLI entrypoint. */
export async function runCli(
  argv: string[] = process.argv.slice(2),
  logger: CliLogger = console,
  runtime: CliRuntimeOverrides = {},
): Promise<void> {
  const applicationContext: CliApplicationContext = {
    root: resolveApplicationRoot(),
    async resolve() {
      const project = await (runtime.resolveApplicationProject ?? resolveCliApplicationProject)(
        applicationContext.root,
      );
      applicationContext.project = project;
      applicationContext.root = project.appRoot;
    },
    async resolveAgent() {
      return resolveEveProjectContext(applicationContext.root);
    },
  };
  const program = createCliProgram(logger, runtime, applicationContext);
  const input = argv.length === 0 ? ["help"] : argv;

  try {
    await program.parseAsync(input, {
      from: "user",
    });
  } catch (error) {
    if (error instanceof CommanderError) {
      if (error.exitCode === 0) {
        return;
      }

      throw new Error(error.message);
    }

    throw error;
  }
}
