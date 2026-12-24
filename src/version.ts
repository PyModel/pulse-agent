// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
declare const __PULSE_VERSION__: string;

export const VERSION: string = typeof __PULSE_VERSION__ === "string" ? __PULSE_VERSION__ : "dev";
