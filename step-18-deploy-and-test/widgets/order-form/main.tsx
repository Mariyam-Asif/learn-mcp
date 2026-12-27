import { createRoot } from "react-dom/client";
import { OrderForm } from "./OrderForm";
import "../shared/theme.css";
import "./order-form.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing its #root element");

createRoot(root).render(<OrderForm />);
