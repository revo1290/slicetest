import { expect, test } from "vitest";
import { lookupHost } from "../../src/network/host-routing.js";

test("*.domain covers every subdomain but not the domain; exact names win", () => {
  const map = new Map([["*.connpass.com", "groups"], ["connpass.com", "site"], ["api.connpass.com", "api"]]);

  expect(lookupHost(map, "findy.connpass.com")).toBe("groups");
  expect(lookupHost(map, "a.b.Connpass.com")).toBe("groups");
  expect(lookupHost(map, "connpass.com")).toBe("site");
  expect(lookupHost(map, "api.connpass.com")).toBe("api");
  expect(lookupHost(map, "connpass.com.evil.test")).toBeUndefined();
  expect(lookupHost(new Map([["*.connpass.com", 1]]), "connpass.com")).toBeUndefined();
});
