// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
import { GenericCliDriver } from "./generic.js";
import { BUILTIN_PRESETS } from "./registry.js";

export class CodexDriver extends GenericCliDriver {
  constructor(binary = "codex", timeoutSeconds = 600) {
    const preset = BUILTIN_PRESETS.codex;
    if (!preset) throw new Error("Missing built-in codex preset");
    super({ ...preset, binary, timeoutSeconds });
  }
}
