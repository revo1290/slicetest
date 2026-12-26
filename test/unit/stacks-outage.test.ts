import { expect, test } from "vitest";
// @ts-expect-error a plain script with no declarations
import { registryOutage } from "../stacks/outage.mjs";

test.each([
  ["Gradle", "   > Received status code 429 from server: Too Many Requests"],
  ["Maven", "Could not transfer artifact a:b:pom:1 from/to central: status code: 503, reason phrase: Service Unavailable (503)"],
  ["npm", "npm error code E429"],
  ["pip", "ERROR: HTTP error 503 while getting https://files.pythonhosted.org/x.whl (Service Unavailable)"],
])("%s refused by its registry is an outage", (_, line) => {
  expect(registryOutage(`BUILD FAILED\n${line}\nmore`)).toBe(line.trim());
});

test.each([
  ["a package that doesn't exist", "npm error code E404"],
  ["a version that doesn't resolve", "Could not find org.springframework.boot:spring-boot:99.0.0."],
  ["a scenario's own 503", "Error: expected GET /items to respond 201, got 503"],
  ["an app that answered 429", "expected POST /votes to respond 200, got 429"],
])("%s is a failure of the stack", (_, line) => {
  expect(registryOutage(line)).toBeUndefined();
});
