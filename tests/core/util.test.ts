// SPDX-License-Identifier: MIT
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { redact, stripTerminalControl, which } from "../../src/util.js";

describe("redact (R93)", () => {
  const savedEnv = new Map<string, string | undefined>();

  function setTempEnv(key: string, value: string) {
    if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
    process.env[key] = value;
  }

  afterEach(() => {
    for (const [key, value] of savedEnv) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    savedEnv.clear();
  });

  it("scrubs URL userinfo across any URL scheme", () => {
    const urls = [
      "postgres://appuser:pgSecret99@db.internal:5432/prod",
      "postgresql://admin:superPass@pg.local/db",
      "mysql://root:mySqlPass1@127.0.0.1:3306/app",
      "redis://default:redisSecret42@cache.internal:6379",
      "mongodb+srv://mongoUser:mongoPass88@cluster0.example.net/db",
      "amqp://guest:rabbitPw77@mq.internal:5672/",
      "ssh://deploy:sshSecret55@git.internal/org/repo.git",
      "https://alice:hunter2@github.com/org/repo.git",
      "http://bob:plainPw33@internal.local/api",
    ];
    const output = redact(urls.join("\n"));
    for (const leaked of [
      "pgSecret99",
      "superPass",
      "mySqlPass1",
      "redisSecret42",
      "mongoPass88",
      "rabbitPw77",
      "sshSecret55",
      "hunter2",
      "plainPw33",
    ]) {
      expect(output).not.toContain(leaked);
    }
    expect(output).toContain("postgres://[redacted]@db.internal:5432/prod");
    expect(output).toContain("mongodb+srv://[redacted]@cluster0.example.net/db");
    expect(output).toContain("ssh://[redacted]@git.internal/org/repo.git");
  });

  it("scrubs known provider tokens and PEM private key blocks", () => {
    const pem = [
      "-----BEGIN RSA PRIVATE KEY-----",
      "MIIEowIBAAKCAQEA0123456789abcdef",
      "secretKeyBodyLineTwo9876543210",
      "-----END RSA PRIVATE KEY-----",
    ].join("\n");
    const sample = [
      "aws=AKIAIOSFODNN7EXAMPLE",
      "sts=ASIAIOSFODNN7EXAMPLE",
      "gitlab=glpat-abcdefghijklmnop123456",
      "stripe1=sk_live_51AbCdEfGhIjKlMnOpQr",
      "stripe2=rk_test_51AbCdEfGhIjKlMnOpQr",
      "stripe3=pk_live_51AbCdEfGhIjKlMnOpQr",
      "npm=npm_AbCdEfGhIjKlMnOpQrStUvWx",
      "gh1=ghp_0123456789abcdef0123456789",
      "gh2=github_pat_0123456789abcdef0123456789",
      "anthropic=sk-ant-api03-abcdefghijklmnopqrst",
      "openai=sk-proj-abcdefghijklmnopqrstuv",
      "slack=xoxb-1234567890-abcdef123456",
      pem,
    ].join("\n");

    const redacted = redact(sample);
    for (const secret of [
      "AKIAIOSFODNN7EXAMPLE",
      "ASIAIOSFODNN7EXAMPLE",
      "glpat-abcdefghijklmnop123456",
      "sk_live_51AbCdEfGhIjKlMnOpQr",
      "rk_test_51AbCdEfGhIjKlMnOpQr",
      "pk_live_51AbCdEfGhIjKlMnOpQr",
      "npm_AbCdEfGhIjKlMnOpQrStUvWx",
      "ghp_0123456789abcdef0123456789",
      "github_pat_0123456789abcdef0123456789",
      "sk-ant-api03-abcdefghijklmnopqrst",
      "sk-proj-abcdefghijklmnopqrstuv",
      "xoxb-1234567890-abcdef123456",
      "secretKeyBodyLineTwo9876543210",
    ]) {
      expect(redacted).not.toContain(secret);
    }
  });

  it("scrubs credential assignments in text and sensitive process.env values", () => {
    setTempEnv("AWS_SECRET_ACCESS_KEY", "aws-env-secret-value-9999");
    setTempEnv("STRIPE_SECRET_KEY", "stripe-env-secret-value-8888");
    setTempEnv("DATABASE_URL", "postgres://host.internal/secretdb_7777");
    setTempEnv("REDIS_URL", "redis://cache.internal/secretredis_6666");
    setTempEnv("POSTGRES_URL", "postgresql://pg.internal/secretpg_5555");
    setTempEnv("ANTHROPIC_AUTH_TOKEN", "anthropic-env-token-4444");
    setTempEnv("DOCKER_AUTH_CONFIG", '{"auths":{"reg":{"auth":"dG9rZW4="}}}');
    setTempEnv("CUSTOM_CREDENTIAL", "custom-cred-value-3333");
    setTempEnv("SERVICE_AUTH", "service-auth-value-2222");
    setTempEnv("SIGNING_KEY", "signing-key-value-1111");

    const text = [
      "AWS_SECRET_ACCESS_KEY=inlineAwsSecret123",
      "DATABASE_URL=postgres://inline.db/app",
      "CUSTOM_TOKEN=inlineTok456",
      "APP_CREDENTIAL=inlineCred789",
      "API_AUTH=inlineAuth012",
      "MY_KEY=inlineMyKey345",
      "echo aws-env-secret-value-9999 stripe-env-secret-value-8888",
      "echo postgres://host.internal/secretdb_7777 redis://cache.internal/secretredis_6666",
      "echo postgresql://pg.internal/secretpg_5555 anthropic-env-token-4444",
      'echo {"auths":{"reg":{"auth":"dG9rZW4="}}} custom-cred-value-3333',
      "echo service-auth-value-2222 signing-key-value-1111",
    ].join("\n");

    const redacted = redact(text);
    for (const secret of [
      "inlineAwsSecret123",
      "postgres://inline.db/app",
      "inlineTok456",
      "inlineCred789",
      "inlineAuth012",
      "inlineMyKey345",
      "aws-env-secret-value-9999",
      "stripe-env-secret-value-8888",
      "secretdb_7777",
      "secretredis_6666",
      "secretpg_5555",
      "anthropic-env-token-4444",
      "dG9rZW4=",
      "custom-cred-value-3333",
      "service-auth-value-2222",
      "signing-key-value-1111",
    ]) {
      expect(redacted).not.toContain(secret);
    }
  });

  it("stays linear-time on long non-matching payloads (no regex backtracking)", () => {
    const t0 = performance.now();
    expect(redact("x".repeat(50_000))).toHaveLength(50_000);
    expect(redact("a-".repeat(25_000))).toHaveLength(50_000);
    expect(performance.now() - t0).toBeLessThan(250);
  });
});

