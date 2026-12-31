import { test } from "node:test";
import assert from "node:assert/strict";
import { isPrivateAddress } from "../server/features/agent/safefetch.ts";

test("IPv6 forms that embed a private IPv4 address are private", () => {
  for (const ip of [
    "::ffff:127.0.0.1", // IPv4-mapped
    "::ffff:7f00:1",
    "[::ffff:10.0.0.1]",
    "::ffff:0:127.0.0.1", // IPv4-translated
    "::ffff:0:7f00:1",
    "[::ffff:0:127.0.0.1]",
    "[::ffff:0:7f00:1]",
    "0:0:0:0:ffff:0:a9fe:a9fe", // translated 169.254.169.254
    "::FFFF:0:C0A8:1", // translated 192.168.0.1, upper case
    "64:ff9b::7f00:1", // NAT64 well-known prefix
    "64:ff9b::127.0.0.1",
    "::127.0.0.1", // IPv4-compatible
    "::1",
    "::",
    "2002:7f00:1::", // 6to4 of 127.0.0.1
    "2002:a00:1::1", // 6to4 of 10.0.0.1
  ]) assert.equal(isPrivateAddress(ip), true, ip);
});

test("Local-use NAT64 and Teredo prefixes are private", () => {
  for (const ip of ["64:ff9b:1::7f00:1", "64:ff9b:1::101:101", "64:ff9b:1:ffff::1", "2001::1", "2001:0:4136:e378:8000:63bf:3fff:fdd2"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("Other private and special addresses stay private", () => {
  for (const ip of ["127.0.0.1", "10.1.2.3", "169.254.169.254", "fe80::1", "fc00::1", "ff02::1", "2001:db8::1", "not-an-ip"]) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
});

test("Public addresses stay allowed, also when embedded", () => {
  for (const ip of [
    "1.1.1.1",
    "8.8.8.8",
    "2606:4700:4700::1111",
    "[2a00:1450:4001::200e]",
    "::ffff:1.1.1.1",
    "::ffff:0:1.1.1.1",
    "::ffff:0:808:808",
    "64:ff9b::808:808",
    "2002:808:808::1", // 6to4 of 8.8.8.8
    "2001:4860:4860::8888", // outside Teredo's 2001::/32
  ]) assert.equal(isPrivateAddress(ip), false, ip);
});
