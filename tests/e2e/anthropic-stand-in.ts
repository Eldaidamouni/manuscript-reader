import { createServer } from "node:http";

export const apiKey = "sk-ant-api03-browser-fixture-ABCD";

/** A local stand-in for Anthropic. Tests never contact the real service. */
export async function startAnthropic() {
  const questions: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.headers["x-api-key"] !== apiKey) {
      response.writeHead(401, { "content-type": "application/json" }).end("{}");
      return;
    }
    if (request.url?.startsWith("/v1/models")) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }] }));
      return;
    }
    questions.push(Buffer.concat(chunks).toString());
    const events: object[] = [
      { type: "message_start", message: { usage: { input_tokens: 12_000, output_tokens: 1 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The cohort was followed for 6.2 years [p.1]." } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 600 } },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" })
      .end(events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The stand-in did not start.");
  return {
    url: `http://127.0.0.1:${address.port}/v1`, questions,
    stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}
