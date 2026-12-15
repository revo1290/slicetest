import { expect, test } from "vitest";
import { lookupHost, summarizeHosts } from "../../src/network/host-routing.js";

test("*.domain covers every subdomain but not the domain; exact names win", () => {
  const map = new Map([["*.connpass.com", "groups"], ["connpass.com", "site"], ["api.connpass.com", "api"]]);

  expect(lookupHost(map, "findy.connpass.com")).toBe("groups");
  expect(lookupHost(map, "a.b.Connpass.com")).toBe("groups");
  expect(lookupHost(map, "connpass.com")).toBe("site");
  expect(lookupHost(map, "api.connpass.com")).toBe("api");
  expect(lookupHost(map, "connpass.com.evil.test")).toBeUndefined();
  expect(lookupHost(new Map([["*.connpass.com", 1]]), "connpass.com")).toBeUndefined();
});

test("many subdomains of one domain are listed as the pattern that covers them", () => {
  const teams = ["a", "b", "c", "d", "e"].map((t) => `${t}.connpass.com`);
  expect(summarizeHosts(["connpass.com", ...teams, "api.lu.ma"])).toEqual(["connpass.com", "*.connpass.com (5 hosts: a.connpass.com, b.connpass.com, c.connpass.com, …)", "api.lu.ma"]);
});

test("a few hosts, and hosts that only share a public suffix, are listed one by one", () => {
  const few = ["a.example.com", "b.example.com", "c.example.com"];
  expect(summarizeHosts(few)).toEqual(few);
  const suffix = ["a.co.jp", "b.co.jp", "c.co.jp", "d.co.jp"];
  expect(summarizeHosts(suffix)).toEqual(suffix);
});

test("addresses and hosts with a reason are listed as they are", () => {
  const addresses = ["1.0.0.1", "2.0.0.1", "3.0.0.1", "4.0.0.1"];
  expect(summarizeHosts(addresses)).toEqual(addresses);
  const failed = ["a", "b", "c", "d"].map((t) => `${t}.example.com (not reached: can't connect to ${t}.example.com:443)`);
  expect(summarizeHosts(failed)).toEqual(failed);
});
