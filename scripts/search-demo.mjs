const args = process.argv.slice(2);
let mode = "hybrid";
if (args[0] === "--mode") {
  mode = args[1];
  if (!["keyword", "semantic", "hybrid"].includes(mode)) {
    console.error("Use --mode keyword, semantic, or hybrid followed by your search terms.");
    process.exit(2);
  }
  args.splice(0, 2);
}
const response = await fetch(
  "http://127.0.0.1:" + (process.env.PORT ?? 3471) + "/v1/search",
  {
    method: "POST",
    headers: {
      authorization:
        "Bearer " + (process.env.OWNER_TOKEN ?? process.env.DEMO_TOKEN),
      "content-type": "application/json",
    },
    body: JSON.stringify({
      query: args.join(" ") || "bicycle parts",
      mode,
    }),
  },
);
console.log(JSON.stringify(await response.json(), null, 2));
if (!response.ok) process.exitCode = 1;
