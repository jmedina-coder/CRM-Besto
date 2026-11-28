import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const project = fileURLToPath(new URL("..", import.meta.url));

// Profiles every test app starts with. They are written to the database through the
// maintenance script, exactly like a real deployment creates its users.
export const seedUsers = [
  { id: "jhon", name: "Jhon", role: "manager" },
  { id: "pelos", name: "Pelos", role: "seller" },
  { id: "alejandra", name: "Alejandra", role: "seller" },
];

// Creates or updates a user in the SQLite file at databasePath by running
// scripts/set-user.ts. The password goes through stdin, never through argv.
export function setUser(databasePath, { id, name, role, active, password }) {
  const args = ["--experimental-strip-types", join(project, "scripts/set-user.ts"), "--id", id];
  if (name !== undefined) args.push("--name", name);
  if (role !== undefined) args.push("--role", role);
  if (active !== undefined) args.push("--active", String(active));
  if (password !== undefined) args.push("--password-stdin");
  const environment = {
    ...process.env,
    CRM_DB_PATH: databasePath,
    DATABASE_URL: "",
    POSTGRES_URL: "",
    NODE_NO_WARNINGS: "1",
  };
  delete environment.VERCEL;
  delete environment.VERCEL_ENV;
  const result = spawnSync(process.execPath, args, {
    cwd: project, env: environment, input: password ?? "", encoding: "utf8", timeout: 60_000,
  });
  if (result.status !== 0) {
    throw new Error(`scripts/set-user.ts failed (${result.status}): ${result.stderr || result.error}`);
  }
}

async function availablePort() {
  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const { port } = listener.address();
  listener.close();
  await once(listener, "close");
  return port;
}

// Starts a disposable copy of the API on a random port. The copy lives inside the
// git-ignored .data folder so node_modules resolves by normal parent lookup; a
// symlinked node_modules breaks Next.js dev on Windows.
export async function createApp(extraEnvironment = {}) {
  await mkdir(join(project, ".data"), { recursive: true });
  const directory = await mkdtemp(join(project, ".data", "harness-"));
  const passwords = Object.fromEntries(seedUsers.map(({ id }) => [id, randomBytes(18).toString("hex")]));
  const databasePath = join(directory, "test.sqlite");
  const port = await availablePort();
  const origin = `http://127.0.0.1:${port}`;
  let child;
  let log = "";

  await mkdir(join(directory, "app"));
  await Promise.all([
    cp(join(project, "package.json"), join(directory, "package.json")),
    cp(join(project, "tsconfig.json"), join(directory, "tsconfig.json")),
    cp(join(project, "next.config.ts"), join(directory, "next.config.ts")),
    cp(join(project, "app/model.ts"), join(directory, "app/model.ts")),
    cp(join(project, "app/api"), join(directory, "app/api"), { recursive: true }),
    cp(join(project, "server"), join(directory, "server"), { recursive: true }),
  ]);

  async function request(path, { method = "GET", body, cookie, headers = {} } = {}) {
    const response = await fetch(origin + path, {
      method,
      body: body === undefined ? undefined : JSON.stringify(body),
      headers: {
        ...(method !== "GET" ? { Origin: origin } : {}),
        ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        ...(cookie ? { Cookie: cookie } : {}),
        ...headers,
      },
      signal: AbortSignal.timeout(60_000),
    });
    return {
      status: response.status,
      data: await response.json().catch(() => null),
      setCookie: response.headers.get("set-cookie"),
      headers: response.headers,
    };
  }

  // The client address comes from X-Forwarded-For, which the app trusts only when
  // CRM_TRUST_PROXY=1 (always true for this harness).
  function login(username, password, address) {
    return request("/api/session", {
      method: "POST",
      body: { username, password },
      headers: address ? { "X-Forwarded-For": address } : {},
    });
  }

  async function start() {
    const environment = {
      ...process.env,
      CRM_DB_PATH: databasePath,
      CRM_SESSION_SECRET: randomBytes(32).toString("hex"),
      CRM_TRUST_PROXY: "1",
      DATABASE_URL: "",
      POSTGRES_URL: "",
      NEXT_TELEMETRY_DISABLED: "1",
      ...extraEnvironment,
    };
    delete environment.VERCEL;
    delete environment.VERCEL_ENV;
    child = spawn(process.execPath, [
      join(project, "node_modules/next/dist/bin/next"), "dev", "--webpack",
      "--hostname", "127.0.0.1", "--port", String(port),
    ], { cwd: directory, env: environment, stdio: ["ignore", "pipe", "pipe"] });
    for (const stream of [child.stdout, child.stderr]) {
      stream.on("data", (chunk) => { log = (log + chunk).slice(-8_000); });
    }
    for (let attempts = 0; attempts < 480; attempts++) {
      if (child.exitCode !== null) break;
      try {
        if ((await request("/api/session")).status === 200) return;
      } catch {
        // Next.js compiles the route on its first request.
      }
      await delay(250);
    }
    throw new Error(`Next.js test server did not start.\n${log}`);
  }

  async function stop() {
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === "win32") {
      // child.kill() would leave Next.js worker processes running on Windows.
      spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
    } else {
      child.kill();
    }
    await once(child, "exit");
  }

  async function cleanup() {
    await stop();
    await rm(directory, { force: true, recursive: true, maxRetries: 10, retryDelay: 300 });
  }

  try {
    for (const user of seedUsers) setUser(databasePath, { ...user, password: passwords[user.id] });
    await start();
  } catch (error) {
    await cleanup();
    throw error;
  }
  return {
    origin, passwords, request, login, start, stop, cleanup,
    setUser: (user) => setUser(databasePath, user),
  };
}
