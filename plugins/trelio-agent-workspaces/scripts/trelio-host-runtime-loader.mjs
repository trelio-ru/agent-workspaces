#!/usr/bin/env node

/**
 * Stable Fippo plugin shell.
 *
 * Loader never mutates Codex plugin cache. It selects an already verified
 * content-addressed runtime outside that cache and checks for a newer signed
 * package in a detached helper. A fresh installation and every long-lived MCP
 * startup perform a foreground convergence because a stale MCP process cannot
 * replace its own executable after the server raises the runtime minimum.
 * Overlapping startups share a successful channel check across processes.
 * Therefore runtime updates neither rewrite plugin files nor invalidate
 * absolute paths held by open Codex tasks.
 */
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import { realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  PLUGIN_VERSION,
  parseAndValidateHostRuntimePackage,
  resolveWorkspaceBridgeConfigDirectory,
} from "./trelio-host-runtime-shell.mjs";

import {
  downloadHostRuntimeResponse,
  isRuntimeDnsError,
  UPDATE_NETWORK_TIMEOUT_MS,
} from "./trelio-host-runtime-download.mjs";
import { createMcpStartupBudget, MCP_UPDATE_TIMEOUT_MS } from "./trelio-mcp-startup-budget.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const HOST_RUNTIME_SKILL_ID = "trelio-host-runtime";
const DEFAULT_ORIGIN = "https://fippo.to";
const ALTERNATE_ORIGIN = "https://fippo.ru";
const UPDATE_INTERVAL_MS = 15 * 60 * 1000;
const UPDATE_FAILURE_RETRY_MS = 5 * 60 * 1000;
const LOCK_STALE_MS = 5 * 60 * 1000;
const UPDATE_LOCK_WAIT_MS = 90 * 1000;
const MAX_METADATA_BYTES = 256 * 1024;
const MAX_PACKAGE_BYTES = 64 * 1024 * 1024;
// Cold startup uses the same idle window as the background downloader. The
// single update deadline still includes earlier lock waits and HTTP retries.
const MCP_STARTUP_REQUEST_TIMEOUT_MS = 30_000;
const MCP_STARTUP_RETRY_DELAYS_MS = Object.freeze([200, 600, 1_200]);

const CONFIG_DIRECTORY = resolveWorkspaceBridgeConfigDirectory();
const RUNTIME_ROOT = path.join(CONFIG_DIRECTORY, "host-runtimes");
const CURRENT_POINTER_PATH = path.join(RUNTIME_ROOT, "current.json");
const UPDATE_STATE_PATH = path.join(RUNTIME_ROOT, "update-state.json");
const UPDATE_LOCK_PATH = path.join(RUNTIME_ROOT, "update.lock");

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const stableVersionPattern = /^\d{1,9}\.\d{1,9}\.\d{1,9}$/u;
const sha256Pattern = /^[0-9a-f]{64}$/u;

const compareStableVersions = (left, right) => {
  const leftParts = String(left).split(".").map(Number);
  const rightParts = String(right).split(".").map(Number);

  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] !== rightParts[index]) {
      return leftParts[index] > rightParts[index] ? 1 : -1;
    }
  }
  return 0;
};

const ensurePrivateDirectory = async (directoryPath) => {
  await fs.mkdir(directoryPath, { recursive: true, mode: 0o700 });
  const metadata = await fs.lstat(directoryPath);

  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("Fippo host runtime cache имеет небезопасный тип.");
  }
  if (process.platform !== "win32") {
    await fs.chmod(directoryPath, 0o700);
  }
};

const readPrivateJson = async (filePath, startupBudget) => {
  try {
    startupBudget?.check("cache_verification");
    const metadata = await fs.lstat(filePath);
    if (!metadata.isFile() || metadata.isSymbolicLink()) return null;
    const source = await fs.readFile(filePath, "utf8");
    startupBudget?.check("cache_verification");
    return JSON.parse(source);
  } catch (error) {
    if (error?.code === "ENOENT" || error instanceof SyntaxError) return null;
    throw error;
  }
};

const writePrivateJson = async (filePath, value) => {
  await ensurePrivateDirectory(path.dirname(filePath));
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(temporaryPath, `${JSON.stringify(value)}\n`, {
    flag: "wx",
    mode: 0o600,
  });
  await fs.rename(temporaryPath, filePath);
};

