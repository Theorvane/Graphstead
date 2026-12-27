// Web composition root; a desktop host supplies a different client here.
import React from "react";
import { I18nextProvider } from "react-i18next";
import type { ClientFactory } from "./contracts/wiki";
import { createRoot } from "react-dom/client";
import { App } from "./presentation/workspace";
import { createHttpClient } from "./adapters/web/http-client";
import { i18n } from "./presentation/i18n";
const createWebClient: ClientFactory = (callbacks) =>
  createHttpClient({ fetch: window.fetch.bind(window), ...callbacks });
createRoot(document.getElementById("root")!).render(
  <I18nextProvider i18n={i18n}>
    <App createClient={createWebClient} />
  </I18nextProvider>,
);
