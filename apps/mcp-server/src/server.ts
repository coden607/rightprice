import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";
import * as z from "zod/v4";
import {
  allocateCommission,
  parseSearchIntent,
  type RankingPreset
} from "@rightprice/core";
import {
  EbayBrowseConnector,
  MockCommerceConnector,
  searchAllConnectors
} from "@rightprice/connectors";
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pathToFileURL } from "node:url";

function connectors() {
  return [
    new MockCommerceConnector(process.env.ENABLE_DEMO_CONNECTOR === "true" || process.env.NODE_ENV !== "production"),
    new EbayBrowseConnector({
      clientId: process.env.EBAY_CLIENT_ID,
      clientSecret: process.env.EBAY_CLIENT_SECRET,
      marketplaceId: process.env.EBAY_MARKETPLACE_ID,
      campaignId: process.env.EBAY_CAMPAIGN_ID,
      enabled: process.env.ENABLE_EBAY_CONNECTOR === "true"
    })
  ];
}

function json(value: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] };
}

/**
 * Build a fresh MCP server with all RightPrice tools registered.
 *
 * A factory (rather than a single shared instance) is required for the
 * stateless Streamable HTTP transport, which serves each request with its
 * own server instance, and is also used for the local stdio transport.
 */
export function buildServer() {
  const server = new McpServer({ name: "rightprice-commerce", version: "0.1.0" });

  server.registerTool(
    "parse_search_intent",
    {
      description: "Convert a natural-language shopping request into deterministic RightPrice search constraints.",
      inputSchema: z.object({ query: z.string().min(2).max(300) })
    },
    async ({ query }) => json(parseSearchIntent(query))
  );

  server.registerTool(
    "search_offers",
    {
      description: "Search enabled RightPrice commerce connectors and return shopper-first ranked normalized offers.",
      inputSchema: z.object({
        query: z.string().min(2).max(300),
        preset: z.enum(["best_overall", "cheapest", "fastest", "trusted", "cashback", "local"]).default("best_overall")
      })
    },
    async ({ query, preset }) => {
      const intent = parseSearchIntent(query);
      intent.preset = preset as RankingPreset;
      const result = await searchAllConnectors(connectors(), intent, { requestId: randomUUID() });
      return json({
        offers: result.offers.map((offer) => ({
          id: offer.id,
          title: offer.product.title,
          retailer: offer.retailerName,
          payNow: offer.totalBeforeCashback,
          effectiveCost: offer.effectiveCost,
          delivery: offer.delivery,
          score: offer.score,
          reason: offer.rankReason,
          sourceUrl: offer.sourceUrl
        })),
        connectorErrors: result.connectorErrors
      });
    }
  );

  server.registerTool(
    "connector_health",
    {
      description: "Return non-secret health status for configured RightPrice commerce connectors.",
      inputSchema: z.object({})
    },
    async () => json(await Promise.all(connectors().map((connector) => connector.health())))
  );

  server.registerTool(
    "calculate_commission_allocation",
    {
      description: "Calculate a deterministic affiliate commission allocation while enforcing merchant cashback/sub-affiliate permissions.",
      inputSchema: z.object({
        grossCommission: z.number().nonnegative(),
        buyerCashbackRate: z.number().min(0).max(1),
        directReferrerRate: z.number().min(0).max(1),
        secondLevelRate: z.number().min(0).max(1).default(0),
        allowsCashback: z.boolean(),
        allowsSubaffiliate: z.boolean(),
        maxReferralDepth: z.number().int().min(0).max(5).default(0),
        hasBuyer: z.boolean().default(true),
        hasDirectReferrer: z.boolean().default(false),
        hasSecondLevelReferrer: z.boolean().default(false)
      })
    },
    async (input) => json(allocateCommission(
      input.grossCommission,
      {
        buyerCashbackRate: input.buyerCashbackRate,
        directReferrerRate: input.directReferrerRate,
        secondLevelRate: input.secondLevelRate
      },
      {
        allowsCashback: input.allowsCashback,
        allowsSubaffiliate: input.allowsSubaffiliate,
        maxReferralDepth: input.maxReferralDepth
      },
      {
        hasBuyer: input.hasBuyer,
        hasDirectReferrer: input.hasDirectReferrer,
        hasSecondLevelReferrer: input.hasSecondLevelReferrer
      }
    ))
  );

  return server;
}

