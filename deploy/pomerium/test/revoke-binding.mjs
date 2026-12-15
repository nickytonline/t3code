import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);
const require = NodeModule.createRequire(NodePath.join(repoRoot, "apps/server/package.json"));
const { chromium } = require("playwright-core");

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ ignoreHTTPSErrors: true });
await page.goto("https://authenticate.localhost.pomerium.io/.pomerium/session_binding_info", {
  waitUntil: "domcontentloaded",
  timeout: 30000,
});
await page.fill("#username", "dev");
await page.fill("#password", "dev-test-password");
await page.click("#kc-login");
await page.waitForTimeout(3000);
const before = await page.locator("body").innerText();
process.stdout.write(`before:\n${before.slice(0, 1200)}\n`);
const revoke = page.getByRole("button", { name: /revoke/i });
const count = await revoke.count();
process.stdout.write(`revoke_buttons=${count}\n`);
if (count > 0) {
  await revoke.first().click();
  await page.waitForTimeout(1500);
  process.stdout.write(`after:\n${(await page.locator("body").innerText()).slice(0, 800)}\n`);
}
await browser.close();
