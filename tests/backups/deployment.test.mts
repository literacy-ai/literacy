import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { loginPolicy } from "../../server/login.ts";
import { supportedSchema } from "../../server/schemaVersions.ts";

const local = "http://localhost:18370";
const compose = {LITERACY_CONTAINER:"true",LITERACY_BIND:"127.0.0.1"};

test("local sign-in requires a loopback listener or local Compose port", () => {
  assert.equal(loginPolicy(local, {}).address, "127.0.0.1");
  assert.equal(loginPolicy(local,compose).devLoginEnabled,true);
  assert.equal(loginPolicy(local,compose).address,undefined);
  for (const url of ["https://team.example.org","invalid","http://localhost.example.org"]) {
    assert.equal(loginPolicy(url,compose).devLoginEnabled,false);
  }
  for (const LITERACY_BIND of ["0.0.0.0","10.0.0.1","::",undefined]) {
    assert.equal(loginPolicy(local,{...compose,LITERACY_BIND}).devLoginEnabled,false);
  }
});

test("a provider, incomplete credentials, opt-out and demo never default to local sign-in", () => {
  for(const env of [{DEV_LOGIN:"false"}, {DEMO_MODE:"true"},
    {OIDC_ISSUER:"https://id.example.org"}, {OIDC_CLIENT_ID:"client"}, {OIDC_CLIENT_SECRET:"key"}, {OIDC_PROVIDER_NAME:"SSO"}]) {
    assert.equal(loginPolicy(local,{...compose,...env}).devLoginEnabled,false);
  }
  const lan = {DEV_LOGIN:"true",LITERACY_CONTAINER:"true"};
  assert.equal(loginPolicy(local,lan).devLoginEnabled,false);
  assert.equal(loginPolicy(local,{DEV_LOGIN:"true"}).address,"127.0.0.1");
  assert.equal(loginPolicy(local,{...lan,OIDC_CLIENT_ID:"id",OIDC_CLIENT_SECRET:"key"}).devLoginEnabled,false);
  assert.equal(loginPolicy(local,{...lan,DEMO_MODE:"true"}).devLoginEnabled,false);
});

test("OIDC requires valid settings and a hosted access policy", () => {
  const provider = {
    OIDC_ISSUER: "https://id.example.org/realms/internal", OIDC_CLIENT_ID: "test", OIDC_CLIENT_SECRET: "fixture",
  };
  const check = (options: Record<string, string>) =>
    spawnSync(process.execPath, ["--import", "tsx", "--eval", "import('./server/accessPolicy.ts')"], {
      env: {
        PUBLIC_URL: "https://notes.example.org", ...provider,
        ...options,
      },
      encoding: "utf8",
      timeout: 10000,
    });
  const list = { ALLOWED_EMAILS: "me@example.org" };
  const noCredentials = { OIDC_ISSUER: "", OIDC_CLIENT_ID: "", OIDC_CLIENT_SECRET: "" };
  assert.match(check({ ...list, OIDC_CLIENT_SECRET: "", PUBLIC_URL: local }).stderr, /Set both OIDC/);
  for (const OIDC_ISSUER of ["", "bad", "https://user@id.example.org", "http://id.example.org", "http://localhost:8080",
    "https://id.example.org?unexpected", "https://id.example.org/.well-known/openid-configuration"]) {
    assert.match(check({ ...list, OIDC_ISSUER }).stderr, /Set OIDC_ISSUER/);
  }
  assert.equal(check({ PUBLIC_URL: local, OIDC_ISSUER: "http://localhost:8080/realms/local" }).status, 0);
  assert.match(check({ OIDC_CLIENT_ID: "", PUBLIC_URL: local }).stderr, /Set both OIDC_CLIENT_ID/);
  assert.match(check({ OIDC_CLIENT_SECRET: "  ", ...list }).stderr, /without whitespace/);
  assert.match(check({ ...noCredentials, PUBLIC_URL: local, DEV_LOGIN: "false" }).stderr, /No sign-in method enabled/);
  assert.match(check({ ...noCredentials, PUBLIC_URL: local, ...compose, LITERACY_BIND: "0.0.0.0" }).stderr, /No sign-in method enabled/);
  assert.equal(check({ ...noCredentials, PUBLIC_URL: local, ...compose }).status, 0);
  assert.equal(check({ ...noCredentials, DEMO_MODE: "true" }).status, 0);
  assert.match(check({}).stderr, /Configure ALLOWED_EMAILS/);
  assert.match(check({ ALLOW_EXTERNAL_INVITES: "true" }).stderr, /Configure ALLOWED_EMAILS/);
  assert.match(check({ ALLOWED_EMAILS: ", ," }).stderr, /comma-separated/);
  assert.match(check({ ...list, PUBLIC_URL: "http://notes.example.org" }).stderr, /requires an HTTPS/);
  assert.match(check({ ...list, PUBLIC_URL: "https://notes.example.org/another" }).stderr, /origin without/);
  assert.equal(check(list).status, 0);
  assert.equal(check({ ALLOW_OPEN_SIGNUP: "true" }).status, 0);
});

test("known migrations are accepted; future or unrecognized migration names are refused", () => {
  assert.equal(supportedSchema([]),true);
  assert.equal(supportedSchema(["0001_init"]),true);
  assert.equal(supportedSchema(["0001_init","9999_future"]),false);
  assert.equal(supportedSchema(["0001_different_migration"]),false);
});
