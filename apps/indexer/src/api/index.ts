// Ponder requires an HTTP entry point. Tribunal's API reads the indexed tables straight from Postgres
// (the `chain` schema), so this only exposes Ponder's built-in /health, /ready and /status.
import { Hono } from "hono";

const app = new Hono();

export default app;
