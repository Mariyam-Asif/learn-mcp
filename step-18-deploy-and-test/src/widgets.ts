import type { McpServer } from "@modelcontextprotocol/server";
import {
  registerAppResource,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import ordersTableHtml from "../widgets/dist/orders-table.html?raw";
import salesChartHtml from "../widgets/dist/sales-chart.html?raw";
import orderFormHtml from "../widgets/dist/order-form.html?raw";
import taskStatusHtml from "../widgets/dist/task-status.html?raw";
import { ORDERS_TABLE_URI, ORDER_FORM_URI, SALES_CHART_URI, TASK_STATUS_URI } from "./widget-uris";

/**
 * Register the HTML files a host renders when a tool returns. The files are
 * built by `npm run build:widgets` and imported as text, so the Worker bundle
 * carries them; a Worker has no filesystem at runtime.
 *
 * The HTML is deliberately the same for every company: it contains no rows, no
 * customer and no org id. Data reaches a widget only through the tool result
 * that opened it, already filtered by the server's tenant checks, so a host
 * that caches or shares this resource cannot pass one company's data to another.
 */
export function registerWidgets(server: McpServer): void {
  const registerHtml = (name: string, uri: string, description: string, html: string) =>
    registerAppResource(
      server,
      name,
      uri,
      {
        description,
        mimeType: RESOURCE_MIME_TYPE,
      },
      async (resourceUri) => ({
        contents: [
          {
            uri: resourceUri.href,
            mimeType: RESOURCE_MIME_TYPE,
            text: html,
          },
        ],
      }),
    );

  registerHtml("Stockroom orders table", ORDERS_TABLE_URI, "Interactive table of a company's orders.", ordersTableHtml);
  registerHtml("Stockroom sales chart", SALES_CHART_URI, "Chart of a company's sales summary.", salesChartHtml);
  registerHtml("Stockroom order form", ORDER_FORM_URI, "Form for entering an order for this company.", orderFormHtml);
  registerHtml("Stockroom task status", TASK_STATUS_URI, "Progress and saved result for a long-running sales report task.", taskStatusHtml);
}
