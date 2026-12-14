import { scenario } from "slicetest/browser";

scenario("the page shows an error and the scenario waits for a poll that never appears", async ({ page, stub }) => {
  stub("slack").on("POST", "/hook").reply(500, "down");
  await page.goto("/");
  await page.getByLabel("Title").fill("Tea?");
  await page.getByRole("button", { name: "Create" }).click();
  await page.getByText("Something went wrong").waitFor();
  await page.getByRole("listitem").filter({ hasText: "Tea?" }).waitFor({ timeout: 300 });
});

for (const name of ["作成", "更新"]) {
  scenario(name, async ({ page }) => {
    await page.goto("/");
    throw new Error("fixture assertion failed");
  });
}
