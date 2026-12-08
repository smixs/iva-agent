/* eslint-disable @typescript-eslint/no-floating-promises -- Node owns test registrations. */
import assert from "node:assert/strict";
import test from "node:test";
import { rankConnectionTools, type McpToolMetadata } from "eve/core/mcp-client";

const SAMPLE_TOOLS: readonly McpToolMetadata[] = [
  {
    connectionName: "telegram-userbot",
    toolName: "list_chats",
    qualifiedName: "connection__telegram-userbot__list_chats",
    description: "List recent Telegram dialogs and group chats for the owner account.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    connectionName: "telegram-userbot",
    toolName: "send_message",
    qualifiedName: "connection__telegram-userbot__send_message",
    description: "Send a Telegram message to a peer or chat on behalf of the owner.",
    inputSchema: { type: "object", properties: { chat_id: { type: "string" }, text: { type: "string" } } },
  },
  {
    connectionName: "telegram-userbot",
    toolName: "search_messages",
    qualifiedName: "connection__telegram-userbot__search_messages",
    description: "Search message history across Telegram dialogs by keyword.",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  },
  {
    connectionName: "calendar",
    toolName: "list_events",
    qualifiedName: "connection__calendar__list_events",
    description: "List upcoming Google Calendar events and meetings.",
    inputSchema: { type: "object", properties: {} },
  },
];

test("rankConnectionTools puts exact tool-name matches first", () => {
  const hits = rankConnectionTools(SAMPLE_TOOLS, "send_message telegram");
  assert.equal(hits[0]?.toolName, "send_message");
});

test("rankConnectionTools matches descriptions across multiple connections", () => {
  const hits = rankConnectionTools(SAMPLE_TOOLS, "calendar meetings");
  assert.equal(hits[0]?.toolName, "list_events");
});

test("rankConnectionTools returns bounded top results for empty or broad queries", () => {
  const all = rankConnectionTools(SAMPLE_TOOLS, "", 2);
  assert.equal(all.length, 2);
});