const isSameRuntime = (left, right) => left?.runtimeVersion === right.runtimeVersion
  && left?.packageSha256 === right.packageSha256;

const scheduleNextUpdate = async (delayMilliseconds, verifiedCheck) => {
  const now = Date.now();
  await writePrivateJson(UPDATE_STATE_PATH, {
    nextAttemptAt: new Date(now + delayMilliseconds).toISOString(),
    ...(verifiedCheck && { verifiedCheck: { ...verifiedCheck, completedAt: now } }),
  });
};

const hasConcurrentRuntimeCheck = async ({ origins, requestedAt, startupBudget }) => {
  const state = await readPrivateJson(UPDATE_STATE_PATH, startupBudget);
  const check = state?.verifiedCheck;
  if (
    !origins.includes(check?.origin)
    || check.pluginVersion !== PLUGIN_VERSION
    || !Number.isSafeInteger(check.completedAt)
    || check.completedAt <= requestedAt
    || check.completedAt > Date.now()
    || !stableVersionPattern.test(check.runtimeVersion)
    || !sha256Pattern.test(check.packageSha256)
  ) return false;

  // The shared record suppresses duplicate network work only. It must still
  // refer to the current pointer, and every process verifies the files again
  // before handing stdio to the selected runtime.
  return isSameRuntime(await readPrivateJson(CURRENT_POINTER_PATH, startupBudget), check);
};

const normalizeOrigin = (rawOrigin) => {
  const url = new URL(rawOrigin || DEFAULT_ORIGIN);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "::1"].includes(url.hostname))) {
    throw new Error("Fippo host runtime origin должен использовать HTTPS.");
  }
  url.pathname = "/";
  url.search = "";
  url.hash = "";
  return url.origin;
};

export const normalizeHostRuntimeDescriptor = (payload, origin) => {
  const runtime = payload?.runtime;
  const packageUrl = new URL(String(runtime?.packageUrl || ""), origin);

  if (
    payload?.schemaVersion !== 1
    || !runtime
    || !stableVersionPattern.test(String(runtime.runtimeVersion || ""))
    || !stableVersionPattern.test(String(runtime.minimumRuntimeVersion || ""))
    || !stableVersionPattern.test(String(runtime.minimumPluginVersion || ""))
    || compareStableVersions(runtime.runtimeVersion, runtime.minimumRuntimeVersion) < 0
    || !sha256Pattern.test(String(runtime.packageSha256 || ""))
    || !Number.isSafeInteger(runtime.packageSizeBytes)
    || runtime.packageSizeBytes <= 0
    || runtime.packageSizeBytes > MAX_PACKAGE_BYTES
    || typeof runtime.packageSignature !== "string"
    || typeof runtime.signingPublicKeySpki !== "string"
    || packageUrl.origin !== origin
    || packageUrl.protocol !== new URL(origin).protocol
  ) {
    throw new Error("Fippo вернул некорректное описание host runtime.");
  }

  return {
    ...runtime,
    packageUrl: packageUrl.href,
  };
};

export const verifyHostRuntimeSignature = (packageBytes, descriptor) => {
  const publicKey = crypto.createPublicKey({
    key: Buffer.from(descriptor.signingPublicKeySpki, "base64"),
    format: "der",
    type: "spki",
  });
  const signature = Buffer.from(descriptor.packageSignature, "base64");

  if (
    publicKey.asymmetricKeyType !== "ed25519"
    || signature.byteLength !== 64
    || !crypto.verify(null, packageBytes, publicKey, signature)
  ) {
    throw new Error("Fippo host runtime не прошёл Ed25519 signature verification.");
  }
};

const runtimeDirectoryFor = (descriptor) => path.join(
  RUNTIME_ROOT,
  descriptor.runtimeVersion,
  descriptor.packageSha256,
);

