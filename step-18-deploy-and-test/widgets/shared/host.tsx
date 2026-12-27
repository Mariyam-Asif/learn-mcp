import { useApp, useHostStyles } from "@modelcontextprotocol/ext-apps/react";
import { useState } from "react";
import type { App } from "@modelcontextprotocol/ext-apps";

/** What a widget receives from the tool that rendered it. */
export type ToolPayload = {
  /** The tool's structuredContent. Widgets render this, never scraped text. */
  structuredContent: unknown;
  /** True when the server refused or failed the call. */
  isError: boolean;
  /** The plain-text summary, used as the fallback message. */
  text: string;
};

type TextBlock = { type: string; text?: string };

/** Join the text blocks of a tool result; anything else is ignored. */
export function textOf(content: readonly TextBlock[] | undefined): string {
  return (content ?? [])
    .map((item) => (item.type === "text" ? item.text ?? "" : ""))
    .filter(Boolean)
    .join("\n");
}

export type ToolAppState = {
  /** The host connection, once it exists. Null while it is being created. */
  app: App | null;
  isConnected: boolean;
  error: Error | null;
  /** The result of the tool call that opened this widget, once it arrives. */
  payload: ToolPayload | null;
  /** The arguments the model used, useful for pre-filling a form. */
  toolInput: Record<string, unknown> | null;
};

/**
 * One hook every Stockroom widget starts from: it opens the connection to the
 * host, copies the host's theme, and keeps the latest tool result and tool
 * arguments in state.
 *
 * The widget never calls Stockroom itself. Data arrives through the tool result
 * the host forwards, so the server's own tenant checks are the only path to a
 * company's rows.
 */
export function useToolApp(appName: string): ToolAppState {
  const [payload, setPayload] = useState<ToolPayload | null>(null);
  const [toolInput, setToolInput] = useState<Record<string, unknown> | null>(null);

  const { app, isConnected, error } = useApp({
    appInfo: { name: appName, version: "0.1.0" },
    capabilities: {},
    onAppCreated: (created) => {
      created.ontoolresult = (result) => {
        setPayload({
          structuredContent: result.structuredContent,
          isError: result.isError === true,
          text: textOf(result.content),
        });
      };
      created.ontoolinput = (notification) => {
        setToolInput(notification.arguments ?? null);
      };
    },
  });

  // Host CSS variables and the light/dark choice, so the widget looks native in
  // Claude and ChatGPT instead of shipping a theme of its own.
  useHostStyles(app, app?.getHostContext());

  return { app, isConnected, error, payload, toolInput };
}
