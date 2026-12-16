import { createRoot } from "react-dom/client";
import { TaskStatus } from "./TaskStatus";
import "../shared/theme.css";
import "./task-status.css";

const root = document.getElementById("root");
if (!root) throw new Error("index.html is missing its #root element");

createRoot(root).render(<TaskStatus />);