const readVerifiedRuntime = async (pointer = null, startupBudget) => {
  startupBudget?.check("cache_verification");
  const selected = pointer ?? await readPrivateJson(CURRENT_POINTER_PATH, startupBudget);

  if (
    !selected
    || !stableVersionPattern.test(String(selected.runtimeVersion || ""))
    || !sha256Pattern.test(String(selected.packageSha256 || ""))
  ) {
    return null;
  }

  const runtimeDirectory = runtimeDirectoryFor(selected);
  const marker = await readPrivateJson(path.join(runtimeDirectory, ".trelio-verified.json"), startupBudget);
  const entrypointRelativePath = "scripts/trelio-host-runtime-entry.mjs";
  const entrypointPath = path.join(runtimeDirectory, ...entrypointRelativePath.split("/"));

  if (
    marker?.runtimeVersion !== selected.runtimeVersion
    || marker?.packageSha256 !== selected.packageSha256
    || !Array.isArray(marker?.files)
  ) {
    return null;
  }

  const verifiedPaths = new Set();
  for (const file of marker.files) {
    startupBudget?.check("cache_verification");
    if (
      typeof file?.path !== "string"
      || file.path.includes("\\")
      || file.path.split("/").some((segment) => !segment || segment === "." || segment === "..")
      || verifiedPaths.has(file.path)
      || !sha256Pattern.test(String(file?.sha256 || ""))
      || !Number.isSafeInteger(file?.sizeBytes)
    ) {
      return null;
    }
    const absolutePath = path.join(runtimeDirectory, ...file.path.split("/"));
    try {
      const metadata = await fs.lstat(absolutePath);
      if (
        !metadata.isFile()
        || metadata.isSymbolicLink()
        || metadata.size !== file.sizeBytes
      ) {
        return null;
      }
      const bytes = await fs.readFile(absolutePath);
      if (crypto.createHash("sha256").update(bytes).digest("hex") !== file.sha256) {
        return null;
      }
      // Проверка файла не становится бесплатной частью startup: даже если
      // ОС долго отвечала на read, просроченный результат не запускает runtime.
      startupBudget?.check("cache_verification");
    } catch (error) {
      if (error?.code === "ENOENT") return null;
      throw error;
    }
    verifiedPaths.add(file.path);
  }
  if (!verifiedPaths.has(entrypointRelativePath)) return null;

  return {
    runtimeVersion: selected.runtimeVersion,
    packageSha256: selected.packageSha256,
    runtimeDirectory,
    entrypointPath,
  };
};

const removeInvalidRuntimeTarget = async (targetDirectory) => {
  const metadata = await fs.lstat(targetDirectory).catch((error) => {
    if (error?.code === "ENOENT") return null;
    throw error;
  });
  if (!metadata) return;
  if (metadata.isSymbolicLink()) {
    throw new Error("Повреждённый Fippo host runtime cache имеет небезопасный тип.");
  }

  // materializeRuntime is called only while the updater lock is held. The
  // descriptor also fixes this exact version/hash path, so recovery removes no
  // sibling runtime and cannot widen into a cache sweep.
  if (metadata.isDirectory()) {
    await fs.rm(targetDirectory, { recursive: true, force: false });
  } else {
    await fs.unlink(targetDirectory);
  }
};

const materializeRuntime = async (descriptor, packageBytes, startupBudget) => {
  startupBudget?.check("materialization");
  const parsed = parseAndValidateHostRuntimePackage(packageBytes, HOST_RUNTIME_SKILL_ID);

  if (
    parsed.runtimeVersion !== descriptor.runtimeVersion
    || parsed.packageSha256 !== descriptor.packageSha256
    || parsed.packageSizeBytes !== descriptor.packageSizeBytes
    || parsed.entrypoint.path !== "scripts/trelio-host-runtime-entry.mjs"
    || parsed.entrypoint.interpreter !== "node"
  ) {
    throw new Error("Подписанный host runtime не совпадает с опубликованным manifest.");
  }

  const targetDirectory = runtimeDirectoryFor(descriptor);
  const existing = await readVerifiedRuntime(descriptor, startupBudget);
  if (existing) {
    // An interrupted pointer update can leave the signed, fully verified tree
    // intact while current.json is absent. Restore only the exact descriptor
    // selected by the server before the caller tries to start the runtime.
    await writePrivateJson(CURRENT_POINTER_PATH, {
      runtimeVersion: descriptor.runtimeVersion,
      packageSha256: descriptor.packageSha256,
    });
    return existing;
  }

  await ensurePrivateDirectory(path.dirname(targetDirectory));
  await removeInvalidRuntimeTarget(targetDirectory);
  const temporaryDirectory = await fs.mkdtemp(path.join(
    path.dirname(targetDirectory),
    ".materializing-",
  ));
  if (process.platform !== "win32") await fs.chmod(temporaryDirectory, 0o700);

  try {
    for (const file of parsed.files) {
      startupBudget?.check("materialization");
      const absolutePath = path.join(temporaryDirectory, ...file.path.split("/"));
      await ensurePrivateDirectory(path.dirname(absolutePath));
      await fs.writeFile(absolutePath, file.bytes, {
        flag: "wx",
        mode: file.mode,
      });
    }
    await writePrivateJson(path.join(temporaryDirectory, ".trelio-verified.json"), {
      runtimeVersion: descriptor.runtimeVersion,
      packageSha256: descriptor.packageSha256,
      verifiedAt: new Date().toISOString(),
      files: parsed.files.map((file) => ({
        path: file.path,
        sha256: file.sha256,
        sizeBytes: file.bytes.byteLength,
      })),
    });

    startupBudget?.check("materialization");
    await fs.rename(temporaryDirectory, targetDirectory);
  } finally {
    await fs.rm(temporaryDirectory, { recursive: true, force: true });
    for (const file of parsed.files) file.bytes.fill(0);
  }

  startupBudget?.check("materialization");
  await writePrivateJson(CURRENT_POINTER_PATH, {
    runtimeVersion: descriptor.runtimeVersion,
    packageSha256: descriptor.packageSha256,
  });
  const verified = await readVerifiedRuntime(descriptor, startupBudget);
  if (!verified) throw new Error("Fippo host runtime не прошёл проверку после materialization.");
  return verified;
};

