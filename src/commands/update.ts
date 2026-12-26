// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import type { Command } from "commander";
import { InvalidArgumentError } from "commander";
import { findInstall } from "../install.js";
import { AUTO_UPDATE_AGE_MS, autoUpdateEnabled, setAutoUpdate, update } from "../update.js";
import { VERSION } from "../version.js";

interface UpdateOptions {
  auto?: "on" | "off";
  background?: boolean;
}

function parseSwitch(value: string): string {
  if (value !== "on" && value !== "off") throw new InvalidArgumentError("Expected on or off.");
  return value;
}

async function runUpdateCommand(opts: UpdateOptions): Promise<void> {
  const install = findInstall();
  if (!install) {
    throw new Error(
      "Only a global npm install can update itself. Update this copy the way you installed it",
    );
  }
  if (opts.auto) {
    setAutoUpdate(install, opts.auto === "on");
    const forced = opts.auto === "on" && !autoUpdateEnabled(install);
    process.stdout.write(
      `Automatic updates are ${forced ? "still off because PULSE_AUTO_UPDATE is set" : opts.auto}.\n`,
    );
    return;
  }
  const version = await update(install, opts.background ? AUTO_UPDATE_AGE_MS : 0);
  process.stdout.write(
    version
      ? `Updated Pulse from ${VERSION} to ${version}. New commands use it from now on.\n`
      : `Pulse ${VERSION} is up to date.\n`,
  );
}

export function registerUpdate(program: Command): void {
  const command = program
    .command("update")
    .description("Install the newest release now, or turn automatic updates on or off")
    .option("--auto <on|off>", "Turn automatic updates on or off", parseSwitch);
  command.addOption(command.createOption("--background", "Run an automatic update").hideHelp());
  command.action(runUpdateCommand);
}
