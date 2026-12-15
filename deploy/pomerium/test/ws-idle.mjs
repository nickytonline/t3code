import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeTls from "node:tls";

const ca = NodeFS.readFileSync(process.argv[2]);
const cookie = process.argv[3];
const minutes = Number(process.argv[4] ?? "10");
const started = Date.now();
const key = NodeCrypto.randomBytes(16).toString("base64");
const socket = NodeTls.connect({
  host: "127.0.0.1",
  port: 443,
  servername: "t3.localhost.pomerium.io",
  ca,
});

const log = (message) => {
  const elapsed = ((Date.now() - started) / 1000).toFixed(1);
  console.log(`${elapsed}s ${message}`);
};

socket.on("secureConnect", () => {
  socket.write(
    [
      "GET /ws?orchestrationProtocol=2 HTTP/1.1",
      "Host: t3.localhost.pomerium.io",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Key: ${key}`,
      "Sec-WebSocket-Version: 13",
      `Cookie: ${cookie}`,
      "",
      "",
    ].join("\r\n"),
  );
});

let upgraded = false;
let buf = "";
socket.on("data", (chunk) => {
  if (upgraded) return;
  buf += chunk.toString("utf8");
  if (!buf.includes("\r\n\r\n")) return;
  const status = buf.split("\r\n", 1)[0] ?? "";
  upgraded = status.includes("101");
  log(upgraded ? `upgraded ${status}` : `rejected ${status}`);
  if (!upgraded) socket.end();
});
socket.on("close", () => {
  log("closed");
  process.exit(upgraded ? 0 : 1);
});
socket.on("error", (error) => {
  log(`error ${error.message}`);
  process.exit(1);
});
setTimeout(
  () => {
    log(`still open after ${minutes} minutes`);
    socket.end();
  },
  minutes * 60 * 1000,
);
