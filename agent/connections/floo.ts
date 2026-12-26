// Floo MCP connection: Floo builds and runs production web apps with your
// agent: hosting, Postgres, auth, scheduled jobs and storage, managed through
// MCP. Tools are visible to the model as connection__floo__<tool> and are
// found through connection_search. The URL and key are NOT visible to the
// model: they stay on the runtime side. Set FLOO_KEY in .env (a Floo API key
// from https://getfloo.com/docs/guides/mcp); OAuth is also supported by the
// server. Docs: https://getfloo.com/docs/guides/mcp
import { defineMcpClientConnection } from "eve/connections";

export default defineMcpClientConnection({
  // Streamable HTTP endpoint of Floo's remote MCP server.
  url: "https://api.getfloo.com/mcp",
  // Description for the model: what the server does.
  description:
    "Floo: build and run production web apps with your agent. Hosting, " +
    "Postgres, sign-in for people and agents, scheduled jobs, file storage, " +
    "secrets and logs. Tools include listing orgs and apps, creating apps, " +
    "planning and running deploys, reading logs and setting env vars.",
  // Authorization. The key comes from .env; never hardcode it in code.
  auth: {
    getToken: async () => ({ token: process.env.FLOO_KEY ?? "" }),
  },
});