const acquireUpdateLock = async ({ waitForExisting = false, requestPolicy, hasPeerResult } = {}) => {
  await ensurePrivateDirectory(RUNTIME_ROOT);
  // MCP должен успеть передать stdio рантайму до handshake timeout клиента.
  // Ожидание чужого updater расходует ТОТ ЖЕ срок, что и следующие HTTP GET,
  // а не отдельные 90 секунд до начала сетевого бюджета. Обычный __update
  // сохраняет прежний предел ожидания; чужую блокировку при timeout не трогаем.
  const deadline = Math.min(
    Date.now() + UPDATE_LOCK_WAIT_MS,
    requestPolicy?.deadline ?? Infinity,
  );

  while (true) {
    if (Date.now() >= deadline) {
      if (requestPolicy?.deadline !== undefined) {
        const diagnostic = {
          code: "TRELIO_HOST_RUNTIME_UPDATE_FAILED",
          operation: "host_runtime_update",
          reason: "timeout",
          stage: "update_lock",
          timeoutKind: "total",
          timeoutMs: requestPolicy.totalTimeoutMs,
        };
        throw Object.assign(new Error(JSON.stringify(diagnostic)), { diagnostic });
      }
      throw new Error("Fippo host runtime update lock не освободился вовремя.");
    }
    if (await hasPeerResult?.()) return false;
    try {
      await fs.mkdir(UPDATE_LOCK_PATH, { mode: 0o700 });
      return true;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
    }

    const metadata = await fs.lstat(UPDATE_LOCK_PATH).catch(() => null);
    if (metadata && Date.now() - metadata.mtimeMs > LOCK_STALE_MS) {
      await fs.rm(UPDATE_LOCK_PATH, { recursive: true, force: true });
      continue;
    }
    if (!waitForExisting) return false;
    // A hard compatibility gate can race with the detached updater started at
    // process launch. Waiting here avoids re-executing the same stale runtime.
    await sleep(Math.min(250, Math.max(0, deadline - Date.now())));
  }
};

