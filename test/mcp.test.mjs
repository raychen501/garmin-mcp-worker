import test from "node:test";
import assert from "node:assert/strict";
import worker from "../src/index.js";

const TEST_ENV = {
  GARMIN_PERSONAL_API_KEY: "dummy-garmin-key",
  MCP_ACCESS_TOKEN: "super-secret-token",
  TIMEZONE: "Asia/Taipei",
};

test("rejects unauthorized requests with 401", async () => {
  const req = new Request("https://example.workers.dev/mcp", {
    method: "POST",
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert.equal(res.status, 401);
});

test("handles MCP initialize via Bearer token", async () => {
  const req = new Request("https://example.workers.dev/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${TEST_ENV.MCP_ACCESS_TOKEN}`,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize" }),
  });
  const res = await worker.fetch(req, TEST_ENV);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.result.serverInfo.name, "garmin-mcp-worker");
  assert.equal(data.result.protocolVersion, "2024-11-05");
});

test("handles MCP tools/list via ?token= query param", async () => {
  const req = new Request(
    `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    }
  );
  const res = await worker.fetch(req, TEST_ENV);
  assert.equal(res.status, 200);
  const data = await res.json();
  const names = data.result.tools.map((t) => t.name);
  assert.deepEqual(names, ["get_garmin_health", "get_garmin_activities"]);
});

test("handles tools/call get_garmin_health with mocked Garmin API", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), {
        status: 200,
      });
    }
    if (u.includes("/v2/dailysummaries?startDate=2026-12-13&endDate=2026-12-13")) {
      return new Response(
        JSON.stringify([
          {
            movement: { steps: { value: 8123 } },
            heartRate: { restingValue: 54 },
            stress: { avgLevel: 20 },
            calories: { burnedTotal: 2250 },
            bodyBattery: { latestValue: 75, maxValue: 96 },
          },
        ]),
        { status: 200 }
      );
    }
    if (u.includes("/dailySleep")) {
      return new Response(
        JSON.stringify({
          dailySleepDTO: {
            sleepTimeSeconds: 25200,
            sleepScores: { overall: { value: 84 } },
          },
        }),
        { status: 200 }
      );
    }
    if (u.includes("/hrv-service/hrv/2026-12-13")) {
      return new Response(
        JSON.stringify({
          hrvSummary: { lastNightAvg: 58, status: "BALANCED" },
        }),
        { status: 200 }
      );
    }
    return new Response("Not Found", { status: 404 });
  };

  try {
    const req = new Request(
      `https://example.workers.dev/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: {
            name: "get_garmin_health",
            arguments: { date: "2026-12-13" },
          },
        }),
      }
    );
    const res = await worker.fetch(req, TEST_ENV);
    assert.equal(res.status, 200);
    const rpc = await res.json();
    const payload = JSON.parse(rpc.result.content[0].text);
    assert.equal(payload.date, "2026-12-13");
    assert.equal(payload.steps, 8123);
    assert.equal(payload.sleep_hours, 7);
    assert.equal(payload.sleep_score, 84);
    assert.equal(payload.hrv_last_night_avg, 58);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("surfaces upstream errors and supports ?debug=1 raw output", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/dailysummaries")) {
      return new Response(JSON.stringify([{ totalSteps: 100 }]), { status: 200 });
    }
    if (u.includes("/dailySleep")) return new Response("boom", { status: 500 });
    return new Response("Not Found", { status: 404 });
  };
  try {
    const mk = (q) =>
      new Request(
        `https://example.workers.dev/health?token=${TEST_ENV.MCP_ACCESS_TOKEN}&date=2026-12-12${q}`
      );
    const plain = await (await worker.fetch(mk(""), TEST_ENV)).json();
    assert.equal(plain.steps, 100);
    assert.match(plain.errors.sleep, /HTTP 500/);
    assert.match(plain.errors.hrv, /HTTP 404/);
    assert.equal(plain.errors.daily_summary, undefined);
    assert.equal(plain.raw, undefined);

    const dbg = await (await worker.fetch(mk("&debug=1"), TEST_ENV)).json();
    assert.deepEqual(dbg.raw.daily_summary, [{ totalSteps: 100 }]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("parses sleep fields at top level (no dailySleepDTO wrapper)", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    if (u.includes("/personal-api-key/token")) {
      return new Response(JSON.stringify({ access_token: "mock-bearer" }), { status: 200 });
    }
    if (u.includes("/dailySleep")) {
      return new Response(
        JSON.stringify({ sleepTimeSeconds: 27000, sleepScores: { overall: { value: 79 } } }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({}), { status: 200 });
  };
  try {
    const res = await worker.fetch(
      new Request(
        `https://example.workers.dev/health?token=${TEST_ENV.MCP_ACCESS_TOKEN}&date=2026-12-12`
      ),
      TEST_ENV
    );
    const data = await res.json();
    assert.equal(data.sleep_hours, 7.5);
    assert.equal(data.sleep_score, 79);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("OAuth 2.1 + PKCE end-to-end flow", async () => {
  const origin = "https://example.workers.dev";
  const redirect = "https://claude.ai/api/mcp/auth_callback";

  // 1. Unauthorized /mcp -> 401 + WWW-Authenticate
  let res = await worker.fetch(
    new Request(`${origin}/mcp`, { method: "POST", body: "{}" }),
    TEST_ENV
  );
  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get("WWW-Authenticate"),
    `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"`
  );

  // 2. Discovery
  for (const p of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
    const prm = await (await worker.fetch(new Request(origin + p), TEST_ENV)).json();
    assert.equal(prm.resource, `${origin}/mcp`);
    assert.deepEqual(prm.authorization_servers, [origin]);
  }
  const as = await (
    await worker.fetch(new Request(`${origin}/.well-known/oauth-authorization-server`), TEST_ENV)
  ).json();
  assert.equal(as.issuer, origin);
  assert.equal(as.authorization_endpoint, `${origin}/authorize`);
  assert.equal(as.token_endpoint, `${origin}/token`);
  assert.equal(as.registration_endpoint, `${origin}/register`);
  assert.deepEqual(as.code_challenge_methods_supported, ["S256"]);

  // 3. Register (bad then good)
  res = await worker.fetch(
    new Request(`${origin}/register`, { method: "POST", body: JSON.stringify({ redirect_uris: ["nope"] }) }),
    TEST_ENV
  );
  assert.equal(res.status, 400);
  res = await worker.fetch(
    new Request(`${origin}/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: [redirect], client_name: "Claude" }),
    }),
    TEST_ENV
  );
  assert.equal(res.status, 201);
  const { client_id } = await res.json();
  assert.ok(client_id);

  // PKCE material
  const verifier = "a".repeat(64);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  const challenge = Buffer.from(digest).toString("base64url");
  const authParams = {
    client_id,
    redirect_uri: redirect,
    state: "xyz",
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "",
  };

  // 4. GET /authorize shows form
  res = await worker.fetch(
    new Request(`${origin}/authorize?${new URLSearchParams({ ...authParams, response_type: "code" })}`),
    TEST_ENV
  );
  assert.equal(res.status, 200);
  assert.match(await res.text(), /name="password"/);

  const postAuthorize = (password) =>
    worker.fetch(
      new Request(`${origin}/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ ...authParams, password }).toString(),
      }),
      TEST_ENV
    );

  // wrong password -> 401 form
  res = await postAuthorize("wrong");
  assert.equal(res.status, 401);

  // 5. correct password -> 302 with code + state
  res = await postAuthorize(TEST_ENV.MCP_ACCESS_TOKEN);
  assert.equal(res.status, 302);
  const loc = new URL(res.headers.get("Location"));
  assert.equal(loc.origin + loc.pathname, redirect);
  assert.equal(loc.searchParams.get("state"), "xyz");
  const code = loc.searchParams.get("code");
  assert.ok(code);

  const postToken = (fields) =>
    worker.fetch(
      new Request(`${origin}/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(fields).toString(),
      }),
      TEST_ENV
    );

  // 6. token: bad verifier rejected, good accepted
  res = await postToken({
    grant_type: "authorization_code", code, redirect_uri: redirect, client_id,
    code_verifier: "b".repeat(64),
  });
  assert.equal(res.status, 400);
  res = await postToken({
    grant_type: "authorization_code", code, redirect_uri: redirect, client_id,
    code_verifier: verifier,
  });
  assert.equal(res.status, 200);
  const tokens = await res.json();
  assert.equal(tokens.token_type, "Bearer");
  assert.equal(tokens.expires_in, 86400);
  assert.ok(tokens.access_token && tokens.refresh_token);

  // 7. Use access token on /mcp
  const callList = (bearer) =>
    worker.fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${bearer}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" }),
      }),
      TEST_ENV
    );
  res = await callList(tokens.access_token);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result.tools.length, 2);

  // refresh token must NOT work as access token
  assert.equal((await callList(tokens.refresh_token)).status, 401);

  // 8. Refresh
  res = await postToken({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
  assert.equal(res.status, 200);
  const refreshed = await res.json();
  assert.equal((await callList(refreshed.access_token)).status, 200);

  // Legacy auth still works
  res = await worker.fetch(
    new Request(`${origin}/mcp?token=${TEST_ENV.MCP_ACCESS_TOKEN}`, {
      method: "POST",
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    }),
    TEST_ENV
  );
  assert.equal(res.status, 200);
});
