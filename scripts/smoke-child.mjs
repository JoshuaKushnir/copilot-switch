// Manual smoke helper: behaves like a Copilot client that rejects the seeded bad token.
const token = process.env.GH_TOKEN || "";
if (token.startsWith("ghp_invalid")) {
  console.error("HTTP 429 rate limit: quota exceeded for chat");
  process.exit(1);
}
console.log(`ok as ${process.env.COPILOT_SWITCH_ACCOUNT}`);
