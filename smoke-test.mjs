import { spawn } from "node:child_process";

const child = spawn(process.execPath, ["server.mjs"], { cwd: new URL(".", import.meta.url), stdio: ["pipe", "pipe", "inherit"] });
let output = "";
child.stdout.setEncoding("utf8");
child.stdout.on("data", (chunk) => {
  output += chunk;
  if (output.split("\n").filter(Boolean).length >= 2) child.kill();
});
child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} })}\n`);
child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })}\n`);
child.on("exit", () => {
  const messages = output.trim().split("\n").map(JSON.parse);
  if (messages[0]?.result?.serverInfo?.name !== "clearon-editorial-pipeline-mcp") process.exit(1);
  if (!messages[1]?.result?.tools?.some((tool) => tool.name === "export_wordpress_payload")) process.exit(1);
  process.stdout.write(`Smoke test passed: ${messages[1].result.tools.length} tools exposed.\n`);
});