const updateRuntime = async ({
  environment = process.env,
  waitForExisting = false,
  requestPolicy,
  startupBudget,
  requestedAt,
} = {}) => {
  const origin = normalizeOrigin(environment.TRELIO_ORIGIN || DEFAULT_ORIGIN);
  // Оба процесса MCP могут стартовать одновременно. Если первый уже
  // проверил пакет через резервный адрес, второму не нужно снова ждать DNS.
  // Явно выбранный канал принимает результат только своего адреса.
  const origins = environment.TRELIO_ORIGIN ? [origin] : [origin, ALTERNATE_ORIGIN];
  const hasPeerResult = requestedAt === undefined ? undefined
    : () => hasConcurrentRuntimeCheck({ origins, requestedAt, startupBudget });
  // Lock acquisition остаётся вне try/finally: процесс, который не получил
  // блокировку, не вправе удалить её или менять retry-state другого updater.
  if (!await acquireUpdateLock({ waitForExisting, requestPolicy, hasPeerResult })) return false;

  try {
    // Закрываем гонку между чтением общей отметки и захватом lock. Только
    // успешная проверка, завершившаяся во время этого запуска, заменяет GET.
    if (await hasPeerResult?.()) return false;
    const metadataUrl = new URL("/api/agent-workspaces/host-runtime/current", origin);
    metadataUrl.searchParams.set("pluginVersion", PLUGIN_VERSION);
    // Один общий network budget не даёт непрерывному медленному stream либо
    // четырём попыткам пережить срок stale lock. MCP startup передаёт уже
    // начавшийся до lock короткий срок; остальные режимы получают сетевой
    // бюджет здесь и могут завершить большую загрузку.
    const networkPolicy = { totalTimeoutMs: UPDATE_NETWORK_TIMEOUT_MS, ...requestPolicy };
    networkPolicy.deadline ??= Date.now() + networkPolicy.totalTimeoutMs;
    const metadataResponse = await downloadHostRuntimeResponse(metadataUrl, {
      ...networkPolicy,
      resource: "metadata",
      maximumBytes: MAX_METADATA_BYTES,
      // Переключаем только публичный канал по умолчанию. Явный адрес может
      // принадлежать отдельной установке со своим ключом и набором версий.
      dnsFallback: origins[1] && new URL(metadataUrl.pathname + metadataUrl.search, origins[1]),
    });

    // A source-only/backend rollout may precede the first runtime artifact.
    // Existing verified runtimes keep working, but a fresh shell must fail
    // closed because it intentionally contains no executable fallback.
    if (metadataResponse.status === 404) {
      await scheduleNextUpdate(UPDATE_INTERVAL_MS);
      return false;
    }
    let descriptor;
    // После переключения и пакет, и запись об успешной проверке относятся
    // к фактически выбранному каналу. Чужой URL из ответа не разрешаем.
    const channelOrigin = metadataResponse.requestUrl.origin;
    try {
      descriptor = normalizeHostRuntimeDescriptor(JSON.parse(metadataResponse.bytes.toString("utf8")), channelOrigin);
    } finally {
      metadataResponse.bytes.fill(0);
    }
    if (compareStableVersions(PLUGIN_VERSION, descriptor.minimumPluginVersion) < 0) {
      throw new Error(`Host runtime требует plugin v${descriptor.minimumPluginVersion} или новее.`);
    }

    // Lock мог достаться после публикации соседом нового pointer. Проверяем
    // именно этот свежий snapshot, иначе каждый ожидавший процесс повторно
    // скачает уже установленный package по своему прежнему выбору.
    const current = await readVerifiedRuntime(null, startupBudget);
    const verifiedCheck = {
      origin: channelOrigin,
      pluginVersion: PLUGIN_VERSION,
      runtimeVersion: descriptor.runtimeVersion,
      packageSha256: descriptor.packageSha256,
    };
    if (isSameRuntime(current, descriptor)) {
      await scheduleNextUpdate(UPDATE_INTERVAL_MS, verifiedCheck);
      return false;
    }

    // Повтор включает bounded чтение всего body. Signature/manifest checks
    // выполняются только после полного ответа, вне transport retry: повреждённый
    // либо неподписанный package не становится сетевой ошибкой.
    const { bytes: packageBytes } = await downloadHostRuntimeResponse(descriptor.packageUrl, {
      ...networkPolicy,
      resource: "package",
      maximumBytes: descriptor.packageSizeBytes,
    });

    try {
      verifyHostRuntimeSignature(packageBytes, descriptor);
      // Package parsing computes the whole-package SHA-256 once and compares
      // both size and digest with this descriptor before any file is written.
      await materializeRuntime(descriptor, packageBytes, startupBudget);
    } finally {
      packageBytes.fill(0);
    }

    await scheduleNextUpdate(UPDATE_INTERVAL_MS, verifiedCheck);
    return true;
  } catch (error) {
    await scheduleNextUpdate(UPDATE_FAILURE_RETRY_MS).catch(() => undefined);
    throw error;
  } finally {
    await fs.rm(UPDATE_LOCK_PATH, { recursive: true, force: true });
  }
};

const startDetachedUpdate = async ({
  environment = process.env,
  spawnProcess = spawn,
} = {}) => {
  if (environment.TRELIO_HOST_RUNTIME_DISABLE_AUTO_UPDATE === "1") return false;
  const state = await readPrivateJson(UPDATE_STATE_PATH);
  const nextAttemptAt = Date.parse(String(state?.nextAttemptAt || ""));
  if (Number.isFinite(nextAttemptAt) && nextAttemptAt > Date.now()) return false;

  const child = spawnProcess(process.execPath, [fileURLToPath(import.meta.url), "__update"], {
    detached: true,
    env: environment,
    shell: false,
    stdio: "ignore",
    windowsHide: true,
  });
  child.unref();
  return true;
};

