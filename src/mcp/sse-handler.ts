import { Env, JsonRpcRequest } from "./types";
import { listMcpTools, executeMcpTool } from "./server";
import { applySecurityHeaders } from "../utils/security";

const activeStreams = new Map<string, WritableStreamDefaultWriter<Uint8Array>>();
const encoder = new TextEncoder();

export function createSseResponse(
  request: Request,
  env: Env,
  ctx: ExecutionContext,
  heartbeatSec = 20
): Response {
  const url = new URL(request.url);
  const token = url.searchParams.get("token") || "";
  const sessionId = crypto.randomUUID();

  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>();
  const writer = writable.getWriter();
  activeStreams.set(sessionId, writer);

  const sendEvent = async (event: string, data: string) => {
    await writer.write(encoder.encode(`event: ${event}\ndata: ${data}\n\n`));
  };

  ctx.waitUntil(
    (async () => {
      const tokenPart = token ? `&token=${encodeURIComponent(token)}` : "";
      const messageEndpoint = `${url.origin}/messages?sessionId=${sessionId}${tokenPart}`;
      await sendEvent("endpoint", messageEndpoint);

      const interval = setInterval(async () => {
        try {
          await writer.write(encoder.encode(`: ping - ${new Date().toISOString()}\n\n`));
        } catch {
          clearInterval(interval);
          activeStreams.delete(sessionId);
        }
      }, heartbeatSec * 1000);

      request.signal.addEventListener("abort", () => {
        clearInterval(interval);
        activeStreams.delete(sessionId);
        writer.close().catch(() => {});
      });
    })()
  );

  return new Response(readable, {
    status: 200,
    headers: applySecurityHeaders({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache, no-transform",
      "Connection": "keep-alive",
      "Access-Control-Allow-Origin": "*",
    }),
  });
}

export async function handleJsonRpcMessage(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get("sessionId") || "";
  const writer = activeStreams.get(sessionId);

  let body: JsonRpcRequest;
  try {
    body = (await request.json()) as JsonRpcRequest;
  } catch {
    return Response.json(
      { error: "Invalid JSON payload" },
      { status: 400, headers: applySecurityHeaders() }
    );
  }

  let responsePayload: Record<string, unknown>;

  if (body.method === "initialize") {
    responsePayload = {
      jsonrpc: "2.0",
      id: body.id ?? null,
      result: {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "gemini-cloud-sandbox", version: "2.2.0" },
      },
    };
  } else if (body.method === "tools/list") {
    responsePayload = {
      jsonrpc: "2.0",
      id: body.id ?? null,
      result: { tools: listMcpTools() },
    };
  } else if (body.method === "tools/call") {
    const toolName = String(body.params?.name || "");
    const rawArgs = (body.params?.arguments || {}) as Record<string, unknown>;
    const toolResult = await executeMcpTool(toolName, rawArgs, env);
    responsePayload = {
      jsonrpc: "2.0",
      id: body.id ?? null,
      result: toolResult,
    };
  } else {
    responsePayload = {
      jsonrpc: "2.0",
      id: body.id ?? null,
      result: {},
    };
  }

  if (writer) {
    try {
      await writer.write(
        encoder.encode(`event: message\ndata: ${JSON.stringify(responsePayload)}\n\n`)
      );
    } catch {
      activeStreams.delete(sessionId);
    }
  }

  return Response.json(responsePayload, {
    status: 200,
    headers: applySecurityHeaders({
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS, HEAD",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept",
      "Content-Type": "application/json",
    }),
  });
}