describe("stripTerminalControl (R93)", () => {
  it("strips OSC, CSI, ESC, DCS, and C0 control chars while preserving tabs/newlines", () => {
    const raw =
      "\x1b]0;Evil Title\x07\x1b]8;;https://evil.example\x1b\\link\x1b]8;;\x1b\\" +
      "\x1b[31;1mERR\x1b[0m\t\x1b(B\x1bc\x1bPignored\x1b\\ok\x00\x07\x08\x7f\r\nline2\rline3";
    expect(stripTerminalControl(raw)).toBe("linkERR\tok\nline2\nline3");
  });
});

describe("which (R94)", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "pulse-which-"));
  });

  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  it("finds binaries on PATH and rejects invalid names", () => {
    expect(which("sh")).toBe(true);
    expect(which("definitely-not-installed-pulse-xyz-99999")).toBe(false);
    expect(which("")).toBe(false);
    expect(which("-v")).toBe(false);
    expect(which("sh\0evil")).toBe(false);
  });

  it("resolves relative paths against cwd and verifies execute bit on files only", () => {
    const binDir = join(tmp, "bin");
    mkdirSync(binDir, { recursive: true });
    const execPath = join(binDir, "tool");
    const nonExecPath = join(binDir, "plain");
    const subDir = join(binDir, "adir");
    writeFileSync(execPath, "#!/bin/sh\necho ok\n");
    chmodSync(execPath, 0o755);
    writeFileSync(nonExecPath, "not executable\n");
    chmodSync(nonExecPath, 0o644);
    mkdirSync(subDir);

    expect(which("./bin/tool", tmp)).toBe(true);
    expect(which(execPath)).toBe(true);
    expect(which("./bin/plain", tmp)).toBe(false);
    expect(which("./bin/adir", tmp)).toBe(false);
  });
});