export const selectHostRuntime = async () => readVerifiedRuntime();

export const runHostRuntimeLoader = async ({
  rawArguments = process.argv.slice(2),
  environment = process.env,
  spawnProcess = spawn,
} = {}) => {
  const [mode, ...forwardedArguments] = rawArguments;

  if (mode === "__update") {
    await updateRuntime({
      environment,
      waitForExisting: environment.TRELIO_HOST_RUNTIME_UPDATE_WAIT_FOR_LOCK === "1",
    });
    return 0;
  }
  if (!new Set(["bridge", "hook", "mcp"]).has(mode)) {
    throw new Error("Fippo host runtime loader ожидает mode bridge, hook или mcp.");
  }

  // Отсчитываем от launcher/начала Node, а не от входа в эту функцию ПОСЛЕ
  // imports. HTTP/lock получают только остаток 50 секунд; локальные проверки
  // и spawn ограничены теми же часами с резервом 10 секунд, без нового бюджета.
  const startupBudget = mode === "mcp" ? createMcpStartupBudget({ environment }) : undefined;
  // The launcher clock is rounded to whole seconds on POSIX. Capture a
  // separate timestamp so a later independent launch always checks afresh.
  const requestedAt = startupBudget ? Date.now() : undefined;
  startupBudget?.trace("loader_enter");
  const requestPolicy = mode === "mcp" ? {
    requestTimeoutMs: MCP_STARTUP_REQUEST_TIMEOUT_MS,
    totalTimeoutMs: MCP_UPDATE_TIMEOUT_MS,
    deadline: startupBudget.updateDeadline,
    retryDelaysMs: MCP_STARTUP_RETRY_DELAYS_MS,
  } : undefined;
  let selected = await readVerifiedRuntime(null, startupBudget);
  startupBudget?.trace("cache_verified");
  if (
    !selected
    || (mode === "mcp" && environment.TRELIO_HOST_RUNTIME_DISABLE_AUTO_UPDATE !== "1")
  ) {
    let updateError;
    try {
      // The local MCP is long-lived. If it starts on a cached runtime and the
      // server has already raised the minimum, a detached update can switch
      // current.json but cannot replace the executable that owns this stdio
      // transport. Converge before opening the transport and then re-read the
      // verified pointer. A bounded network failure preserves the existing
      // immutable runtime; its next server call remains fail-closed.
      await updateRuntime({
        environment,
        waitForExisting: true,
        requestPolicy,
        startupBudget,
        requestedAt,
      });
    } catch (error) {
      updateError = error;
    }
    // Пока мы ждали lock, соседний процесс мог закончить signed update.
    // Перечитываем и проверяем pointer даже после timeout; прежний проверенный
    // immutable runtime остаётся fallback с обычным server-side admission.
    // Без проверенного runtime первый запуск fail-closed возвращает исходную
    // ошибку, а не начинает второй bootstrap с новым, неограниченным бюджетом.
    const previousSelection = selected;
    selected = await readVerifiedRuntime(null, startupBudget);
    // Старый объект выбора сам по себе не доказывает целостность файлов ПОСЛЕ
    // ожидания updater. Если pointer исчез/повреждён, fallback заново проверяет
    // exact прежнее дерево и никогда не исполняет уже повреждённый entrypoint.
    if (!selected && previousSelection) {
      selected = await readVerifiedRuntime(previousSelection, startupBudget);
    }
    startupBudget?.trace("update_complete");
    if (!selected && updateError) {
      if (!isRuntimeDnsError(updateError.diagnostic)) throw updateError;

      // Только после повторной проверки кэша известно, что сбой DNS помешал
      // запуску. До этой точки соседний процесс ещё мог установить runtime.
      // Ни MCP, ни bridge doctor теперь не запустятся, поэтому объяснение
      // выдаёт сам загрузчик. Сохраняем один JSON и не раскрываем значение
      // переменной, имя хоста из cause или локальный путь к кэшу.
      const configured = Boolean(environment.TRELIO_ORIGIN);
      const diagnostic = {
        ...updateError.diagnostic,
        originSource: configured ? "environment" : "default",
        message: "Интеграция Fippo не запустилась. Не удалось определить IP-адрес сервера, а проверенная локальная копия рантайма недоступна.",
        nextAction: configured
          ? "Проверьте адрес в TRELIO_ORIGIN и доступ к DNS в среде приложения. Затем повторите запуск."
          : "Проверьте доступ к сети и DNS в среде приложения. Затем повторите запуск.",
      };
      throw Object.assign(new Error(JSON.stringify(diagnostic)), { diagnostic });
    }
  }
  if (!selected) {
    throw new Error(
      "HOST_RUNTIME_UNAVAILABLE: подписанный Fippo host runtime ещё не опубликован или недоступен.",
    );
  }
  // Run the selected content-addressed tree. Background maintenance runs
  // after spawn and cannot change the runtime used by this stdio process.
  return await new Promise((resolve, reject) => {
    startupBudget?.check("runtime_spawn");
    startupBudget?.trace("runtime_spawn");
    // Не переносим отметку предыдущего launcher в hook/bridge либо следующий
    // самостоятельный MCP. Это только local accounting, не runtime authority.
    const childEnvironment = { ...environment };
    delete childEnvironment.TRELIO_MCP_LAUNCH_TIME;
    // The immutable Codex companion still invokes its old loader. Only this
    // shell installs the longer start/dispatch budgets in hooks.json. This
    // local timing hint cannot grant tools, approval, or a runtime session.
    delete childEnvironment.TRELIO_MCP_STARTUP_PROFILE;
    if (mode === "mcp") childEnvironment.TRELIO_MCP_STARTUP_PROFILE = "120";
    delete childEnvironment.TRELIO_HOOK_TIMING_PROFILE;
    if (mode === "hook") childEnvironment.TRELIO_HOOK_TIMING_PROFILE = "60/120/3";
    const child = spawnProcess(
      process.execPath,
      [selected.entrypointPath, mode, ...forwardedArguments],
      {
        cwd: selected.runtimeDirectory,
        env: {
          ...childEnvironment,
          TRELIO_HOST_RUNTIME_VERSION: selected.runtimeVersion,
          TRELIO_PLUGIN_VERSION: PLUGIN_VERSION,
          TRELIO_PLUGIN_ROOT: PLUGIN_ROOT,
        },
        shell: false,
        stdio: "inherit",
        windowsHide: true,
      },
    );
    // Чтение updater throttle/его spawn больше не стоит перед MCP transport.
    // Ошибка фонового обслуживания не меняет уже проверенный выбор runtime.
    void startDetachedUpdate({ environment: childEnvironment, spawnProcess }).catch(() => undefined);
    child.once("error", reject);
    child.once("exit", (code, signal) => {
      if (signal) {
        process.kill(process.pid, signal);
        return;
      }
      resolve(code ?? 1);
    });
  });
};

