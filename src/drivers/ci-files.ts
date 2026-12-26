// SPDX-License-Identifier: MIT
/** Configuration of CI services that Pulse does not run, but that an agent must not change either. */
export const OTHER_CI_FILES = [
  ".circleci",
  ".buildkite",
  ".travis.yml",
  ".drone.yml",
  ".cirrus.yml",
  ".woodpecker.yml",
  ".woodpecker",
  ".appveyor.yml",
  "appveyor.yml",
  "azure-pipelines.yml",
  "Jenkinsfile",
];
