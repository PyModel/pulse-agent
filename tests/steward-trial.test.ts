// SPDX-License-Identifier: MIT
// Temporary file for trying `pulse steward`. It is never merged.
import { expect, it } from "vitest";

const message: string = "hello";

it("greets", () => {
  expect(message).toBe("hello");
});

it("counts", () => {
  expect(message.length).toBe(5);
});
