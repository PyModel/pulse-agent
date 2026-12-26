// SPDX-License-Identifier: MIT
// Copyright (c) 2024 Elkaix — Org PyModel LLC
// Starts the newest installed copy of Pulse. This file also starts every later version, so keep
// what it reads (see `activeEntry`) compatible.
import { activeEntry } from "./install.js";

const entry = activeEntry();
if (entry) await import(entry);
else await import("./program.js");
