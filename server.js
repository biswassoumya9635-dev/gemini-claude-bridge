import express from "express";
import { timingSafeEqual } from "node:crypto";
import { GoogleGenAI } from "@google/genai";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = Number(process.env.PORT || 3000);
const ACCESS_TOKEN = process.env.MCP_ACCESS_TOKEN;
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;

const GEMINI_MODEL =
  process.env.GEMINI_MODEL || "gemini-3.8-flash";

const GEMINI_IMAGE_MODEL =
  process.env.GEMINI_IMAGE_MODEL || "gemini-3.1-flash-image";

if (!ACCESS_TOKEN || !GEMINI_API_KEY) {
  console.error("Missing GEMINI_API_KEY or MCP_ACCESS_TOKEN.");
  process.exit(1);
}

const ai = new GoogleGenAI({
  apiKey: GEMINI_API_KEY
});

const app = express();
app.use(express.json({ limit: "20mb" }));

app.get("/", (_req, res) => {
  res.status(200).json({
    service: "Gemini-Claude MCP Bridge",
    status: "running",
    endpoint: "/mcp"
  });
});

function checkAccess(req, res, next) {
  const auth = req.header("authorization") || "";

  const supplied =
    req.header("x-api-key") ||
    (auth.startsWith("Bearer ") ? auth.slice(7) : "");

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
    version: "1.1.0"
  });

  // TEXT TOOL
  server.registerTool(
    "ask_gemini",
    {
      title: "Ask Gemini",
      description:
        "Ask Google Gemini questions and receive text answers.",
      inputSchema: {
        prompt: z.string().min(1).max(20000)
      }
    },
    async ({ prompt }) => {
      try {
        const result = await ai.models.generateContent({
          model: GEMINI_MODEL,
          contents: prompt
        });

        return {
          content: [
            {
              type: "text",
              text: result.text || "Gemini returned an empty response."
            }
          ]
        };
      } catch (error) {
        console.error("Gemini text error:", error?.message || error);

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Gemini text request failed. Check model access and API settings."
            }
          ]
        };
      }
    }
  );

  // IMAGE GENERATION AND EDITING TOOL
  server.registerTool(
    "generate_or_edit_image",
    {
      title: "Generate or Edit Image",
      description:
        "Generate a new image from a prompt, or edit an existing image. For editing, provide imageBase64 and mimeType. Returns generated image content.",
      inputSchema: {
        prompt: z.string().min(1).max(10000),
        imageBase64: z.string().max(15000000).optional(),
        mimeType: z.enum([
          "image/jpeg",
          "image/png",
          "image/webp"
        ]).optional()
      }
    },
    async ({ prompt, imageBase64, mimeType }) => {
      try {
        const parts = [];

        if (imageBase64) {
          if (!mimeType) {
            return {
              isError: true,
              content: [
                {
                  type: "text",
                  text: "Please provide the image MIME type."
                }
              ]
            };
          }

          const cleanBase64 = imageBase64.replace(
            /^data:image\/[^;]+;base64,/,
            ""
          );

          parts.push({
            inlineData: {
              mimeType,
              data: cleanBase64
            }
          });
        }

        parts.push({
          text: prompt
        });

        const result = await ai.models.generateContent({
          model: GEMINI_IMAGE_MODEL,
          contents: [
            {
              role: "user",
              parts
            }
          ],
          config: {
            responseModalities: ["TEXT", "IMAGE"]
          }
        });

        const responseParts =
          result.candidates?.[0]?.content?.parts || [];

        const content = [];

        for (const part of responseParts) {
          if (part.text) {
            content.push({
              type: "text",
              text: part.text
            });
          }

          if (part.inlineData?.data) {
            content.push({
              type: "image",
              data: part.inlineData.data,
              mimeType:
                part.inlineData.mimeType || "image/png"
            });
          }
        }

        if (content.length === 0) {
          return {
            isError: true,
            content: [
              {
                type: "text",
                text: "Gemini did not return an image. Check image model access and API limits."
              }
            ]
          };
        }

        return { content };

      } catch (error) {
        console.error("Gemini image error:", error?.message || error);

        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "Image generation failed. Check your image model access, API key and usage limits."
            }
          ]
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
        error: {
          code: -32603,
          message: "Internal server error"
        },
        id: null
      });
    }
  } finally {
    await transport.close().catch(() => {});
    await server.close().catch(() => {});
  }
});

app.all("/mcp", checkAccess, (_req, res) => {
  res.status(405).json({
    error: "Use POST for this stateless MCP endpoint."
  });
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(
    `Gemini-Claude MCP bridge listening on port ${PORT}`
  );
});
