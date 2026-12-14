import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import path from "node:path";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const require = createRequire(path.join(repoRoot, "apps/server/package.json"));
const { chromium } = require("playwright-core");

const [url, username, password] = process.argv.slice(2);
const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ ignoreHTTPSErrors: true });
await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
await page.fill("#username", username);
await page.fill("#password", password);
await page.click("#kc-login");
await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
const authorize = page.getByRole("button", { name: /^authorize$/i });
if ((await authorize.count()) > 0) {
  await authorize.first().click();
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
}
const text = (await page.locator("body").innerText()).replace(/\s+/g, " ").trim();
console.log(text.slice(0, 500));
await browser.close();
