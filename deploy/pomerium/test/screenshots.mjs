import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

const repoRoot = NodePath.resolve(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "../../..",
);
const require = NodeModule.createRequire(NodePath.join(repoRoot, "apps/server/package.json"));
const { chromium } = require("playwright-core");
const outDir = NodePath.join(repoRoot, "deploy/pomerium/test/artifacts");

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({
  ignoreHTTPSErrors: true,
  viewport: { width: 1280, height: 800 },
});

await page.goto("https://t3.localhost.pomerium.io/", { waitUntil: "domcontentloaded" });
await page.screenshot({ path: NodePath.join(outDir, "01-keycloak-login.png") });

async function signIn(username, password) {
  await page.fill("#username", username);
  await page.fill("#password", password);
  await page.click("#kc-login");
  await page.waitForLoadState("networkidle", { timeout: 20000 }).catch(() => {});
}

await signIn("dev", "dev-test-password");
await page
  .getByText(/work on|New thread|Threads/i)
  .first()
  .waitFor({ timeout: 20000 })
  .catch(() => {});
await page.waitForTimeout(2000);
await page.screenshot({ path: NodePath.join(outDir, "02-dev-through-pomerium.png") });

await page.context().clearCookies();
await page.goto("https://t3.localhost.pomerium.io/", { waitUntil: "domcontentloaded" });
await signIn("outsider", "outsider-test-password");
await page.screenshot({ path: NodePath.join(outDir, "03-outsider-denied.png") });
console.log("screenshots", outDir);
await browser.close();