// Node resolves the module through directory links/junctions, while argv[1]
// retains the caller's spelling. Compare the actual file so an approved hook
// cannot silently exit 0 before loading its signed runtime. This affects only
// CLI detection, never package path validation, signatures or cache selection.
const isLoaderEntrypoint = () => {
  if (!process.argv[1]) return false;
  try {
    return path.relative(
      realpathSync.native(fileURLToPath(import.meta.url)),
      realpathSync.native(path.resolve(process.argv[1])),
    ) === "";
  } catch {
    return false;
  }
};

// The public entry point and installed shells must share the same verification,
// forwarding and hook exit semantics. Installed updaters parse the historical
// stderr prefix as part of the structured __update diagnostic protocol.
export const runLoaderCli = (label = "Fippo") => {
  const isHookInvocation = process.argv[2] === "hook";
  return runHostRuntimeLoader()
    .then((exitCode) => {
      // Codex blocks a PreToolUse call only for exit 2. If package selection or
      // the child hook fails with another code, forwarding it would let the MCP
      // request proceed without the runtime proof and hide the local failure.
      process.exitCode = isHookInvocation && exitCode !== 0 ? 2 : exitCode;
    })
    .catch((error) => {
      process.stderr.write(`${label} host runtime loader failed: ${error instanceof Error ? error.message : String(error)}\n`);
      process.exitCode = isHookInvocation ? 2 : 1;
    });
};

if (isLoaderEntrypoint()) {
  await runLoaderCli(process.argv[2] === "__update" ? "Trelio" : "Fippo");
}
