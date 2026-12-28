import assert from "node:assert/strict";
import { test } from "node:test";
import { Hail } from "../src/hail.ts";
import type { FetchLike } from "../src/http.ts";
import { PayPal } from "../src/paypal.ts";

const sleep = async () => {};
const paypal = (address: string) => () => new PayPal({ clientId: "a", clientSecret: "b", fetch, sleep, address });

test("any PayPal address but the sandbox is refused", () => {
  for (const a of ["https://api-m.paypal.com", "https://api-m.sandbox.paypal.com.example.com", "http://api-m.sandbox.paypal.com"]) assert.throws(paypal(a), /Refusing/);
  assert.doesNotThrow(paypal("https://api-m.sandbox.paypal.com"));
});

test("the Hail key goes only to Hail's own origin, and redirects aren't followed", async () => {
  const seen: Array<{ url: string; init?: RequestInit }> = [];
  const fake: FetchLike = async (url, init) => (seen.push({ url, init }), Response.json({}));
  const hail = new Hail({ address: "https://hail.example.com", apiKey: "hail_sk_test", fetch: fake, sleep });
  for (const other of ["https://evil.example.net/photo", "//evil.example.net/photo", "http://hail.example.com/api"]) await assert.rejects(hail.request("x", "GET", other), /Refusing to send the Hail key/);
  assert.equal(seen.length, 0);
  await hail.get("bty_1");
  assert.equal(new URL(seen[0].url).origin, "https://hail.example.com");
  assert.equal(seen[0].init?.redirect, "error");
});

test("the Hail key is never sent over plain http, except to localhost", () => {
  const at = (address: string) => () => new Hail({ address, apiKey: "k", fetch, sleep });
  assert.throws(at("http://hail.example.com"), /https/);
  assert.doesNotThrow(at("http://localhost:3000"));
});
