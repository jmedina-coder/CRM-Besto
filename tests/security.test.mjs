import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { after, before, test } from "node:test";
import { createApp } from "./harness.mjs";

let app;
const cookieOf = (response) => response.setCookie.split(";")[0];

before(async () => {
  app = await createApp();
}, { timeout: 180_000 });

after(async () => {
  await app?.cleanup();
}, { timeout: 60_000 });

test("login lockout is scoped to the client address, not to the account", { timeout: 120_000 }, async () => {
  const attacker = "203.0.113.9";
  const colleague = "198.51.100.7";
  for (let attempt = 0; attempt < 8; attempt++) {
    assert.equal((await app.login("jhon", "incorrecto", attacker)).status, 401);
  }
  assert.equal((await app.login("jhon", "incorrecto", attacker)).status, 429);
  // A stranger failing 8 times must not lock the real manager out from another address.
  assert.equal((await app.login("jhon", app.passwords.jhon, colleague)).status, 200);
});

test("one address cannot guess across accounts without being capped", { timeout: 120_000 }, async () => {
  const address = "203.0.113.50";
  for (const username of ["jhon", "pelos", "alejandra"]) {
    for (let attempt = 0; attempt < 6; attempt++) {
      assert.equal((await app.login(username, "incorrecto", address)).status, 401);
    }
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.equal((await app.login("jhon", "incorrecto", address)).status, 401);
  }
  // 20 attempts used: even an untouched account is now refused for this address.
  assert.equal((await app.login("alejandra", app.passwords.alejandra, address)).status, 429);
  assert.equal((await app.login("alejandra", app.passwords.alejandra, "192.0.2.77")).status, 200);
});

test("logout revokes the session on the server", { timeout: 120_000 }, async () => {
  const cookie = cookieOf(await app.login("pelos", app.passwords.pelos, "192.0.2.10"));
  assert.equal((await app.request("/api/session", { cookie })).data.user.id, "pelos");
  assert.equal((await app.request("/api/leads", { cookie })).status, 200);

  const logout = await app.request("/api/session", { method: "DELETE", cookie });
  assert.equal(logout.status, 200);
  assert.match(logout.setCookie, /Max-Age=0/i);

  // The old cookie value must be dead even though its signature and expiry are valid.
  assert.equal((await app.request("/api/session", { cookie })).data.user, null);
  assert.equal((await app.request("/api/leads", { cookie })).status, 401);
});

test("responses carry CSP, HSTS and isolation headers without losing the existing ones", { timeout: 120_000 }, async () => {
  const { headers } = await app.request("/api/session");
  const csp = headers.get("content-security-policy") ?? "";
  for (const directive of ["default-src 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'"]) {
    assert.ok(csp.includes(directive), `CSP is missing ${directive}: ${csp}`);
  }
  assert.match(headers.get("strict-transport-security") ?? "", /max-age=\d{8,}/);
  assert.equal(headers.get("cross-origin-opener-policy"), "same-origin");
  // Behavior that must stay the same.
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.equal(headers.get("x-frame-options"), "DENY");
  assert.equal(headers.get("referrer-policy"), "no-referrer");
  assert.equal(headers.get("x-powered-by"), null);
});

test("only the sales manager can delete contacts", { timeout: 120_000 }, async () => {
  const seller = cookieOf(await app.login("alejandra", app.passwords.alejandra, "192.0.2.21"));
  const manager = cookieOf(await app.login("jhon", app.passwords.jhon, "192.0.2.22"));
  const created = await app.request("/api/leads", { method: "POST", cookie: seller, body: { name: "Contacto temporal" } });
  assert.equal(created.status, 201);
  const url = `/api/leads/${created.data.lead.id}`;

  const refused = await app.request(url, { method: "DELETE", cookie: seller });
  assert.equal(refused.status, 403);
  assert.equal((await app.request(url, { cookie: seller })).status, 200);

  const deleted = await app.request(url, { method: "DELETE", cookie: manager });
  assert.equal(deleted.status, 200);
  assert.deepEqual(deleted.data, { deleted: true });
  assert.equal((await app.request(url, { cookie: manager })).status, 404);
  // Unknown contacts keep answering 404, as before.
  assert.equal((await app.request(url, { method: "DELETE", cookie: manager })).status, 404);
});

const strongPassword = () => randomBytes(18).toString("hex");

test("a user created in the database can sign in, and only active users can", { timeout: 120_000 }, async () => {
  const password = strongPassword();
  app.setUser({ id: "liz", name: "Liz", role: "manager", password });
  const accepted = await app.login(" Liz ", password, "192.0.2.41");
  assert.equal(accepted.status, 200);
  assert.deepEqual(accepted.data.user, { id: "liz", name: "Liz", role: "manager" });
  assert.equal((await app.request("/api/leads", { cookie: cookieOf(accepted) })).status, 200);
  assert.equal((await app.login("liz", `${password}x`, "192.0.2.41")).status, 401);
});

