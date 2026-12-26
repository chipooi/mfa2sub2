import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createCredentialStore, settleAccounts } from "../src/credential-store.mjs";

const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "tosub2-credentials-"));

try {
  const powerShellRunner = async (script, input) => {
    if (script.includes("ProtectedData]::Protect")) {
      return { code: 0, stdout: Buffer.from(input, "utf8").toString("base64"), stderr: "" };
    }
    if (script.includes("ProtectedData]::Unprotect")) {
      return { code: 0, stdout: Buffer.from(input.trim(), "base64").toString("utf8"), stderr: "" };
    }
    return { code: 1, stdout: "", stderr: "unexpected script" };
  };
  const store = createCredentialStore({ platform: "win32", windowsRoot: tempRoot, powerShellRunner });
  const email = "Windows.User@example.com";
  const credentials = {
    password: "test-password",
    totpSecret: "JBSWY3DPEHPK3PXP",
    proxyUrl: "socks5h://user:secret@proxy.example:5000",
    loginProxyUrl: "socks5h://user-sid-login:secret@proxy.example:5000",
  };

  assert.deepEqual(await store.load(email), { password: "", totpSecret: "", proxyUrl: "", loginProxyUrl: "" });
  await store.save(email, credentials);
  assert.deepEqual(await store.load(email.toLowerCase()), credentials);

  const updatedCredentials = {
    password: "更新后的密码",
    totpSecret: "NB2W45DFOIZAQWER",
    proxyUrl: "http://updated:secret@proxy.example:8080",
    loginProxyUrl: "",
  };
  await store.save(email, updatedCredentials);
  assert.deepEqual(await store.load(email), updatedCredentials);

  const storedFiles = await fs.readdir(tempRoot);
  assert.equal(storedFiles.length, 1);
  const encryptedAtRest = await fs.readFile(path.join(tempRoot, storedFiles[0]), "utf8");
  assert.equal(encryptedAtRest.includes(updatedCredentials.password), false);
  assert.equal(encryptedAtRest.includes(updatedCredentials.proxyUrl), false);

  await store.delete(email);
  assert.deepEqual(await store.load(email), { password: "", totpSecret: "", proxyUrl: "", loginProxyUrl: "" });

  if (process.platform === "win32") {
    const realStore = createCredentialStore({ windowsRoot: path.join(tempRoot, "real-dpapi") });
    await realStore.save(email, credentials);
    assert.deepEqual(await realStore.load(email), credentials);
    await realStore.delete(email);
    assert.deepEqual(await realStore.load(email), { password: "", totpSecret: "", proxyUrl: "", loginProxyUrl: "" });
  }

  let macKey = "";
  const macStore = createCredentialStore({
    platform: "darwin",
    macRoot: path.join(tempRoot, "mac"),
    securityRunner: async (args, input = "") => {
      if (args[0] === "add-generic-password") {
        assert.equal(args.at(-1), "-w");
        assert.equal(args.some((value) => value.includes(credentials.password)), false);
        const enteredKeys = input.trim().split(/\r?\n/);
        assert.equal(enteredKeys.length, 2);
        assert.equal(enteredKeys[0], enteredKeys[1]);
        macKey = enteredKeys[0];
        assert.equal(Buffer.from(macKey, "base64").length, 32);
        return { code: 0, stdout: "", stderr: "" };
      }
      if (args[0] === "find-generic-password") return { code: 0, stdout: macKey, stderr: "" };
      if (args[0] === "delete-generic-password") return { code: 0, stdout: "", stderr: "" };
      return { code: 1, stdout: "", stderr: "unexpected command" };
    },
  });
  await macStore.save(email, credentials);
  assert.deepEqual(await macStore.load(email), credentials);
  await macStore.delete(email);

  const truncatedPayload = JSON.stringify({
    version: 2,
    password: credentials.password,
    totpSecret: credentials.totpSecret,
    proxyUrl: credentials.proxyUrl.repeat(5),
  }).slice(0, 128);
  const legacyMacStore = createCredentialStore({
    platform: "darwin",
    macRoot: path.join(tempRoot, "legacy-mac"),
    securityRunner: async (args) => (
      args[0] === "find-generic-password"
        ? { code: 0, stdout: truncatedPayload, stderr: "" }
        : { code: 0, stdout: "", stderr: "" }
    ),
  });
  assert.deepEqual(await legacyMacStore.load(email), {
    password: credentials.password,
    totpSecret: credentials.totpSecret,
    proxyUrl: "",
    loginProxyUrl: "",
  });

  // 命令不读输入就退出、或根本无法启动时，只应返回错误，不能让进程崩溃
  const originalPowerShell = process.env.TOSUB2_POWERSHELL;
  try {
    for (const command of [process.execPath, path.join(tempRoot, "missing-command")]) {
      process.env.TOSUB2_POWERSHELL = command;
      const brokenStore = createCredentialStore({ platform: "win32", windowsRoot: path.join(tempRoot, "broken") });
      await assert.rejects(
        brokenStore.save(email, { ...credentials, password: "x".repeat(4_000_000) }),
        (error) => error.status === 500 && error.credentialStore === true,
      );
    }
  } finally {
    if (originalPowerShell === undefined) delete process.env.TOSUB2_POWERSHELL;
    else process.env.TOSUB2_POWERSHELL = originalPowerShell;
  }

  // 批量处理：凭据错误只记到对应账号，其他错误照常抛出，全部失败时整体报错
  const credentialFailure = Object.assign(new Error("keychain unavailable"), { credentialStore: true });
  const failures = [];
  const accounts = [{ email: "a@example.com" }, { email: "b@example.com" }, { email: "c@example.com" }];
  assert.deepEqual(await settleAccounts(accounts, failures, async (item) => {
    if (item.email.startsWith("b")) throw credentialFailure;
    return item.email;
  }), ["a@example.com", "c@example.com"]);
  assert.deepEqual(failures, [{ email: "b@example.com", error: "keychain unavailable" }]);
  await assert.rejects(settleAccounts(accounts, [], async () => { throw credentialFailure; }), /keychain unavailable/);
  await assert.rejects(settleAccounts(accounts, [], async (item) => {
    if (item.email.startsWith("b")) throw new Error("other failure");
    return item.email;
  }), /other failure/);

  const unsupportedStore = createCredentialStore({ platform: "linux" });
  await assert.rejects(
    unsupportedStore.save(email, credentials),
    (error) => error.status === 501 && error.message.includes("Windows DPAPI"),
  );
} finally {
  await fs.rm(tempRoot, { recursive: true, force: true });
}

console.log("credential store tests passed");