const mcpHandler = createMcpHandler(buildServer);

/**
 * Web-standard HTTP entry point.
 *
 * - `GET /` and `GET /health` return a small JSON health payload.
 * - `POST /mcp` (and `POST /`, for clients pointed at the bare origin) is
 *   the stateless Streamable HTTP MCP endpoint.
 * - Everything else is a JSON 404, except non-POST `/mcp` requests, which
 *   are handed to the MCP handler so it can answer with its own 405.
 */
export async function fetchHandler(request: Request): Promise<Response> {
  const { pathname } = new URL(request.url);

  if (pathname === "/mcp" || (pathname === "/" && request.method === "POST")) {
    return mcpHandler.fetch(request);
  }

  if ((pathname === "/" || pathname === "/health") && request.method === "GET") {
    return Response.json({
      ok: true,
      service: "rightprice-commerce",
      version: "0.1.0",
      transport: "streamable-http",
      mcpEndpoint: "/mcp"
    });
  }

  return Response.json({ ok: false, error: "not_found" }, { status: 404 });
}

async function nodeHandler(req: IncomingMessage, res: ServerResponse) {
  try {
    const headers = new Headers();
    for (const [name, value] of Object.entries(req.headers)) {
      if (Array.isArray(value)) {
        for (const item of value) headers.append(name, item);
      } else if (value !== undefined) {
        headers.set(name, value);
      }
    }

    const method = req.method ?? "GET";
    const init: RequestInit & { duplex?: string } = { method, headers };
    if (method !== "GET" && method !== "HEAD") {
      init.body = Readable.toWeb(req) as BodyInit;
      init.duplex = "half";
    }

    const host = req.headers.host ?? "localhost";
    const request = new Request(`http://${host}${req.url ?? "/"}`, init);
    const response = await fetchHandler(request);

    res.writeHead(response.status, Object.fromEntries(response.headers.entries()));
    if (response.body) {
      Readable.fromWeb(
        response.body as Parameters<typeof Readable.fromWeb>[0]
      ).pipe(res);
    } else {
      res.end();
    }
  } catch (error) {
    console.error("RightPrice MCP HTTP handler failed", error);
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
    }
    res.end(JSON.stringify({ ok: false, error: "internal_error" }));
  }
}

/**
 * Default export for Vercel's Node.js framework preset, which uses
 * `src/server.ts` as the root entrypoint and requires the default export
 * to be a function or a server. The server is exported without calling
 * `listen()`; Vercel invokes it per request. Previously this module
 * exported nothing and unconditionally connected a stdio transport, so
 * every production request failed with FUNCTION_INVOCATION_FAILED (500).
 */
const httpServer = createServer((req, res) => {
  void nodeHandler(req, res);
});

export default httpServer;

async function main() {
  if (process.env.MCP_TRANSPORT === "http") {
    const port = Number(process.env.PORT ?? 3000);
    httpServer.listen(port, () => {
      console.error(`RightPrice MCP server listening on http://localhost:${port}/mcp`);
    });
    return;
  }

  const transport = new StdioServerTransport();
  await buildServer().connect(transport);
}

// Only start a transport when this file is run directly (local stdio, or
// local HTTP with MCP_TRANSPORT=http). When Vercel imports the module it
// must only see the exported server, never a stdio connection.
const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun && !process.env.VERCEL) {
  main().catch((error) => {
    console.error("RightPrice MCP server failed", error);
    process.exitCode = 1;
  });
}
