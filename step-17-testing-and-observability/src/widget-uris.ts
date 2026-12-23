/**
 * The ui:// URIs tools name in `_meta.ui.resourceUri` so a host knows which
 * widget to render.
 *
 * They live apart from `widgets.ts`, which imports the built HTML, so a tool
 * that only needs to name a widget does not drag the whole document into its
 * module graph (the Node-only test suites and the scripts load tools, not
 * widgets).
 */

/** The orders table, rendered by `list_orders`. */
export const ORDERS_TABLE_URI = "ui://stockroom/orders-table.html";

/** The sales summary chart, rendered by `get_sales_summary`. */
export const SALES_CHART_URI = "ui://stockroom/sales-chart.html";

/** The order entry form, opened by `open_order_form`. */
export const ORDER_FORM_URI = "ui://stockroom/order-form.html";

/** The progress view opened by generate_sales_report. */
export const TASK_STATUS_URI = "ui://stockroom/task-status.html";
