import { Layer } from "effect";
import { layerHttp } from "effect/ui/html/HtmlServerHttp";
import { document } from "virtual:effect/ui/document";

import { App } from "#/App";
import { AppRoute } from "#/routes";
import { App as Services } from "#/server/app";
import { ApiRoutes } from "#/server/http";

const Pages = layerHttp(App, { routes: AppRoute, document, base: import.meta.env.BASE_URL });

export default Layer.mergeAll(Pages, ApiRoutes).pipe(Layer.provide(Services));

export const prerender: ReadonlyArray<string> = [];
