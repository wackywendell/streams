import { existsSync } from "node:fs";

// Installed plugin: ./shared/streams-cli.mjs. Repo checkout: ../../../shared/streams-cli.mjs.
const installedUrl = new URL("./shared/streams-cli.mjs", import.meta.url);
const repoUrl = new URL("../../../shared/streams-cli.mjs", import.meta.url);
const shared = await import(existsSync(installedUrl) ? installedUrl.href : repoUrl.href);

export const { StreamsCliError, createProcessRunner, sessionKeyOf, streamKeyOf, referenceText } =
  shared;

export class AgyStreamsCli extends shared.StreamsCli {
  constructor(cwd, runner = undefined, env = process.env, harness = "agy") {
    super(cwd, runner, env, { harness });
  }
}
