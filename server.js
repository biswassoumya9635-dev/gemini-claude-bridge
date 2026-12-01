import express from "express";
import { timingSafeEqual } from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = Number(process.env.PORT || 3000);
const ACCESS_TOKEN = process.env.MCP_ACCESS_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.8-flash";

if (!ACCESS_TOKEN || !GEMINI_API_KEY) {
  console.error("Missing GEMINI_API_KEY or MCP_ACCESS_TOKEN environment variable.");
  process.exit(1);
}

const app = express();
app.use(express.json({ limit: "1mb" }));

app.get("/", (_req, res) => {
  res.status(200).json({
    service: "Gemini-Claude MCP Bridge",
    status: "running",
    endpoint: "/mcp"
  });
});

function checkAccess(req, res, next) {
  const auth = req.header("authorization") || "";
  const supplied = auth.startsWith("Bearer ") ? auth.slice(7) : "";
  const suppliedBuffer = Buffer.from(supplied);
  const expectedBuffer = Buffer.from(ACCESS_TOKEN);

  if (
    suppliedBuffer.length !== expectedBuffer.length ||
    !timingSafeEqual(suppliedBuffer, expectedBuffer)
  ) {
    return res.status(401).json({ error: "Unauthorized" });
  }
  next();
}

function createServer() {
  const server = new McpServer({
    name: "gemini-claude-bridge",
    version: "1.0.0"
  });

  server.registerTool(
    "ask_gemini",
    {
      title: "Ask Gemini",
      description:
        "Send a question or task to Google's Gemini model and return its answer. Use this when a second opinion, alternative analysis, or Gemini-specific response is requested.",
      inputSchema: {
        prompt: z.string().min(1).max(20000).describe("The question or task to send to Gemini")
      }
    },
    async ({ prompt }) => {
      try {
        const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY });
        const result = await ai.interactions.create({
          model: GEMINI_MODEL,
          input: prompt
        });

        const answer =
          result.output_text ||
          (result.output ? JSON.stringify(result.output) : "Gemini returned an empty response.");

        return { content: [{ type: "text", text: answer }] };
      } catch (error) {
        console.error("Gemini request failed:", error?.message || error);
        return {
          isError: true,
          content: [{ type: "text", text: "Gemini request failed. Check the server logs, API key, model access, and Gemini API usage limits." }]
        };
      }
    }
  );

  return server;
}

app.post("/mcp", checkAccess, async (req, res) => {
  const server = createServer();
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined
  });

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (error) {
    console.error("MCP request failed:", error?.message || error);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: { code: -32603, message: "Internal server error" },
        id: null
      });
    }
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
});

app.all("/mcp", checkAccess, (_req, res) => {
  res.status(405).json({ error: "Use POST for this stateless MCP endpoint." });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`Gemini-Claude MCP bridge listening on port ${PORT}`);
});