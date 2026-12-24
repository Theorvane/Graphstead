// Web composition root; a desktop host supplies a different client here.
import React from "react";
import type { ClientFactory } from "./contracts/wiki";
import { createRoot } from "react-dom/client";
import { App } from "./presentation/workspace";
import { createHttpClient } from "./adapters/web/http-client";
const createWebClient: ClientFactory = (callbacks) =>
  createHttpClient({ fetch: window.fetch.bind(window), ...callbacks });
createRoot(document.getElementById("root")!).render(<App createClient={createWebClient} />);
