// Creates or updates a CRM user in the database and optionally sets their password.
//
//   printf '%s' "$PASSWORD" | node scripts/set-user.ts --id liz --name Liz --role manager --password-stdin
//   node scripts/set-user.ts --id liz --active false
//
// Node 22 needs --experimental-strip-types to run .ts files; Node 24 does not.
// It writes through the same store as the app: SQLite (CRM_DB_PATH or .data/crm.sqlite)
// by default, Postgres when DATABASE_URL (or POSTGRES_URL) is set. The password is only
// read from stdin, so it never appears in the process list or the shell history.
import { randomBytes, scryptSync } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { parseArgs } from "node:util";

const usage = `Usage: node scripts/set-user.ts --id <login> [--name <name>] [--role manager|seller]
                              [--active true|false] [--password-stdin]

  --id              Lowercase login name: letters, digits, dot, dash or underscore (max 30).
  --name            Display name. Required when creating a user.
  --role            manager or seller. Required when creating a user.
  --active          true or false. New users are active; false also revokes their sessions.
  --password-stdin  Read the password from stdin (required when creating a user).
                    Changing it signs the user out everywhere.`;

class UsageError extends Error {}

// server/store.ts imports its siblings without a file extension, which the bundler accepts
// but Node's own resolver does not. This hook retries those imports with ".ts".
register("data:text/javascript," + encodeURIComponent(`
  export async function resolve(specifier, context, nextResolve) {
    try {
      return await nextResolve(specifier, context);
    } catch (error) {
      if (specifier.startsWith(".") && !/[.][cm]?[jt]sx?$/.test(specifier)) {
        return nextResolve(specifier + ".ts", context);
      }
      throw error;
    }
  }
`));

function readPassword() {
  if (process.stdin.isTTY) throw new UsageError("Pipe the password through stdin; it is never read from arguments.");
  // Windows PowerShell can prepend a UTF-8 BOM when piping text to a native command;
  // it would silently become part of the password.
  const password = readFileSync(0, "utf8").replace(/^﻿/, "").replace(/\r?\n$/, "");
  if (password.length < 10 || password.length > 256) {
    throw new UsageError("The password must have between 10 and 256 characters.");
  }
  return password;
}

function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `scrypt:${salt.toString("hex")}:${scryptSync(password, salt, 32).toString("hex")}`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      id: { type: "string" },
      name: { type: "string" },
      role: { type: "string" },
      active: { type: "string" },
      "password-stdin": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
    strict: true,
  });
  if (values.help) return console.log(usage);

  const id = values.id?.trim();
  if (!id || !/^[a-z0-9][a-z0-9._-]{0,29}$/.test(id)) {
    throw new UsageError("--id is required: lowercase letters, digits, dot, dash or underscore, up to 30 characters.");
  }
  const name = values.name?.trim();
  if (name !== undefined && (!name || name.length > 80 || /[\u0000-\u001f\u007f]/u.test(name))) {
    throw new UsageError("--name must have between 1 and 80 characters and no control characters.");
  }
  const role = values.role;
  if (role !== undefined && role !== "manager" && role !== "seller") {
    throw new UsageError("--role must be manager or seller.");
  }
  if (values.active !== undefined && values.active !== "true" && values.active !== "false") {
    throw new UsageError("--active must be true or false.");
  }
  const password = values["password-stdin"] ? readPassword() : undefined;

  const { getStore } = (await import(new URL("../server/store.ts", import.meta.url).href)) as typeof import("../server/store");
  const store = await getStore();
  const existing = await store.getUser(id);
  if (!existing && (!name || !role || password === undefined)) {
    throw new UsageError("Creating a user needs --name, --role and --password-stdin.");
  }

  const profile = {
    id,
    name: name ?? existing!.name,
    role: role ?? existing!.role,
    active: values.active === undefined ? existing?.active ?? true : values.active === "true",
  };
  if (!(await store.upsertUser(profile, password === undefined ? undefined : hashPassword(password)))) {
    throw new Error(`User ${id} could not be saved.`);
  }
  console.log(`${existing ? "Updated" : "Created"} user ${id} (${profile.role}, ${profile.active ? "active" : "inactive"})${password === undefined ? "" : ", password set"}.`);
}

try {
  await main();
  // Postgres keeps its pool open for a while; the work is done.
  process.exit(0);
} catch (error) {
  console.error(error instanceof UsageError || (error as { code?: string }).code === "ERR_PARSE_ARGS_UNKNOWN_OPTION" ? (error as Error).message : error);
  if (error instanceof UsageError) console.error(`\n${usage}`);
  process.exit(1);
}
