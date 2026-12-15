import { createRoot } from "react-dom/client";
import { OrdersTable } from "./OrdersTable";
import "../shared/theme.css";
import "./orders-table.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing its #root element");

createRoot(root).render(<OrdersTable />);