test("an unknown user and an inactive user get exactly the same 401", { timeout: 120_000 }, async () => {
  const password = strongPassword();
  app.setUser({ id: "retirado", name: "Retirado", role: "seller", password, active: false });
  const inactive = await app.login("retirado", password, "192.0.2.51");
  const unknown = await app.login("nadie", password, "192.0.2.52");
  const wrongPassword = await app.login("pelos", "incorrecto", "192.0.2.53");
  assert.equal(inactive.status, 401);
  assert.equal(unknown.status, 401);
  assert.deepEqual(inactive.data, unknown.data);
  assert.deepEqual(wrongPassword.data, unknown.data);
  assert.equal(inactive.setCookie, null);
});

test("deactivating a user kills their sessions for good", { timeout: 120_000 }, async () => {
  const password = strongPassword();
  app.setUser({ id: "temporal", name: "Temporal", role: "seller", password });
  const cookie = cookieOf(await app.login("temporal", password, "192.0.2.61"));
  assert.equal((await app.request("/api/leads", { cookie })).status, 200);

  app.setUser({ id: "temporal", active: false });
  assert.equal((await app.request("/api/session", { cookie })).data.user, null);
  assert.equal((await app.request("/api/leads", { cookie })).status, 401);

  // Reactivating the profile must not bring the old cookie back to life.
  app.setUser({ id: "temporal", active: true });
  assert.equal((await app.request("/api/leads", { cookie })).status, 401);
  assert.equal((await app.login("temporal", password, "192.0.2.61")).status, 200);
});

test("changing a password invalidates the sessions issued with the old one", { timeout: 120_000 }, async () => {
  const oldPassword = strongPassword();
  const newPassword = strongPassword();
  app.setUser({ id: "rotativo", name: "Rotativo", role: "seller", password: oldPassword });
  const cookie = cookieOf(await app.login("rotativo", oldPassword, "192.0.2.71"));
  assert.equal((await app.request("/api/leads", { cookie })).status, 200);

  app.setUser({ id: "rotativo", password: newPassword });
  assert.equal((await app.request("/api/session", { cookie })).data.user, null);
  assert.equal((await app.request("/api/leads", { cookie })).status, 401);
  assert.equal((await app.login("rotativo", oldPassword, "192.0.2.72")).status, 401);
  assert.equal((await app.login("rotativo", newPassword, "192.0.2.73")).status, 200);
});

test("the users endpoint needs a session and returns active users without secrets", { timeout: 120_000 }, async () => {
  const password = strongPassword();
  app.setUser({ id: "visible", name: "Visible", role: "seller", password });
  app.setUser({ id: "oculto", name: "Oculto", role: "seller", password, active: false });
  assert.equal((await app.request("/api/users")).status, 401);

  const cookie = cookieOf(await app.login("visible", password, "192.0.2.81"));
  const response = await app.request("/api/users", { cookie });
  assert.equal(response.status, 200);
  const ids = response.data.users.map((user) => user.id);
  assert.ok(ids.includes("visible") && ids.includes("jhon") && ids.includes("pelos"));
  assert.equal(ids.includes("oculto"), false);
  for (const user of response.data.users) assert.deepEqual(Object.keys(user).sort(), ["id", "name", "role"]);
  assert.deepEqual(response.data.users.find((user) => user.id === "jhon"), { id: "jhon", name: "Jhon", role: "manager" });
  assert.doesNotMatch(JSON.stringify(response.data), /scrypt|password|hash/i);
});

test("an assignee that is not an active user is rejected", { timeout: 120_000 }, async () => {
  const password = strongPassword();
  app.setUser({ id: "baja", name: "Baja", role: "seller", password, active: false });
  const manager = cookieOf(await app.login("jhon", app.passwords.jhon, "192.0.2.91"));

  for (const assignee of ["baja", "nadie", ""]) {
    const created = await app.request("/api/leads", { method: "POST", cookie: manager, body: { name: "Sin dueño", assignee } });
    assert.equal(created.status, 400, `create with assignee "${assignee}"`);
  }
  const lead = (await app.request("/api/leads", { method: "POST", cookie: manager, body: { name: "Contacto válido", assignee: "pelos" } })).data.lead;
  assert.equal(lead.assignee, "pelos");
  const reassigned = await app.request(`/api/leads/${lead.id}`, {
    method: "PATCH", cookie: manager, body: { revision: lead.revision, assignee: "baja" },
  });
  assert.equal(reassigned.status, 400);
  assert.equal((await app.request(`/api/leads/${lead.id}`, { cookie: manager })).data.lead.assignee, "pelos");

  async function upload(query, rows) {
    const response = await fetch(`${app.origin}/api/leads/import?format=csv${query}`, {
      method: "POST", headers: { Origin: app.origin, Cookie: manager }, body: rows,
    });
    return { status: response.status, data: await response.json() };
  }
  const header = "Código;Nombre de la persona;Responsable";
  assert.equal((await upload("&assignee=baja", `${header}\nA1;Persona;`)).status, 400);
  assert.equal((await upload("", `${header}\nA2;Persona;Baja`)).status, 400);
  const valid = await upload("&assignee=pelos", `${header}\nA3;Persona;Pelos`);
  assert.equal(valid.status, 200);
  // Counters come from the active users in the database, and inactive ones are not among them.
  assert.equal(valid.data.assigned.pelos, 1);
  assert.equal(Object.hasOwn(valid.data.assigned, "baja"), false);
  assert.equal(Object.hasOwn(valid.data.assigned, "alejandra"), true);
});
